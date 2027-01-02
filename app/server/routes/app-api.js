// API 通道（/api/v1）：给自建应用用的文本问答接口，三件套 config / chat / reply。
//
// 与 IM 桥（routes/channel.js）的分工：
// - channel 是「当前会话指针」模型（一个 IM 用户同一时刻只有一条对话），命令靠斜杠文本；
// - 本通道是「多会话并存」模型（每个 uuid 一条独立对话），uuid 由调用方自己定义，无命令。
//
// 鉴权：Authorization: Bearer <token>，token = base64url(sha256(user \0 password \0 SALT))。
// 复用 config.yml 的 auth.users：不新增配置项，改该账号密码即吊销旧 token（重启生效）。
// 算法见文件末尾注释，调用方自己算一次贴进应用配置。
// 必须挂在 auth.middleware 之前——应用不带 cookie，走不了登录态。
//
// 数据面零特殊：会话/消息/模型池全部是 engine 的既有表和函数，网页端打开这些会话与普通会话
// 无差别（「能调试」靠的就是这个，不额外做页面）。四个字段承载全部约定：
//   sessions.user           = token 对应的账号    → 网页端列表按创建者隔离，自动只对它可见
//   sessions.assistant_type = 'app:<账号>'        → 来源标记 + 归属校验（防 A 应用往 B 会话塞话）；
//                                                   同时让日记收口扫描跳过它（engine.sweepJournalWrap）
//   sessions.api_config     = {prompt?, tools?}   → 会话级覆盖，每轮现解（engine.apiConfigOf）
//   sessions.id             = 'api-<账号>-<uuid>' → 客户端 uuid 幂等：同一 uuid 永远同一个会话
//
// 回合冲突（上一轮没答完又来一条）：走 Web 端「立即发送」的现成链路
// （enqueueMessage(queue) + promotePending(now)），不是 stop()——stop 只异步置标志，
// 紧接着 postUserMessage 会撞上 run.looping 而被当成 live 追加，新回合根本起不来。
const express = require('express');
const crypto = require('crypto');
const engine = require('../engine');
const log = require('../log');

const router = express.Router();

const SALT = 'agent-api-v1';
const UUID_RE = /^[A-Za-z0-9_-]{1,50}$/; // 同时卡住路径穿越：uuid 进 sessions.id，进而进任务目录路径
const APP_TYPE = 'app:';
const TURN_TIMEOUT_MS = 180000;

function wrap(fn) {
  return function (req, res) {
    try {
      const r = fn(req, res);
      if (r && typeof r.catch === 'function') r.catch(err => sendErr(res, err));
    } catch (err) { sendErr(res, err); }
  };
}

function sendErr(res, err) {
  const code = (err && err.status_code) || 500;
  if (code >= 500) log.warn('api', '内部错误：' + String((err && err.message) || err));
  res.status(code).json({ error: String((err && err.message) || err) });
}

const bad = (msg) => Object.assign(new Error(msg), { status_code: 400 });

// ---------- 鉴权 ----------
// 先哈希再定长比较：timingSafeEqual 要求等长 buffer，哈希后既定长又避开长度旁路。
function timingEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function tokenOf(user, password) {
  return crypto.createHash('sha256')
    .update(String(user) + '\u0000' + String(password) + '\u0000' + SALT)
    .digest('base64url');
}

// 返回 token 对应的账号名；不匹配返回 null。逐个重算比对（账号就几个），
// password 只存配置里，token 是单向哈希，反推不出它。
function authUser(req) {
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Bearer ')) return null;
  const tok = h.slice(7).trim();
  if (!tok) return null;
  const users = ((engine.getConfig() || {}).auth || {}).users || [];
  for (const u of users) {
    if (u && u.user != null && timingEqual(tok, tokenOf(u.user, u.password))) return String(u.user);
  }
  return null;
}

// ---------- 会话 ----------
function db() { return engine.getDb(); }

function sessionIdOf(user, uuid) { return 'api-' + user + '-' + uuid; }

// 客户端 uuid 缺省 → 服务端发一个；传了但不合法 → 400。不静默替换：否则调用方以为存进去了，
// 实际落在别的 id 上，排查是灾难。
function resolveUuid(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return crypto.randomBytes(8).toString('hex');
  if (!UUID_RE.test(s)) throw bad('uuid 只允许字母数字下划线短横线，长度 1-50：' + s);
  return s;
}

// 取或建会话。forcedId 必须在建会话时直接指定：messages/files 有 FOREIGN KEY
// REFERENCES sessions(id)，事后改主键会被外键挡住。
// 命中已存在行的再校验一次来源：防客户端传一个撞上网页端手工会话的 uuid 就往里灌消息。
function ensureSession(user, uuid, opts) {
  const sid = sessionIdOf(user, uuid);
  const found = engine.getSession(sid);
  if (found) {
    if (String(found.assistant_type || '') !== APP_TYPE + user) throw bad('该 uuid 已被占用');
    return found;
  }
  try {
    return engine.createSession((opts && opts.title) || '', '', APP_TYPE + user, user, '', sid);
  } catch (e) {
    // 并发撞主键（两个请求同时建同一 uuid）：另一方已建好，回读即可
    const again = engine.getSession(sid);
    if (again) return again;
    throw e;
  }
}

// ---------- 会话级配置（prompt / tools）----------
function apiConfigOf(session) {
  const raw = session && session.api_config;
  if (!raw) return {};
  try {
    const o = JSON.parse(raw);
    return o && typeof o === 'object' ? o : {};
  } catch (_) { return {}; }
}

// 请求级配置写回会话：缺省字段保持原值（config 配一次、后续 chat 不带）。
// 值未变则不写库——省 IO，也不让配置写入动到 updated_at（会话列表按它排序）。
// 写回不破坏前缀缓存：内容相同的 prompt 拼出的 system 段字节完全一致，上游照常命中。
function saveApiConfig(session, body) {
  const cur = apiConfigOf(session);
  const next = {};
  if (typeof cur.prompt === 'string') next.prompt = cur.prompt;
  if (Array.isArray(cur.tools)) next.tools = cur.tools;
  let dirty = false;
  if (typeof body.prompt === 'string' && body.prompt !== next.prompt) { next.prompt = body.prompt; dirty = true; }
  if (Array.isArray(body.tools)) {
    // 只收名字，不收完整 schema：模型要调的名字必须在执行器里真实存在，否则白跑一轮
    const t = body.tools.filter(x => typeof x === 'string' && x);
    if (JSON.stringify(t) !== JSON.stringify(next.tools)) { next.tools = t; dirty = true; }
  }
  if (!dirty) return;
  db().prepare('UPDATE sessions SET api_config = ? WHERE id = ?').run(JSON.stringify(next), session.id);
}

// ---------- 回合状态与回复 ----------
function maxMessageId(sid) {
  const r = db().prepare('SELECT COALESCE(MAX(id),0) AS m FROM messages WHERE session_id = ?').get(sid);
  return r ? r.m : 0;
}

function running(sid) {
  const run = engine.getRun(sid);
  if (run && run.looping) return true;
  return engine.hasPendingUser(sid);
}

// 本轮结论 = 本轮 user 行之后最后一条「非工具调用」的 assistant 行。
// 工具轮的过程文本（"我先搜一下"）带 tool_calls 被跳过；errAck（参数错误的自纠提示）也跳过。
// 迭代次数用尽时引擎自塞的 ⚠️ 提醒没有 tool_calls，会照常作为结论返回（调用方需要知道没做完）。
//
// 锚点用「本轮 user 行」而不是单纯的 id > baseId：被中断的旧回合会先补一条 assistant 错误行
// （engine 里的 ⚠️ 模型调用失败），它的 id 也大于 baseId——只按时间切会把旧回合的残片当成本轮结论。
function replyOf(sid, baseId) {
  const u = db().prepare(
    "SELECT id FROM messages WHERE session_id = ? AND id > ? AND role = 'user' ORDER BY id LIMIT 1"
  ).get(sid, baseId);
  if (!u) return null; // 本轮还没落库（promote 收尾中）
  return db().prepare(
    "SELECT id, content, created_at FROM messages WHERE session_id = ? AND id > ?"
    + " AND role = 'assistant' AND (tool_calls IS NULL OR tool_calls = '')"
    + " AND (type IS NULL OR type <> 'errAck') ORDER BY id DESC LIMIT 1"
  ).get(sid, u.id) || null;
}

// 等到本轮收尾（事件驱动，不轮询）。
// 契约：订阅必须先于发消息，否则会漏掉极快的 done。done/error 到来时还要 `replyOf` 能取到
// 结论——取不到说明那是上一轮（被中断时会先收尾）的事件，新回合还在收尾中，继续等。
function waitTurn(sid, baseId, timeoutMs) {
  let settled = false;
  let off = null;
  let timer = null;
  let resolveFn = null;
  const promise = new Promise(r => { resolveFn = r; });
  function done(err) {
    if (settled) return;
    settled = true;
    if (off) off();
    if (timer) clearTimeout(timer);
    resolveFn(err || null);
  }
  off = engine.getBus().onInternal((sessionId, event) => {
    if (sessionId !== sid) return;
    if (event !== 'done' && event !== 'error') return;
    if (!replyOf(sid, baseId)) return; // 上一轮的收尾事件，本轮还没产出
    done(null);
  });
  timer = setTimeout(() => done(new Error('TIMEOUT')), timeoutMs);
  if (timer.unref) timer.unref();
  return { promise: promise, cancel: () => done(new Error('CANCEL')) };
}

// 发一条消息；上一轮还在跑就走「立即发送」（杀进程 + 收尾后立刻投递队首）。
// 返回 true = 中断了上一轮。
function sendText(sid, text, mode) {
  if (running(sid)) {
    const q = engine.enqueueMessage(sid, text, { mode: mode === 'interject' ? 'interject' : 'queue' });
    if (q && q.queued && q.pending_id && !q.merged) {
      // 累加式干预：enqueueMessage 已把新文本合并进队里那条干预，不需要再升级（那一条
      // 早先 promote 过；现在再 promote 会因非队首 409）。只有新建的干预才 promote。
      engine.promotePending(sid, q.pending_id, mode === 'interject' ? 'interject' : 'now');
      return true;
    }
    return !!(q && q.merged); // 合并成功也算「已处理」
  }
  engine.postUserMessage(sid, text);
  return false;
}

router.use((req, res, next) => {
  const user = authUser(req);
  if (!user) return res.status(401).json({ error: '无效的 token' });
  req.appUser = user;
  next();
});

// ---------- POST /api/v1/config ----------
// 建/改一条对话：uuid 缺省则新发一个；prompt/tools 落库，后续 chat 不带也生效。
router.post('/config', wrap((req, res) => {
  const b = req.body || {};
  const uuid = resolveUuid(b.uuid);
  const s = ensureSession(req.appUser, uuid, { title: b.title });
  saveApiConfig(s, b);
  log.info('api', req.appUser + ' config ' + s.id
    + (typeof b.prompt === 'string' ? '（prompt ' + b.prompt.length + ' 字）' : '')
    + (Array.isArray(b.tools) ? '（tools ' + b.tools.length + ' 个）' : ''));
  res.json({ uuid: uuid, session_id: s.id });
}));

// ---------- POST /api/v1/chat ----------
// 同步（默认）等到收敛连内容一起回；async:true 立即返回基线 id，之后用 reply 取。
router.post('/chat', wrap(async (req, res) => {
  const b = req.body || {};
  const text = String(b.text == null ? '' : b.text).trim();
  if (!text) throw bad('text 不能为空');
  const uuid = resolveUuid(b.uuid);
  const s = ensureSession(req.appUser, uuid, { title: b.title });
  saveApiConfig(s, b);

  // 基线取在发送之前，且订阅要先于发送：顺序反了会漏掉本轮的 done
  const baseId = maxMessageId(s.id);
  const wait = b.async ? null : waitTurn(s.id, baseId, TURN_TIMEOUT_MS);
  let interrupted = false;
  try {
    interrupted = sendText(s.id, text, b.mode);
  } catch (e) {
    if (wait) wait.cancel();
    throw e;
  }
  log.info('api', req.appUser + ' chat ' + s.id + (interrupted ? '（中断上一轮）' : '')
    + '：' + text.slice(0, 60).replace(/\s+/g, ' '));

  if (b.async) {
    return res.json({ uuid: uuid, session_id: s.id, message_id: baseId, status: 'running', interrupted: interrupted });
  }

  try {
    const err = await wait.promise;
    const row = replyOf(s.id, baseId);
    if (err && err.message === 'TIMEOUT') {
      // 没收敛也把能取到的给你的调用方：它需要知道超时的是"还没答完"而不是"没发出去"
      return res.status(504).json({
        error: '回合超时（' + Math.round(TURN_TIMEOUT_MS / 1000) + 's），改用 async + reply 查询',
        session_id: s.id, message_id: baseId, interrupted: interrupted,
      });
    }
    if (!row) {
      return res.json({ uuid: uuid, session_id: s.id, status: 'idle', message_id: baseId, content: '', interrupted: interrupted });
    }
    res.json({
      uuid: uuid, session_id: s.id, status: 'done',
      message_id: row.id, content: row.content, interrupted: interrupted,
    });
  } finally {
    wait.cancel();
  }
}));

// ---------- GET /api/v1/reply ----------
// 单次查询，服务端不轮询：调用方想查几次查几次。
// message_id 可选（缺省 0 = 取最后一条结论）；传入就是 chat 返回的那个基线。
router.get('/reply', wrap((req, res) => {
  const uuid = resolveUuid(req.query.uuid);
  const s = engine.getSession(sessionIdOf(req.appUser, uuid));
  if (!s) return res.status(404).json({ error: '会话不存在' });
  if (String(s.assistant_type || '') !== APP_TYPE + req.appUser) {
    return res.status(403).json({ error: '会话不属于该应用' });
  }
  if (running(s.id)) {
    return res.json({ uuid: uuid, session_id: s.id, status: 'running' });
  }
  const row = replyOf(s.id, Number(req.query.message_id) || 0);
  if (!row) return res.json({ uuid: uuid, session_id: s.id, status: 'idle' });
  res.json({ uuid: uuid, session_id: s.id, status: 'done', message_id: row.id, content: row.content });
}));

// ---------- POST /api/v1/stop ----------
// 许愿树「中止执行」：和网页的「终止」按钮同一条路（engine.stop：杀进程 + abort + 清空待投递队列）。
// 只停当前回合，会话保留（同一个 uuid 之后还能接着发）。
router.post('/clear', wrap((req, res) => {
  const uuid = resolveUuid((req.body || {}).uuid);
  const s = engine.getSession(sessionIdOf(req.appUser, uuid));
  if (!s) return res.status(404).json({ error: '会话不存在' });
  if (String(s.assistant_type || '') !== APP_TYPE + req.appUser) {
    return res.status(403).json({ error: '会话不属于该应用' });
  }
  const r = engine.clearSessionMessages(s.id);
  log.info('api', req.appUser + ' clear ' + s.id);
  res.json({ uuid, session_id: s.id, cleared: true, ...(r || {}) });
}));

router.post('/stop', wrap((req, res) => {
  const uuid = resolveUuid((req.body || {}).uuid);
  const s = engine.getSession(sessionIdOf(req.appUser, uuid));
  if (!s) return res.status(404).json({ error: '会话不存在' });
  if (String(s.assistant_type || '') !== APP_TYPE + req.appUser) {
    return res.status(403).json({ error: '会话不属于该应用' });
  }
  const r = engine.stop(s.id);
  log.info('api', req.appUser + ' stop ' + s.id);
  res.json({ uuid, session_id: s.id, stopped: true, ...(r || {}) });
}));

// ---------- GET /api/v1/progress ----------
// 只读「步骤流水」：id > since 的 assistant/tool 行，一条一行，不流式。
// 调用方（许愿树）每隔 ~1 秒拉一次，把新增的 steps 追加到界面即可。
//   steps[].kind: think（带工具调用的思考）| tool（工具回执）| answer（最终答复）
//   steps[].usage: {pt, ct, cached} 仅 assistant 有（tool 行恒为 null）
//   last_id: 本次返回的最大消息 id；下次的 since 就用它（无新增时等于入参）
router.get('/progress', wrap((req, res) => {
  const uuid = resolveUuid(req.query.uuid);
  const s = engine.getSession(sessionIdOf(req.appUser, uuid));
  if (!s) return res.status(404).json({ error: '会话不存在' });
  if (String(s.assistant_type || '') !== APP_TYPE + req.appUser) {
    return res.status(403).json({ error: '会话不属于该应用' });
  }
  const since = Number(req.query.since) || 0;
  const rows = db().prepare(
    "SELECT id, role, content, tool_calls, name, type, usage, created_at FROM messages"
    + " WHERE session_id = ? AND id > ? AND role IN ('assistant','tool') ORDER BY id LIMIT 200"
  ).all(s.id, since);
  const steps = [];
  for (const r of rows) {
    let tools = [];
    let calls = [];
    if (r.tool_calls) {
      try {
        for (const t of (JSON.parse(r.tool_calls) || [])) {
          const f = (t && t.function) || t || {};
          const nm = f.name || '';
          if (!nm) continue;
          tools.push(nm);
          let a = f.arguments;
          if (typeof a !== 'string') a = JSON.stringify(a || {});
          calls.push({ name: nm, args: String(a).slice(0, 600) });   /* 参数原文，界面显示命令行用 */
        }
      } catch (_) { tools = []; calls = []; }
    }
    let usage = null;
    if (r.usage) {
      try {
        const u = JSON.parse(r.usage);
        usage = { pt: u.pt || 0, ct: u.ct || 0, cached: u.cached == null ? null : u.cached };
      } catch (_) { usage = null; }
    }
    const kind = r.role === 'tool' ? 'tool' : (tools.length ? 'think' : 'answer');
    let text = r.content || '';
    if (kind === 'tool' && text.length > 2000) text = text.slice(0, 2000) + '…';
    steps.push({ id: r.id, kind, text, tools, calls, name: r.name || null, usage, ts: r.created_at });
  }
  res.json({
    uuid: uuid, session_id: s.id,
    running: running(s.id),
    last_id: steps.length ? steps[steps.length - 1].id : since,
    steps: steps,
  });
}));

// ---------- GET /api/v1/stream ----------
// 流式下行（给许愿树 server 用）：把该会话的 bus 事件原样转成 SSE。
// 与网页端 /api/sessions/:id/stream 同一条 bus，只是走 /api/v1 的 Bearer 认证。
// 事件：assistant_delta（逐 token，50ms 合并）、reasoning_delta、tool_call、tool_result、
//       assistant_message、status、done、error。
router.get('/stream', (req, res) => {
  const user = authUser(req);
  if (!user) return res.status(401).json({ error: '无效的 token' });
  const uuid = resolveUuid(req.query.uuid);
  const s = engine.getSession(sessionIdOf(user, uuid));
  if (!s) return res.status(404).json({ error: '会话不存在' });
  if (String(s.assistant_type || '') !== APP_TYPE + user) {
    return res.status(403).json({ error: '会话不属于该应用' });
  }
  const bus = engine.getBus();
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders && res.flushHeaders();
  res.write('retry: 3000\n\n');
  bus.addClient(s.id, res);
  const heartbeat = setInterval(() => {
    try { res.write('event: ping\ndata: {}\n\n'); } catch (_) {}
  }, 15000);
  req.on('close', () => {
    clearInterval(heartbeat);
    bus.removeClient(s.id, res);
  });
  // 补发一个 status，让订阅方立刻知道当前会话状态
  bus.emit(s.id, 'status', {
    session_id: s.id, status: s.status, model_id: s.model_id,
  });
});

module.exports = router;


// ─────────────────────────────────────────────────────────────────────────────
// token 怎么算（调用方用任意语言实现同一段，算一次贴进应用配置）：
//
//   token = base64url( sha256( user + "\0" + password + "\0" + "agent-api-v1" ) )
//
// 例（user=app, password=q1w2e3r4）：
//   node -e "console.log(require('crypto').createHash('sha256')
//     .update('app\u0000q1w2e3r4\u0000agent-api-v1').digest('base64url'))"
//
// 改了 config.yml 里该账号的 password → 旧 token 立即失效（重启后生效）。
// ─────────────────────────────────────────────────────────────────────────────
