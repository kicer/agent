// 核心引擎：会话管理、模型池调度（优先级选 key：无排队、无独占）、Agent 主循环、任务目录。
// 单进程内存模型：JS 单线程 + better-sqlite3 同步 API，不存在跨进程竞争。
const fs = require('fs');
const path = require('path');
const { buildMessages, callModel, encodeBlocks, decodeBlocks, compressMessages, titleMessages, setProfilePrompts, patchImageReceipt, invalidateContext } = require('./llm');
const { instanceId } = require('./instance');
const { executeTool, resolveInTask } = require('./tools/executor');
const publicFiles = require('./public-files');
const mcp = require('./mcp');
const rexec = require('./remote-exec');
const log = require('./log');
const profile = require('./user-profile');
const memory = require('./memory');

const TOOL_DEFINITIONS = require('./tools/definitions.json');

let cfg, db, bus;
const runs = new Map(); // session_id -> {cancelled, procs:Set, abortController, looping:boolean}
const titling = new Set(); // 正在生成标题的会话（防重入；标题落库后靠 title 非空自然不再触发）
// 待投递消息队列：session_id -> [{id, content, deepThink, mode, created_at}]
// 铁律：队列里的消息**绝不先落 messages 表**，只在「安全边界」写入并成为模型下一轮输入：
//   ① 工具批次闭合（本批每个 tool_call_id 都有回执）；② 无 tool_calls 的回复已落库；
//   ③ 回合 finalize（循环已退、没有在跑的工具）。
// 原因：tool 回执必须紧跟带 tool_calls 的 assistant，user 行插进批次中间、或批次没闭合就收尾，
// 都会让上游拒收整个请求（tool_call 配对）。进程内内存态（同 runs），重启即丢，不跨实例共享。
const pendings = new Map();

// ---------- 小工具 ----------
const now = () => Date.now();

function genTaskId() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const day = d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
  const prefix = 'task-' + day + '-';
  // 历史最大序号（防残留行碰撞）与持久计数器取大：会话删除后序号也不回退复用
  let maxSeq = 0;
  for (const r of db.prepare('SELECT id FROM sessions WHERE id LIKE ?').all(prefix + '%')) {
    const n = parseInt(r.id.slice(prefix.length), 10);
    if (n > maxSeq) maxSeq = n;
  }
  const key = 'task_seq:' + day;
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  const stored = row ? Number(row.value) || 0 : 0;
  let seq = Math.max(stored, maxSeq) + 1;
  let id = prefix + String(seq).padStart(3, '0');
  while (db.prepare('SELECT id FROM sessions WHERE id = ?').get(id)) {
    seq++;
    id = prefix + String(seq).padStart(3, '0');
  }
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = ?'
  ).run(key, String(seq), String(seq));
  return id;
}

// 会话级工作目录：本地桌面端新建会话时可手选一个真实目录（DB 列 work_dir，见 db.js 迁移）。
// 空串 = 沿用 workspace_root/<会话id>，服务器形态永远走这条，行为与 v2.5.0 完全一致。
// 用缓存的 prepared statement：taskDirOf 在文件 API / 工具链里被高频调用，每次现 prepare 没必要。
let stmtWorkDir = null;
function sessionWorkDir(sessionId) {
  try {
    if (!stmtWorkDir) stmtWorkDir = db.prepare('SELECT work_dir FROM sessions WHERE id = ?');
    const row = stmtWorkDir.get(sessionId);
    return String((row && row.work_dir) || '');
  } catch (_) { return ''; }
}

function taskDirOf(sessionId) {
  return sessionWorkDir(sessionId) || path.join(cfg.workspace_root, sessionId);
}

// 校验并归一化「手选工作目录」：必须已存在的真实目录（不替用户 mkdir），且不能是根目录 /
// 或平台数据目录——后者存着 SQLite（.agent.db）和 prompt dump，让会话目录指过去等于让 AI
// 直接动运行数据库。用户主目录/Linux 根下子目录不拦（本地模式本来就没沙箱，README 已提示
// 选专用目录），但选到根目录本身无意义。
function normalizeWorkDir(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (!path.isAbsolute(raw)) throw Object.assign(new Error('工作目录必须是绝对路径：' + raw), { status_code: 400 });
  let real;
  try { real = fs.realpathSync(raw); } catch (_) { throw Object.assign(new Error('工作目录不存在：' + raw), { status_code: 400 }); }
  let st;
  try { st = fs.statSync(real); } catch (_) { throw Object.assign(new Error('工作目录不可访问：' + raw), { status_code: 400 }); }
  if (!st.isDirectory()) throw Object.assign(new Error('不是目录：' + raw), { status_code: 400 });
  if (real === path.parse(real).root) throw Object.assign(new Error('不能把根目录作为工作目录'), { status_code: 400 });
  const dataRoot = String(cfg.data_root || '');
  if (dataRoot && (real === dataRoot || real.startsWith(dataRoot + path.sep))) {
    throw Object.assign(new Error('不能选择平台数据目录作为工作目录'), { status_code: 400 });
  }
  return real;
}

function getSession(sessionId) {
  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
}

function touch(sessionId, fields) {
  const sets = ['updated_at = ?'];
  const vals = [now()];
  for (const [k, v] of Object.entries(fields || {})) {
    sets.push(k + ' = ?');
    vals.push(v);
  }
  vals.push(sessionId);
  db.prepare('UPDATE sessions SET ' + sets.join(', ') + ' WHERE id = ?').run(...vals);
}

function loadHistory(sessionId) {
  return db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id').all(sessionId);
}

// 已被压缩掉的行数 = 「压缩代数」。压缩时会把摘要之前的所有行标成 archived，
// 所以这个数单调递增；用它做增量上下文的 id 后缀，压缩后 id 自变，relay 缓存自然失效。
function archivedCount(history) {
  let n = 0;
  for (const r of history || []) if (r.type === 'archived') n++;
  return n;
}

// 同上，但按 sessionId 现查：编辑/删除入口拿到的是裸 sessions 行（不含 history），
// 用 archivedCount(session.history) 会恒得 0，作废的 cid 就打到别的 key 上（压缩过的会话必踩）。
function archivedCountOf(sessionId) {
  const r = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND type = 'archived'").get(sessionId);
  return r ? r.n : 0;
}

// 增量上下文 id 的拼法（与 llm.js 的 X-Context-Id 一致）：<core_id>:<user>:<session_id>:<archived_cnt>。
// 删除消息后要把这个 key 作废，让下一轮走全量重建。
// runLoop 里 session.history 已就绪，走内存计数；其余入口现查库，两条路结果一致。
function contextIdOf(session) {
  const n = session.history ? archivedCount(session.history) : archivedCountOf(session.id);
  return instanceId(cfg.data_root) + ':' + (session.user || '-') + ':' + session.id + ':' + n;
}

function saveMessage(sessionId, msg) {
  const info = db.prepare(
    'INSERT INTO messages (session_id, role, content, reasoning, tool_calls, tool_call_id, name, type, is_error, usage, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
  ).run(sessionId, msg.role, msg.content || null, msg.reasoning || null,
    msg.tool_calls ? JSON.stringify(msg.tool_calls) : null,
    msg.tool_call_id || null, msg.name || null, msg.type || null, msg.is_error ? 1 : 0,
    msg.usage ? JSON.stringify(msg.usage) : null, msg.created_at || now());
  // 关键动作日志：AI 每轮回复落库（含纯工具调用轮）
  if (msg.role === 'assistant') {
    const calls = msg.tool_calls || [];
    let toolDesc = '';
    if (calls.length) {
      // 按出现顺序去重，同名多次调用追加 ×N
      const counts = new Map();
      for (const c of calls) {
        const name = (c && c.function && c.function.name) || '未知工具';
        counts.set(name, (counts.get(name) || 0) + 1);
      }
      toolDesc = '，工具调用：' + [...counts].map(([name, n]) => (n > 1 ? name + '×' + n : name)).join('、');
    }
    log.info('msg', sessionId + ' AI 回复：文本 ' + String(msg.content || '').length + ' 字' + toolDesc);
  }
  return info.lastInsertRowid;
  }

// 记录一次模型回合的 token 用量（上游未返回 usage 时跳过）。
// 写入 model_usage 表,不建会话外键：删会话后累计统计仍保留。
// cached_tokens：上游 prompt_tokens_details.cached_tokens（输入前缀缓存命中量，部分上游不报）。
function recordModelUsage(sessionId, modelId, usage) {
  if (!modelId || !usage) return;
  const pt = usage.prompt_tokens || 0;
  const ct = usage.completion_tokens || 0;
  const tt = usage.total_tokens || (pt + ct);
  const cached = (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0;
  if (!pt && !ct && !tt) return;
  db.prepare(
    'INSERT INTO model_usage (session_id, model_id, prompt_tokens, completion_tokens, total_tokens, cached_tokens, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(sessionId, modelId, pt, ct, tt, cached, now());
}

// 每模型 token 用量统计:今日(本地时区自然日起)+ 累计,输入/输出/缓存命中分开。
// 返回 { [model_id]: { today_prompt, today_completion, today_cached, total_prompt, total_completion, total_cached } },
// 配置内的模型保证有零值占位。
function modelUsageStats() {
  const d = new Date();
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const stats = {};
  const slot = function (id) {
    if (!stats[id]) stats[id] = { today_prompt: 0, today_completion: 0, today_cached: 0, total_prompt: 0, total_completion: 0, total_cached: 0 };
    return stats[id];
  };
  for (const m of cfg.models) slot(m.id);
  const sumSql = 'SELECT model_id, SUM(prompt_tokens) AS p, SUM(completion_tokens) AS c, SUM(cached_tokens) AS k FROM model_usage';
  for (const r of db.prepare(sumSql + ' WHERE created_at >= ? GROUP BY model_id').all(dayStart)) {
    slot(r.model_id).today_prompt = r.p || 0;
    slot(r.model_id).today_completion = r.c || 0;
    slot(r.model_id).today_cached = r.k || 0;
  }
  for (const r of db.prepare(sumSql + ' GROUP BY model_id').all()) {
    slot(r.model_id).total_prompt = r.p || 0;
    slot(r.model_id).total_completion = r.c || 0;
    slot(r.model_id).total_cached = r.k || 0;
  }
  return stats;
}

function emitStatus(sessionId) {
  const s = getSession(sessionId);
  if (!s) return;
  bus.emit(sessionId, 'status', {
    session_id: sessionId,
    status: s.status,
    model_id: s.model_id,
    // 待投递队列一并带上：前端把条幅当成服务端状态的回显，重连/换设备后自动对齐
    pending: listPending(sessionId),
  });
}

// ---------- 模型池（启动重建与恢复） ----------
function syncModelPool() {
  registerProfilePrompts(); // profile 自定义 prompt 注册进 llm（文本已随配置加载读入）
  const stmt = db.prepare(
    'INSERT INTO model_pool (id, display_name, is_busy, current_session_id) VALUES (?,?,0,NULL) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name'
  );
  // 池槽位按物理 key 拆分：槽位 id = 「平台#key下标」，key 为共享资源（同平台模型共用，也可多会话同时用，见 chooseKey）。
  // enable:false 的模型不进池：平台下模型全禁用则该平台不建槽位（与其他模型配置一致，重启生效）。
  const seen = new Set();
  for (const m of cfg.models) if (m.enable !== false) seen.add(m.platform + '#' + m.key_index);
  for (const slot of seen) stmt.run(slot, slot.split('#')[0]);
  // 清理配置中已删除/已禁用的平台 key（含旧版按模型拆的槽位行，重启后自动重建）
  for (const row of db.prepare('SELECT id FROM model_pool').all()) {
    if (!seen.has(row.id)) db.prepare('DELETE FROM model_pool WHERE id = ?').run(row.id);
  }
  // 进程重启后：key 非独占，所有会话的绑定保持不动（顶部展示的模型持续可见，直到用户手动断开/换绑）。
  // active（重启后必无回合进程）与遗留 queued 会话统一归位 held；指向已被删除/禁用模型的绑定，
  // 下次发消息时由 ensureBinding 自动改选（优先留原平台），用户无感。
  // 归位前先把「回合没走完」的 active 挑出来：stop/重启打断时它们停在半路，最后一条非 tool 消息
  // 必是 user（模型还没答）或带 tool_calls 的 assistant（这批工具之后没了下文）。
  // 已答完、只是没来得及 finalize 的会话（最后是纯文本 assistant）不在此列，照常归位 held。
  const resumeIds = [];
  for (const r of db.prepare("SELECT id FROM sessions WHERE status='active'").all()) {
    const last = db.prepare(
      "SELECT role, tool_calls FROM messages WHERE session_id = ? AND role != 'tool' ORDER BY id DESC LIMIT 1"
    ).get(r.id);
    if (last && (last.role === 'user'
      || (last.role === 'assistant' && last.tool_calls && last.tool_calls !== '[]'))) resumeIds.push(r.id);
  }
  db.prepare('UPDATE model_pool SET is_busy = 0, current_session_id = NULL').run(); // 旧版独占列清残留（调度已不读）
  db.prepare("UPDATE sessions SET status='held', held_at=COALESCE(held_at, updated_at), updated_at=? WHERE status IN ('active','queued')").run(now());
  startHeldSweeper();
  // 续跑：不伪造工具执行结果，但给中断点那批调用补一条「服务重启、结果未知」的回执，
  // 否则 buildMessages 会把整行 tool_calls 丢掉，模型看不到自己发过什么命令，重启类任务就会无限重试。
  // 等 5s 是因为 init 早于 server.listen，executor 也可能还在起，太早开跑首轮工具只会拿到连接错误。
  const RESUME_DELAY_MS = 5000;
  for (const id of resumeIds) {
    setTimeout(() => {
      const s = getSession(id);
      // 5s 内用户可能已经自己发消息（已开跑）或点了停止：只接管仍停在 held/active 的会话
      if (!s || (s.status !== 'held' && s.status !== 'active')) return;
      try {
        ensureBinding(s);
        touch(id, { status: 'active', held_at: null, completed_at: null, cancelled_at: null });
        getRun(id, true).deepThink = !!s.deep_think; // 恢复中断前的深度思考开关（会话行里持久化的值）
        const n = markInterruptedBatch(id); // 先补中断点的回执，模型才能看到自己发过什么命令
        if (n) log.info('tool', id + ' 重启续跑前补齐 ' + n + ' 条中断回执');
        emitStatus(id);
        runLoop(id);
        log.info('engine', id + ' 重启后续跑未完成的回合');
      } catch (e) {
        log.warn('engine', id + ' 重启续跑失败：' + (e && e.message || e));
      }
    }, RESUME_DELAY_MS);
  }
  if (resumeIds.length) log.info('engine', '检测到 ' + resumeIds.length + ' 个被中断的回合，就绪后自动续跑');
}

// ---------- 会话闲置处理（30min held 归档 + 4h 记忆收口） ----------
// 阶段一 held 自动收口：held 自「key 共享非独占」后不再持有任何资源（旧 model_hold 租约已废弃，见 config.js 注释），
// 只是给用户留着「还能追问」的视觉信号；但长期挂着会显得会话永不收口。超时翻 completed 是零行为影响的纯状态动作：
// 历史与模型绑定都不动，用户再发言走 postUserMessage 的 completed 分支照常原模型续跑。
// 阶段二 记忆收口（长期日记）：从未收口（journaled_at 空）且静默超 memory.wrap_idle_ms（默认 4h）的
// held/completed 会话 → 后台异步 journalFragment 摘要落碎片（fire-and-forget，绝不阻塞消息路径），
// 落地即占坑不再二次收口；顺手归档 held、删 channel_sessions 绑定行——微信下条消息经 ensureSession
// 自然新建工作台（网页无绑定行，DELETE 空操作；用户抢先复活旧会话则不撤台，只丢记忆不再补）。
// 共用护栏：阈值远大于 AUTO_COMPRESS_GRACE_MS，不挤掉自动压缩提议确认窗口；判据只看 status
//（held/completed 定义上不在输出中，抢先发言已把状态翻离）；held_at 为 NULL 的阶段一存量跳过；
// agent.auto_complete_ms / memory.wrap_idle_ms 各自 0 = 关对应阶段；updated_at 门槛越过即永远成立，
// 「不重复收口」全靠 journaled_at 物理标记（防陈年 completed 会话每轮扫描重复烧摘要 LLM）。
// 扫描间隔随两阈值较小者自适应：生产封顶 60s，测试调小阈值即得分钟以下节奏；
// 运行期改阈值不重调间隔，重启生效（阈值每次 tick 重读，支持热关/热改）。
const HOLD_SWEEP_MIN_MS = 1000, HOLD_SWEEP_MAX_MS = 60000;
const WRAP_SWEEP_BATCH = 5; // 收口单轮上限：摘要要发 LLM，服务重启后存量陈年会话分批消化，不成风暴
let holdSweeper = null;
function startHeldSweeper() {
  if (holdSweeper) return; // init 重复调用幂等
  const th = Math.floor(Number((cfg.agent || {}).auto_complete_ms) || 0);
  const wh = Math.floor(Number((cfg.memory || {}).wrap_idle_ms) || 0);
  if (th <= 0 && wh <= 0) return; // 两阶段全关不建定时器
  const step = Math.min(th > 0 ? th : Infinity, wh > 0 ? wh : Infinity);
  const interval = Math.max(HOLD_SWEEP_MIN_MS, Math.min(HOLD_SWEEP_MAX_MS, Math.floor(step / 4)));
  holdSweeper = setInterval(sweepIdleSessions, interval);
  if (holdSweeper.unref) holdSweeper.unref(); // 同 scheduler：常驻轮询不阻止进程退出
}
function sweepIdleSessions() {
  sweepAutoComplete();
  sweepJournalWrap();
}
function sweepAutoComplete() {
  try {
    const ms = Math.floor(Number((cfg.agent || {}).auto_complete_ms) || 0);
    if (ms <= 0) return;
    const rows = db.prepare("SELECT id FROM sessions WHERE status='held' AND held_at IS NOT NULL AND held_at <= ?").all(now() - ms);
    for (const r of rows) {
      touch(r.id, { status: 'completed', completed_at: now(), held_at: null });
      bus.emit(r.id, 'done', { status: 'completed' }); // 与手动 releaseHold 同链路，前端胶囊/列表自然收起
      emitStatus(r.id);
      wrapTitleFallback(r.id); // 翻 completed = 本会话退出 finalize 循环，标题在此兑底补一次
    }
    if (rows.length) log.info('engine', 'held 超时自动收口 ' + rows.length + ' 个会话（阈值 ' + ms + 'ms）');
  } catch (e) {
    log.warn('engine', 'held 收口扫描异常: ' + (e && e.message || e));
  }
}
function sweepJournalWrap() {
  try {
    const ms = Math.floor(Number((cfg.memory || {}).wrap_idle_ms) || 0);
    if (ms <= 0) return;
    // API 通道的会话不进日记：应用问答流水写进日记只会污染下一个真人会话的 ctx（且摘要要烧一次模型）。
    // 在候选查询这一处挡住即可——journalFragment 只被本条扫描触发，入口过滤后不必逐层再加判断。
    const rows = db.prepare(
      "SELECT id FROM sessions WHERE journaled_at IS NULL AND status IN ('held','completed')"
      + " AND (assistant_type IS NULL OR assistant_type NOT LIKE 'app:%') AND updated_at <= ?"
      + ' ORDER BY updated_at LIMIT ?'
    ).all(now() - ms, WRAP_SWEEP_BATCH);
    for (const r of rows) {
      wrapTitleFallback(r.id); // 收口退位前同样补题（阶段一空转/auto_complete_ms=0 时的兑底；已有题则秒跳）
      // 摘要落地（新增或去重命中）才解绑归档；生成中抢先发言（active）则本次撤台跳过，不打扰用户当下工作台。
      journalFragment(r.id).then(landed => {
        if (!landed) return;
        const s = getSession(r.id);
        if (!s || s.status === 'active') return;
        if (s.status === 'held') { try { releaseHold(r.id); } catch (_) { /* 并发断开/删除，忽略 */ } }
        db.prepare('DELETE FROM channel_sessions WHERE session_id = ?').run(r.id);
        log.info('memory', r.id + ' 空闲收口：碎片已入日记，通道解绑退位（阈值 ' + ms + 'ms）');
      });
    }
  } catch (e) {
    log.warn('memory', '空闲收口扫描异常: ' + (e && e.message || e));
  }
}

// ---------- 模型池调度（优先级选择，无排队、无独占） ----------
// key 是共享资源：同一个 key 可同时服务多个 looping 会话（上游 key 本身支持多并发），
// 调度只是挑「最不 active」的一个：looping 回合数少 → 在用（active/held）会话数少 → 最久未用（轮转摊平）→ id。
// preferPlatform：优先留在原平台（绑定模型失效改选、用户手动选模时用）；
// strict=true 时限定该平台（没有该平台的槽位就返回 null，供手动绑定「就要这个模型」的语义）。
function chooseKey(preferPlatform, strict) {
  const rows = db.prepare('SELECT id, last_used_at FROM model_pool').all();
  if (!rows.length) return null;
  const users = {};   // slot -> 在用会话数（active/held）
  for (const r of db.prepare("SELECT model_slot AS s, COUNT(*) AS c FROM sessions WHERE model_slot IS NOT NULL AND status IN ('active','held') GROUP BY model_slot").all()) users[r.s] = r.c;
  const looping = {}; // slot -> 回合执行中的会话数（内存 runs，库里无此状态）
  for (const [id, run] of runs) {
    if (!run || !run.looping) continue;
    const s = db.prepare('SELECT model_slot FROM sessions WHERE id = ?').get(id);
    if (s && s.model_slot) looping[s.model_slot] = (looping[s.model_slot] || 0) + 1;
  }
  const ranked = rows.slice().sort((a, b) =>
    ((looping[a.id] || 0) - (looping[b.id] || 0)) ||
    ((users[a.id] || 0) - (users[b.id] || 0)) ||
    ((a.last_used_at || 0) - (b.last_used_at || 0)) ||
    (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
  if (preferPlatform) {
    const sub = ranked.filter(r => platformOf(r.id) === preferPlatform);
    if (sub.length) return sub[0];
    if (strict) return null;
  }
  return ranked[0];
}

// 模型 id「平台/模型」或池槽位 id「平台#key下标」→ 平台名。
function platformOf(id) {
  const s = String(id || '');
  const h = s.indexOf('#');
  if (h >= 0) return s.slice(0, h);
  const sl = s.indexOf('/');
  return sl >= 0 ? s.slice(0, sl) : s;
}

// 平台下启用中的模型 id 列表（cfg.models 按 key 展开过，这里去重并保留配置顺序）。
function platformModels(platform) {
  const seen = new Set();
  const out = [];
  for (const m of cfg.models) if (m.enable !== false && m.platform === platform && !seen.has(m.id)) { seen.add(m.id); out.push(m.id); }
  return out;
}

// 用户在 auth.users[].model 里锁定的模型（选填）：新建会话时优先于前端预选。
// 空串 = 未锁定（未启用认证时 user 为空串，同样不命中）。
function lockedModelOf(user) {
  const u = ((cfg.auth && cfg.auth.users) || []).find(x => String(x.user) === String(user || ''));
  return (u && u.model) || '';
}

// 在 key 所属平台的模型里选一个：preferred（会话上次用过的同平台模型）优先；
// 否则取平台内当前绑定会话数最少的（打平按配置顺序），同平台多模型也轮转摊平。
function chooseModel(platform, preferred) {
  const ms = platformModels(platform);
  if (!ms.length) return null;
  if (preferred && ms.includes(preferred)) return preferred;
  const cnt = {};
  for (const r of db.prepare('SELECT model_id, COUNT(*) AS c FROM sessions WHERE model_id IS NOT NULL GROUP BY model_id').all()) cnt[r.model_id] = r.c;
  return ms.reduce((a, b) => ((cnt[b] || 0) < (cnt[a] || 0) ? b : a), ms[0]);
}

// 会话绑定的模型是否支持 vision（图片回传）；决定 read_file 读图行为（见 tools/executor.js）。
function modelVision(session) {
  const m = session.model_id && (cfg.models || []).find(x => x.id === session.model_id);
  return !!(m && m.vision);
}

// 会话绑定模型的自动压缩阈值（models[].max_context，0=未配→不自动压缩）。
// 它不是模型真实上下文窗口，而是用户自己设的「用量线」——到线就压，与真实窗口多大无关。
function modelMaxContext(session) {
  const m = session.model_id && (cfg.models || []).find(x => x.id === session.model_id);
  return (m && Number(m.max_context)) || 0;
}

// 回合起点播种回合一开局的 In token：取「上一回合最后一次上游实报的 prompt_tokens」。
// 不播种的话新回合第一个判据永远是 0（run.turnMaxPt 在 runLoop 里清零），
// 历史早就超线也照样把整段再发一遍，只有等到本回合内出现工具迭代才补判——
// 实测 123903 ≥ 120000 的那一发就是白打的（无 tool_calls 的回合到头来一发都不压）。
// 摘要行的 usage 是「压缩请求自身」的用量（含被截断的旧转写），不代表压缩后的上下文，
// 拿它播种会让刚压完立刻再压，故只认最新摘要之后的行。
function seedTurnMaxPt(sessionId) {
  const last = db.prepare("SELECT MAX(id) AS id FROM messages WHERE session_id = ? AND type = 'summary'").get(sessionId);
  const row = db.prepare(
    "SELECT usage FROM messages WHERE session_id = ? AND role = 'assistant' AND usage IS NOT NULL" +
    " AND id > ? ORDER BY id DESC LIMIT 1"
  ).get(sessionId, (last && last.id) || 0);
  if (!row || !row.usage) return 0;
  try {
    const u = JSON.parse(row.usage);
    return Math.max(0, Number(u && u.pt) || 0);
  } catch (_) { return 0; }
}

// ---------- 模型 profile（prompt+tools 组合） ----------
// 把 cfg 里预加载的自定义 prompt 文本注册给 llm（配置加载时已读入，见 config.js）；
// engine.init 调一次，运行期只按名选取，零 IO。
function registerProfilePrompts() {
  const map = {};
  for (const [name, p] of Object.entries((cfg && cfg.model_profiles) || {})) {
    if (p && p.prompt) map[name] = p.prompt;
  }
  setProfilePrompts(map);
}

// 本轮生效的 profile 名：模型配置默认（cfg.models[].profile）> ''（默认全量，profile-default.txt）。
// 运行期手动切换已全部移除（消息级 profile 参数、sessions.profile 会话绑定均已废弃）；
// 原 advising 阶段强制组合已随顾问模式一并移除。
function resolveProfileName(session) {
  const m = session && session.model_id && (cfg.models || []).find(x => x.id === session.model_id);
  return m && m.profile ? String(m.profile) : '';
}

// 本轮工具定义集：内置 + MCP 全量；先 profile 的 tools_allow 白名单、再叠 tools_deny 黑名单
// （deny 赢，与 mcp_servers 同构；profile 未配 deny = 继承全局 cfg.tools_deny，DEFAULTS 默认屏蔽元工具 lab），
// 按最终名过滤（与发给模型的 tools 字段/prompt.txt dump 同源可对）。allow 空数组 = 零工具（纯文本组合，
// callModel 对空数组不发 tools 字段）；未配 = 全量。只影响模型「看得到什么」：
// 名单外但真实存在的工具若被调用，executor 照常执行（HANDLERS 全表分发），不拦不误杀。
// allowList：调用方给的请求级白名单（API 通道每个请求现传）。传了就以它为准、覆盖 profile 的
// tools_allow；传 undefined 走原有逻辑（其余调用方行为一字不变）。deny 照旧叠加，deny 赢，
// 不因白名单而放宽——白名单只决定「看得见什么」，全局屏蔽仍然有效。
function effectiveTools(profileName, allowList) {
  const prof = profileName && cfg.model_profiles && cfg.model_profiles[profileName];
  const allow = Array.isArray(allowList) ? allowList : (prof && prof.tools_allow);
  const deny = prof && Array.isArray(prof.tools_deny) ? prof.tools_deny : cfg.tools_deny;
  let out = TOOL_DEFINITIONS.concat(mcp.toolDefinitions());
  if (Array.isArray(allow)) {
    const set = new Set(allow);
    out = out.filter(t => t && t.function && set.has(t.function.name));
  }
  if (Array.isArray(deny) && deny.length) {
    const dset = new Set(deny);
    out = out.filter(t => !t || !t.function || !dset.has(t.function.name));
  }
  return out;
}

// API 通道的会话级配置（sessions.api_config，JSON）：{prompt?, tools?}。
// 解析失败/空值一律当空对象：这是每轮必经路径，脏数据不能抛错（非 API 会话拿到的恒为 undefined）。
// 【默认零工具 + 空 prompt】app 会话没配 prompt 时给空串：buildMessages 看到 '' 就连
// system 消息都不发（真裸模型）。不能回落默认模板——那是任务台的 prompt，带 ## Tools/技能清单，
// 应用侧纯问答既不需要，还会让模型把工具调用语法当正文吐出来。
function apiConfigOf(session) {
  const isApp = String((session && session.assistant_type) || '').indexOf('app:') === 0;
  const raw = session && session.api_config;
  if (!raw) return isApp ? { tools: [], prompt: '' } : {};
  let o = {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') o = parsed;
  } catch (_) { o = {}; }
  if (isApp && !Array.isArray(o.tools)) o.tools = [];
  if (isApp && typeof o.prompt !== 'string') o.prompt = '';
  return o;
}

// ---------- 绑定 ----------
// 写入绑定：会话粘住自己的 key+模型（断开/结版/终止不清，跨重启沿用，追问免选），
// 并刷新槽位 last_used_at（「最久未用先上」的轮转依据）。model_id 同时用于展示/统计。
function applyBinding(sessionId, key, modelId) {
  db.prepare('UPDATE model_pool SET last_used_at = ? WHERE id = ?').run(now(), key.id);
  db.prepare('UPDATE sessions SET model_id=?, model_slot=?, last_model_id=?, updated_at=? WHERE id=?')
    .run(modelId, key.id, modelId, now(), sessionId);
}

// 会话绑定的 key+模型是否仍有效：槽位在池里（配置冷加载，改配置需重启，重启后池已重建）、
// 模型在启用列表里（enable:false / 改名 / 整平台删除都会命中失效）。
function bindingValid(session) {
  if (!session || !session.model_slot || !session.model_id) return false;
  if (!db.prepare('SELECT 1 FROM model_pool WHERE id = ?').get(session.model_slot)) return false;
  return platformModels(platformOf(session.model_slot)).includes(session.model_id);
}

// 开回合前确保有效绑定：配置改动导致原模型失效时自动改选「最不 active」的 key，优先留在原平台
//（chooseModel 同平台还偏好旧模型），对用户透明；池完全为空时报错（配置问题，比静默挂起诚实）。
function ensureBinding(session) {
  if (bindingValid(session)) return;
  const old = session.model_id || session.last_model_id || '';
  const key = chooseKey(platformOf(old), false);
  if (!key) throw Object.assign(new Error('无可用模型：请检查配置并重启服务'), { status_code: 503 });
  const plat = platformOf(key.id);
  const modelId = chooseModel(plat, plat === platformOf(old) ? old : '');
  if (!modelId) throw Object.assign(new Error('无可用模型：请检查配置并重启服务'), { status_code: 503 });
  applyBinding(session.id, key, modelId);
  log.info('model', session.id + ' 原绑定失效（' + (old || '无') + '），自动改选 ' + modelId + '（key ' + key.id + '）');
}

// 是否还有待回应的新用户消息（最后一条非 tool 消息是 user）。
function hasPendingUser(sessionId) {
  const rows = loadHistory(sessionId);
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].role === 'tool') continue;
    return rows[i].role === 'user';
  }
  return false;
}

// 手动为会话指定模型（前端弹窗任意可点，已无「占用」概念）：仅回合正在输出时拒绝（换绑语义不明）。
// 模型需在启用配置中且其平台有槽位；已结版/已终止会话换绑后继续（held 待发），
// 若有未回应消息（如终止时留下未回答的提问）则直接 active 并立刻开跑。
function bindToSession(sessionId, modelId) {
  const s = getSession(sessionId);
  if (!s) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const run = runs.get(sessionId);
  if (run && run.looping) throw Object.assign(new Error('会话正在输出，请先终止再切换模型'), { status_code: 409 });
  const want = String(modelId || '');
  const plat = platformOf(want);
  if (!platformModels(plat).includes(want)) throw Object.assign(new Error('模型不存在或已禁用'), { status_code: 409 });
  const key = chooseKey(plat, true);
  if (!key) throw Object.assign(new Error('该平台暂无可用 key（请检查配置并重启）'), { status_code: 409 });
  touch(sessionId, { cancelled_at: null, completed_at: null });
  applyBinding(sessionId, key, want);
  const pending = hasPendingUser(sessionId);
  touch(sessionId, { status: pending ? 'active' : 'held', held_at: pending ? null : now() });
  emitStatus(sessionId);
  log.info('model', sessionId + ' 手动绑定模型 ' + want + '（key ' + key.id + '）');
  if (pending) runLoop(sessionId);
  return { ok: true, model_id: want };
}

// ---------- 断开（held → completed） ----------
// 纯状态动作：key 已无独占与租约，没有任何要「释放」的东西；绑定保持，断开后再发消息仍直接沿用原模型。
// 存在的意义只是把顶部「保持中 · 模型」的状态胶囊收起来（用户确认不再追问）。
function releaseHold(sessionId) {
  const s = getSession(sessionId);
  if (!s) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  if (s.status !== 'held') throw Object.assign(new Error('会话不在保持中'), { status_code: 409 });
  touch(sessionId, { status: 'completed', completed_at: now(), held_at: null });
  bus.emit(sessionId, 'done', { status: 'completed' });
  emitStatus(sessionId);
  return { ok: true };
}

// ---------- 运行控制 ----------
function getRun(sessionId, create) {
  let run = runs.get(sessionId);
  if (!run && create) {
    run = { cancelled: false, procs: new Set(), abortController: null, looping: false };
    runs.set(sessionId, run);
  }
  return run;
}

// 正在执行 AI 回合(looping)的会话 id 列表:供重启保护判断。
// 注意只算「回合执行中」;active 但空闲(等用户输入)与 held 都不算,重启无损失。
function activeRuns() {
  const out = [];
  for (const [id, run] of runs) if (run && run.looping) out.push(id);
  return out;
}

function killRunProcs(run) {
  for (const proc of run.procs) {
    // 远端 executor 任务句柄（remote-exec.js）：发 DELETE 取消，不能本地 kill。
    if (typeof proc.remoteKill === 'function') { try { proc.remoteKill(); } catch (_) {} continue; }
    try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) {
      try { proc.kill('SIGKILL'); } catch (__) {}
    }
  }
  run.procs.clear();
}

// 关闭当前工具批次：给「最后一条带 tool_calls 的 assistant」里还没有回执的调用补合成 tool 行。
// 上游硬约束：assistant.tool_calls 必须逐个配 tool 消息，缺一条整个请求被拒（400）。
// 触发点：取消（含「立即发送」硬中断）、干预跳过同批剩余调用、finalize 兜底（异常退出）。
// 只在批次尾部补：若最后一条非 tool 行已经是 user（历史遗留脏数据、user 插在批次中间），
// 补在后面会造成顺序错乱，交给 llm.buildMessages 的读侧配对过滤处理。
// reason 是一句以冒号结尾的前缀，拼成模型能读懂的「为什么没执行」。
function closeToolBatch(sessionId, reason) {
  // 会话已被删除（用户在工具执行中删了会话）：不再往库里补行，否则留下无法归属的孤儿行。
  if (!getSession(sessionId)) return 0;
  // 只取最后一条非 tool 行 + 它之后的回执 id：走 idx_messages_session，不载全量历史
  //（finalize 每回合都会调一次，长会话下 loadHistory 太贵）。
  const last = db.prepare(
    "SELECT id, role, tool_calls FROM messages WHERE session_id = ? AND role != 'tool' ORDER BY id DESC LIMIT 1"
  ).get(sessionId);
  if (!last || last.role !== 'assistant') return 0; // 最后一条非 tool 行不是 assistant：不是当前批次
  if (!last.tool_calls) return 0;                  // 收尾回复：批次已经闭合
  let calls = [];
  try { calls = JSON.parse(last.tool_calls) || []; } catch (_) { return 0; }
  if (!calls.length) return 0;
  const got = new Set(
    db.prepare(
      "SELECT tool_call_id FROM messages WHERE session_id = ? AND role = 'tool' AND id > ? AND tool_call_id IS NOT NULL AND tool_call_id != ''"
    ).all(sessionId, last.id).map(r => r.tool_call_id)
  );
  let n = 0;
  for (const c of calls) {
    if (!c || !c.id || got.has(c.id)) continue;
    const name = (c.function && c.function.name) || '未知工具';
    const text = 'Error: ' + reason + '本次调用未执行（' + name + '）。';
    const msgId = saveMessage(sessionId, { role: 'tool', tool_call_id: c.id, name, content: text, is_error: true });
    // 同步广播：前端工具卡不能停在「调用中」呼吸态。
    // skipped：这不是工具自己失败，而是用户介入导致没执行——微信端据此不报
    // 「工具调用失败」、不计入失败数（否则一次干预会换来一串误导性告警）。
    bus.emit(sessionId, 'tool_result', {
      tool_call_id: c.id, name, content: text, is_error: true, skipped: true, msg_id: msgId,
    });
    n++;
  }
  if (n) log.info('tool', sessionId + ' 补齐 ' + n + ' 条未执行调用的合成回执（' + reason + '）');
  return n;
}

// ---------- Agent 主循环 ----------
async function runLoop(sessionId) {
  const run = getRun(sessionId, true);
  if (run.looping) return; // 已有循环在跑（下一轮迭代会自动带上最新消息）
  run.looping = true;
  // 回合级 In token 峰值（整轮结束后供自动压缩检查）；记录本回合是否为压缩回合，压缩回合不再自启压缩防递归
  run.turnMaxPt = seedTurnMaxPt(sessionId);
  const wasCompressTurn = !!run.summarizing;
  try {
    await runLoopInner(sessionId, run);
  } catch (err) {
    log.error('engine', 'runLoop ' + sessionId + ' 异常:', err && err.stack || err);
    bus.emit(sessionId, 'error', { message: String(err && err.message || err) });
  } finally {
    run.looping = false;
    finalize(sessionId, run);
    // 自动压缩只在回合完全结束（循环已退、finalize 已收尾）后检查：AI↔tools 交互途中绝不触发。
    // 临时提问回合跳过：它的 turnMaxPt 是旁路请求的用量，拿它判压缩会把主会话压掉。
    if (!run.side) maybeAutoCompress(sessionId, run, wasCompressTurn);
  }
}

// 重启续跑前给中断点那批调用补回执：不伪造执行结果，只告知「服务重启、结果未知」。
// 有了配对回执，buildMessages 才会保留整行 tool_calls——否则它会把无回执的调用剔掉，
// 模型看不到自己发过什么命令，「重启」类任务就靠猜，猜错就无限重试。
function markInterruptedBatch(sessionId) {
  const last = db.prepare(
    "SELECT id, role, tool_calls FROM messages WHERE session_id = ? AND role != 'tool' ORDER BY id DESC LIMIT 1"
  ).get(sessionId);
  if (!last || last.role !== 'assistant' || !last.tool_calls) return 0; // 收尾回复或用户才发完话
  let calls = [];
  try { calls = JSON.parse(last.tool_calls) || []; } catch (_) { return 0; }
  const got = new Set(
    db.prepare(
      "SELECT tool_call_id FROM messages WHERE session_id = ? AND role = 'tool' AND id > ? AND tool_call_id IS NOT NULL AND tool_call_id != ''"
    ).all(sessionId, last.id).map(r => r.tool_call_id)
  );
  let n = 0;
  for (const c of calls) {
    if (!c || !c.id || got.has(c.id)) continue;
    const name = (c.function && c.function.name) || '未知工具';
    saveMessage(sessionId, {
      role: 'tool', tool_call_id: c.id, name,
      content: '[系统] 服务重启，本次调用被中断，执行结果未知：先核实实际状态再决定，不要直接重试。',
    });
    n++;
  }
  return n;
}

function finalize(sessionId, run) {
  // 临时提问回合走独立收尾：必须排在状态守卫之前——中途被「终止」时 status 已被改成 cancelled，
  // 但归档照样要做，否则半截问答会留在上下文里。
  if (run.side) return finalizeSide(sessionId, run);
  const s = getSession(sessionId);
  if (!s || s.status !== 'active') { runs.delete(sessionId); return; }
  const cancelled = run.cancelled;
  // 兜底：回合结束时本批 tool_call 必须逐个有回执。取消/异常/进程被杀都可能留下半批，
  // 缺的补一条「未执行」合成回执——这是「工具调用不匹配」的唯一根治点。
  try { closeToolBatch(sessionId, cancelled ? (run.interruptReason || '用户已终止任务：') : '回合异常结束：'); }
  catch (e) { log.warn('tool', sessionId + ' 关闭工具批次失败：' + (e && e.message || e)); }
  if (cancelled) {
    touch(sessionId, { status: 'cancelled', cancelled_at: now(), completed_at: null });
    runs.delete(sessionId);
    bus.emit(sessionId, 'done', { status: 'cancelled' });
    emitStatus(sessionId);
  } else {
    // 正常结束：进入 held，绑定保持（key 非独占、无租约，不再自动到期）；用户追问直接复用模型，唯一出口是手动「断开」。
    touch(sessionId, { status: 'held', held_at: now(), completed_at: null, cancelled_at: null });
    runs.delete(sessionId);
    bus.emit(sessionId, 'done', { status: 'held' });
    emitStatus(sessionId);
    maybeGenerateTitle(sessionId, s, run);
    // 定时即下班：本回合创建过定时任务 → done 广播后收口（attachBus 监听已在 done 回调里同步捕获绑定入队投递，
    // 此时删绑定不影响微信本次回复送达）。
    if (run.taskWrap) taskClockOut(sessionId);
  }
  // 队首待投递消息：回合已收尾（循环已退、批次已闭合），这是排队模式唯一的安全出口。
  // setImmediate 让 finalize 所在的 finally 先跑完（maybeAutoCompress 会读状态），再开新一轮。
  if (headPending(sessionId)) {
    setImmediate(() => {
      try { deliverPendingHead(sessionId); }
      catch (e) { log.warn('msg', sessionId + ' 待投递消息发送失败：' + (e && e.message || e)); }
    });
  }
}

// 临时提问回合收尾：闭合工具批次（配对硬约束）→ 本轮的行整块存档 → 还原会话状态。
// 常规收尾那几件事一件都不做：不立题、不切 held/cancelled、不投递待投递队列、不触发自动压缩。
function finalizeSide(sessionId, run) {
  try { closeToolBatch(sessionId, '临时提问已结束：'); }
  catch (e) { log.warn('tool', sessionId + ' 关闭工具批次失败：' + (e && e.message || e)); }
  // 存档 = 与「存档会话」同一条 UPDATE，只多一个 id 下界：问答 + 其间所有工具调用与回执整块出上下文。
  // 已归档的行不再重复处理（手动存档叠在上面时不白改一遍）；buildMessages 对 archived 一律跳过，
  // archivedCount 也随之增加，contextId 换代、relay 增量指针自然失效（下一发全量重建）。
  let n = 0;
  try {
    n = db.prepare("UPDATE messages SET type = 'archived' WHERE session_id = ? AND id >= ? AND (type IS NULL OR type != 'archived')")
      .run(sessionId, run.sideFrom || 0).changes;
  } catch (e) { log.warn('msg', sessionId + ' 临时提问存档失败：' + (e && e.message || e)); }
  const back = run.sideRestore || { status: 'held', held_at: null, completed_at: null, cancelled_at: null };
  touch(sessionId, {
    status: back.status, held_at: back.held_at,
    completed_at: back.completed_at, cancelled_at: back.cancelled_at,
  });
  runs.delete(sessionId);
  // 常规收尾信号照发：前端靠 done 复位打字点、streaming 标记、右下角转圈、以及被中断工具卡的占位文案。
  // 旁路回合被「终止」时如果只发 side_done，这些状态会永远停在「干活中」，转圈不会停。
  // status 传 cancelled 而不是还原后的 held：前端据此把没跑完的工具卡标成「已取消」。
  bus.emit(sessionId, 'done', { status: run.cancelled ? 'cancelled' : back.status });
  // 再补一条 side_done：前端据此把本轮产生的节点就地变淡（带上起点 id，免得重拉整段会话）。
  bus.emit(sessionId, 'side_done', { archived: n, from_id: run.sideFrom });
  emitStatus(sessionId);
  log.info('msg', sessionId + ' 临时提问已存档 ' + n + ' 行');
}

// 自动生成标题：每回合结束（finalize 成功分支）过门槛才触发，fire-and-forget 不阻塞收尾。
// 门槛（防「你好」开局把题定了）：
// ① 本轮真实执行过工具（run.toolWorked）→ 立题；
// ② 零工具纯聊不加计数器、由历史现推（重启/压缩免疫）：非注入 user 正文行（type IS NULL，
//    天然排掉 [CTX] channel/memory/scheduler 与 task_brief）≥3 条且总字数 ≥30 才立题，
//    连环「嗯」不算有效对话；不满足等下个 finalize 再判。
// 不带 system prompt：历史 user/assistant 原文（注入行不进，白名单见 llm.titleMessages）+
// 末尾一条标题指令 user，用会话当前 model_id 发一次不传 tools 的调用。
// 失败静默（title 仍空，下个回合结束自动重试）；已有标题（建会话时填写或手动重命名）不再覆盖。
// force=true（仅收口兑底 wrapTitleFallback 传）：跳过 n/chars 现推门槛无条件立题——
// 收口是最后一站，没有下个回合了，差一点的标题也比永远无名强；其余守卫（非空即跳/防重入/
// 清空校验）不受 force 影响，finalize 路径不传维持原门槛。
function maybeGenerateTitle(sessionId, s, run, force) {
  try {
    if (s.title) return;
    const modelId = s.model_id;
    if (!modelId || titling.has(sessionId)) return;
    const history = loadHistory(sessionId);
    if (!force && (!run || !run.toolWorked)) {
      let n = 0, chars = 0;
      for (const r of history) {
        if (r.role === 'user' && !r.type) { n++; chars += String(r.content || '').trim().length; }
      }
      if (n < 3 || chars < 30) return;
    }
    titling.add(sessionId);
    const messages = titleMessages(history, cfg.agent.language);
    callModel(cfg, modelId, messages, null, { key_slot: s.model_slot })
      .then(r => {
        const title = cleanTitle(r && r.content);
        if (!title) return;
        if (!loadHistory(sessionId).length) return; // 生成期间会话被清空：旧历史催生的标题不再回写
        touch(sessionId, { title });
        bus.emit(sessionId, 'title', { title }); // 前端监听：刷新详情页标题 + 重拉会话列表
        log.info('task', sessionId + ' 自动生成标题「' + title + '」');
      })
      .catch(err => log.warn('task', sessionId + ' 生成标题失败：' + String(err && err.message || err)))
      .finally(() => titling.delete(sessionId));
  } catch (e) {
    titling.delete(sessionId);
    log.warn('task', sessionId + ' 生成标题异常：' + String(e && e.message || e));
  }
}

// 收口补题（finalize 的兑底）：finalize 是唯一的立题触发点，而纯聊未过门槛、标题 LLM
// 失败（注释里的「下回合重试」）、取消收尾等路径会让会话带着空 title 被空闲扫描收口，
// 此后再无触发点。两个 sweep（翻 completed / 记忆收口退位）各补一次，force 无条件立题：
// 收口是最后一站，没有下个回合，现推门槛（防「你好」抢题）在此不再适用——差标题也比没标题强。
// 非空即跳/防重入/清空校验等守卫仍由 maybeGenerateTitle 自带；fire-and-forget，
// 与碎片摘要并行各发各的 LLM，无先后耦合（journalFragment 不读 title）。
function wrapTitleFallback(sessionId) {
  try {
    const s = getSession(sessionId);
    if (!s || s.title || !s.model_id) return;
    maybeGenerateTitle(sessionId, s, null, true);
  } catch (e) {
    log.warn('task', sessionId + ' 收口补题异常：' + String(e && e.message || e));
  }
}

// 清洗模型返回的标题：压成单行、去包裹引号，截断到 60 字（手动重命名上限 100，留余量）。
function cleanTitle(raw) {
  let t = String(raw || '').replace(/\s+/g, ' ').trim();
  const q = ['"', '\'', '“', '”', '‘', '’', '「', '」', '『', '』', '《', '》'];
  while (t.length > 2 && q.includes(t[0])) t = t.slice(1).trimStart();
  while (t.length > 1 && q.includes(t[t.length - 1])) t = t.slice(0, -1).trimEnd();
  return t.slice(0, 60);
}

// 读图回传上游有两条取图路，取决于「谁能访问这个 URL」：
// - 服务器形态：签一条公网短链（/p/<id>），模型厂商的服务器来拉；
// - 本地形态：core 监听在回环地址，厂商拉不到 127.0.0.1，改为把压缩后的图内联成 data URL
//   （llm.js 侧本来就接受这个形态——用户粘贴附件的 image_url 走的就是它）。
// 只认 AGENT_IMAGE_INLINE=1（local/start.sh 注入）：服务器不设 → 完全走原路径。
const INLINE_IMAGE_MAX_BYTES = 1.5 * 1024 * 1024;
const INLINE_IMAGE_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif',
};

function inlineImageDataUrl(abs) {
  if (String(process.env.AGENT_IMAGE_INLINE || '') !== '1') return null;
  const mime = INLINE_IMAGE_MIME[path.extname(abs).toLowerCase()];
  if (!mime) return null;
  try {
    // 上限按原文件字节算（base64 约 1.34 倍）：超限宁可不发——llm 侧会照旧降级成
    // 「像素未送达」——也不把请求体顶爆（.imgcache 产物已压到长边 2000px，正常远低于上限）。
    if (fs.statSync(abs).size > INLINE_IMAGE_MAX_BYTES) return null;
    return 'data:' + mime + ';base64,' + fs.readFileSync(abs).toString('base64');
  } catch (_) { return null; }
}

async function runLoopInner(sessionId, run) {
  let iter = 0;
  // 已纳入模型请求的最大消息 id；用于判断是否有尚未被回应的新 user 消息
  // （不能用“最后一条非 tool 消息是 user”判断：流式输出期间到达的消息会排在 assistant 之前而被漏掉）
  let lastIncludedId = 0;
  const maxIter = cfg.agent.max_tool_iterations;
  while (!run.cancelled && iter < maxIter) {
    const session = getSession(sessionId);
    if (!session || session.status !== 'active' || !session.model_id) break;
    session.history = loadHistory(sessionId);
    for (const m of session.history) if (m.id > lastIncludedId) lastIncludedId = m.id;
    // 自动压缩：本回合已用到的 In token 峰值（上一轮上游实报值）达到模型配的 max_context，
    // 就地把握回合切成压缩回合——不新开 run、不发 auto_compress 提议，前端无感（产物就是摘要卡片，
    // 与手点「压缩」完全同一条路径：下一圈的 compressing 分支换 prompt、摘要落库归档）。
    // 检查点必须在请求发出之前：这个数字是上一轮的真实值，下一轮只会更大。
    // 压缩回合自身不再判（run.summarizing 已真），否则会把自己再压一遍。
    const maxCtx = modelMaxContext(session);
    if (maxCtx > 0 && !run.summarizing && (run.turnMaxPt || 0) >= maxCtx) {
      log.info('msg', sessionId + ' 自动压缩：回合 In ' + run.turnMaxPt + ' ≥ max_context ' + maxCtx);
      run.summarizing = true;
      // 标记「这是回合内自动压缩」：摘要落地后要接着跑完原任务（见 isSummary 分支），
      // 与用户手点「压缩」发起的独立压缩回合区分开（那种压完就该停）。
      run.compactAuto = true;
    }
    // 压缩回合（run.summarizing = 由「压缩」按钮发起、尚未产出摘要）：
    // 沿用默认 system prompt + 正常历史 + 同一套 tools，末尾追加一条压缩指令 user（见 llm.compressMessages），
    // 请求与上一发常规请求只差尾部这一段，前缀缓存整段命中。
    // 发送前为历史里的 image_ref 块现签公网外链（GET /p/<id>，同 mint_public_link）：
    // 每次请求重签，回合内多轮迭代/重试永不过期；DB 只存几十字符的 rel，base64 不进库不进请求体。
    // base_url 未配/校验不过/mint 异常时返回 null，buildMessages 降级为文字占位；本地形态
    // 没有公网前缀时改走内联 data URL（同见 inlineImageDataUrl），厂商拉不到回环地址。
    // image_rel 可能是压缩无收益时直指的原文件：与 mint_public_link 同款 realpath 复核，
    // 防任务目录里指向外部的符号链接图片被签上公网。
    const mintImageUrl = (rel) => {
      const pl = cfg.public_link || {};
      let dir, real;
      try {
        dir = taskDirOf(sessionId);
        real = fs.realpathSync(resolveInTask(dir, rel));
        if (real !== dir && !real.startsWith(dir + path.sep)) return null;
      } catch (_) { return null; }
      // 符号链接复核先做完再分叉：内联形态同样不能让任务目录外的图出去（见 inlineImageDataUrl）。
      if (!pl.base_url) return inlineImageDataUrl(real);
      try {
        return pl.base_url + '/p/' + publicFiles.mint({ sessionId: sessionId, rel, ttlMs: pl.ttl_ms });
      } catch (_) { return null; }
    };
    const compressing = !!run.summarizing;
    // profile（prompt+tools 组合）：每迭代现解，前端切模式后下一个请求即生效；
    // 压缩回合同样跟随（小模型会话点「压缩」若回退默认大模板，当场撑爆）。
    const profileName = resolveProfileName(session);
    // API 通道的会话级覆盖（sessions.api_config，见 routes/app-api.js）：非 API 会话恒为空对象，
    // 走原有 profile 逻辑，行为一字不变。压缩回合也必须带上同一个 promptOverride——
    // 压缩请求要与常规请求字节同构，system 段一换前缀缓存整段全断。
    const apiCfg = apiConfigOf(session);
    const messages = compressing
      ? compressMessages(session, (cfg.agent || {}).language, mintImageUrl, profileName, apiCfg.prompt)
      : buildMessages(session, (cfg.agent || {}).language, mintImageUrl, profileName, undefined, undefined, apiCfg.prompt);
    // 发送形态摘要（debug）：只打角色/块类型/数量，不打 URL 与内容；定位「图没到模型」时
    // 一眼区分发送侧没拼上图（image 计数为 0）与上游吞图（计数正确但模型说没看到）。
    if (log.isDebugEnabled && log.isDebugEnabled()) {
      log.debug('req', sessionId + ' 发送形态: ' + messages.map(m => {
        if (Array.isArray(m.content)) {
          const imgs = m.content.filter(b => b && b.type === 'image_url').length;
          const unmin = m.content.filter(b => b && b.type === 'image_ref').length;
          const dead = m.content.filter(b => b && b.type === 'text' && String(b.text || '').indexOf('[图片外链不可用') === 0).length;
          return m.role + '(块 ' + m.content.length + (imgs ? ', image ' + imgs : '') + (unmin ? ', 漏签 ' + unmin : '') + (dead ? ', 断链 ' + dead : '') + ')';
        }
        const txt = String(m.content || '');
        return m.role + (m.tool_calls ? '[calls]' : '')
          + (txt.includes('"already_delivered"') ? '[图重复读挡回]' : '');
      }).join(' '));
    }
    // 内置工具 + 启动时发现的 MCP 工具（按 profile 白名单过滤），一起随 system prompt 发给模型。
    // 压缩回合也照发：tools 段在最前，删掉等于断整段前缀缓存（尾部指令已写明不要调用工具）。
    const tools = effectiveTools(profileName, apiCfg.tools);

    let result = null;
    let lastErr = null;
    for (let attempt = 0; attempt <= cfg.agent.max_retries && !run.cancelled; attempt++) {
      try {
        result = await streamAssistant(sessionId, run, session, messages, tools);
        break;
      } catch (err) {
        lastErr = err;
        // 无 upstream_status = 网络层失败或中断（含「停止」「立即发送」的 abort）：relay 在收到
        // 上游 200 头时就已 put，而这边没拿到响应头、指针还停在上一轮，不作废就会在下一轮把
        // 重复的增量再拼一遍 → tool_call_mismatch。直接清指针，下一轮走全量 + Reset 覆盖。
        // 有 upstream_status 的 429/5xx 则确定没写缓存，保留指针，重试发空增量最省。
        if (!err.upstream_status) invalidateContext(contextIdOf(session));
        const retriable = !err.upstream_status || err.upstream_status === 429 || err.upstream_status >= 500;
        if (!retriable || attempt === cfg.agent.max_retries) break;
        // 重试用的是同一份 messages（数组一字未变），所以增量上下文会发空 body，
        // 只花百来字节就能让 relay 用缓存重发。这行日志是用来对上那笔账的。
        log.warn('model', sessionId + ' 第 ' + (attempt + 1) + '/' + cfg.agent.max_retries +
          ' 次重试：' + String(err.message || '').slice(0, 100));
        await sleep(2000 * (attempt + 1));
      }
    }
    if (run.cancelled) break;
    if (!result) {
      const text = '⚠️ 模型调用失败：' + (lastErr && lastErr.message || '未知错误');
      // type='error_note'：留痕给 UI，但不进模型上下文（buildMessages 跳过），
      // 否则失败文案会当成模型的真实回复一直带下去。
      const errId = saveMessage(sessionId, { role: 'assistant', content: text, type: 'error_note' });
      bus.emit(sessionId, 'assistant_message', { id: errId, content: text, error: true, created_at: now() });
      break;
    }

    // 容错：部分模型把参数多包一层 arguments/function 外层，统一解包后再落库与执行。
    // 写回历史的 tool_calls 也是解包后的干净形状，避免模型模仿自己上一轮的错误样本。
    if (result.tool_calls) {
      for (const tc of result.tool_calls) {
        const fixed = unwrapToolArgs(tools, tc.name, tc.arguments);
        if (fixed) {
          log.debug('tool', sessionId + ' ' + tc.name + ' 参数包裹外层已自动解包（原形头: ' + String(tc.arguments).slice(0, 120).replace(/\s+/g, ' ') + '）');
          tc.arguments = JSON.stringify(fixed);
        }
        // schedule 兑底（有意识的务实特例）：GLM 系模型习惯把 op 当「操作名的一部分」省略（思考链里写
        // "Use schedule create"）——op 缺失但 create 参数形齐（brief 只属于 create）时推断补全并
        // 写回，让落库/送检/历史回放三处一致；形状有歧义仍走 Missing 报错，绝不猜。
        if (tc.name === 'schedule' && tc.arguments) {
          try {
            const a = JSON.parse(tc.arguments);
            if (a && typeof a === 'object' && a.op == null && a.brief && a.cron_expr && a.prompt) {
              a.op = 'create';
              tc.arguments = JSON.stringify(a);
              log.debug('tool', sessionId + ' schedule 缺 op，按 create 参数形推断补全并写回');
            }
          } catch (_) { /* 非法 JSON 交给预检报错 */ }
        }
      }
    }

    // 保存 assistant 消息
    const hasTools = result.tool_calls && result.tool_calls.length > 0;
    // 参数校验预扫描：任一 tool call 结构性错误（JSON 非法/缺必填）→ 整条标 errAck。
    // 该行仍入库（UI 可见可排查），但 buildMessages 发请求时连同关联 tool 回执整轮跳过，
    // 改以一条 user 错误提示替代，防止模型模仿自己的坏样本反复出错死循环。
    let isErrAck = false;
    if (hasTools) {
      for (const tc of result.tool_calls) {
        if (checkToolArgs(tools, tc.name, tc.arguments).error) {
          isErrAck = true;
          // 落一条现场拍证：解包后仍缺参的原始拼接串头——区分「模型真没写」与「写到哪被弄丢」，日志不再靠猜。
          log.debug('tool', sessionId + ' 参数预检失败 ' + tc.name + '（拼接串头: ' + String(tc.arguments || '').slice(0, 160).replace(/\s+/g, ' ') + '）');
          break;
        }
      }
    }
    const msgRow = {
      role: 'assistant',
      type: isErrAck ? 'errAck' : null,
      content: result.content || '',
      reasoning: result.reasoning || null,
      tool_calls: hasTools ? result.tool_calls.map(tc => ({
        // 缺 id 时补全，保证与 tool 回执落库用的 id 一致（buildMessages 按 id 配对丢弃）
        id: tc.id || ('call_' + Math.random().toString(36).slice(2, 10)), type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })) : null,
      // 落库与 SSE 事件共用同一时间戳:前端流式收尾时直接拿来渲染时间行,重进会话后时刻不跳变
      created_at: now(),
      // token 用量快照（msg-actions 展示 In/Out/命中率）：上游不报 details 时 cached 置 null 以区分“未报”与“0 命中”
      usage: result.usage ? {
        pt: result.usage.prompt_tokens || 0,
        ct: result.usage.completion_tokens || 0,
        cached: result.usage.prompt_tokens_details
          ? (result.usage.prompt_tokens_details.cached_tokens || 0) : null,
      } : null,
    };
    const assistantId = saveMessage(sessionId, msgRow);
        if (isErrAck) log.info('msg', sessionId + ' 本轮 tool call 参数错误，assistant 标记 errAck（不再进入模型上下文）');
        recordModelUsage(sessionId, session.model_id, result.usage);
        // 回合级 In token 峰值：工具迭代只会越滚越大，取各轮 prompt_tokens 最大值作自动压缩判据
        if (msgRow.usage && msgRow.usage.pt > (run.turnMaxPt || 0)) run.turnMaxPt = msgRow.usage.pt;
        // 「压缩」回合的总结判定：压缩指令发出去，模型回来的第一段非空文本就是摘要——带不带
        // 工具都算（模型常为了把摘要写准先调一次工具查证，这一轮的文字同样是摘要，不能当普通
        // 回复落库）。空文本（纯工具调用、一个字没写）不算，run.summarizing 保持，下一轮继续压。
        const isSummary = compressing && !!String(msgRow.content || '').trim();
        bus.emit(sessionId, 'assistant_message', {
              id: assistantId, content: msgRow.content, reasoning: msgRow.reasoning,
              tool_calls: msgRow.tool_calls, type: msgRow.type, created_at: msgRow.created_at,
              usage: msgRow.usage, is_summary: isSummary,
            });
            if (isSummary) {
              // 摘要落地：这条收尾答复在库里标成 type='summary'
              //（前端重渲染成摘要卡片；也是模型上下文的起点），并把之前的消息存档：
              //   type='archived' 行 UI 照常展示，但 buildMessages 不再发给模型——
              //   后续对话从这条摘要开始，旧历史不再烧 token。
              // 旧摘要行（多轮压缩）一并存档：被新摘要覆盖替代，不再进上下文。
              run.summarizing = null;
              // 摘要已落地：清掉本回合的 In 峰值，后续轮次按压缩后的新上下文重新计量。
              // 不清就会拿旧值立刻再触发一次（死循环）；清了则压完仍超还能再压（支持连续压缩）。
              run.turnMaxPt = 0;
              if ((msgRow.content || '').trim()) {
                db.prepare("UPDATE messages SET type = 'summary' WHERE id = ?").run(assistantId);
                const n = db.prepare(
                  "UPDATE messages SET type = 'archived' WHERE session_id = ? AND id < ?" +
                  " AND (type IS NULL OR type != 'archived')"
                ).run(sessionId, assistantId).changes;
                log.info('msg', sessionId + ' 压缩摘要 ' + assistantId + ' 落库，存档之前 ' + n + ' 条消息（不再发给模型）');
              }
              // 回合内自动压缩把正在跑的任务切成了摘要，摘要一落地就地续跑：
              // 没有工具回执可用时补一条 user 指令接回原任务，否则会直接走到下面的 !hasTools 收尾，
              // 任务停在半路，要用户再喊一声才动。有工具回执时不插消息也不 continue——落到下面
              // 执行工具，回执紧跟在摘要后面，本身就是续跑输入。
              if (run.compactAuto) {
                run.compactAuto = false;
                if (!hasTools) {
                  const resumeText = '上下文已压缩，请继续完成原任务。';
                  const resumeId = saveMessage(sessionId, { role: 'user', content: resumeText });
                  bus.emit(sessionId, 'user_message', { id: resumeId, content: resumeText, created_at: now() });
                  continue;
                }
              }
            }

    if (!hasTools) {
      // 「干预」升级过的待投递消息：本条回复已落库，正是安全边界——直接插话并继续同一回合
      //（不用等 finalize 再开新一轮，模型能接着刚才的上下文改弦更张）。
      const head = headPending(sessionId);
      if (head && head.mode === 'interject') {
        deliverPendingHead(sessionId);
        continue;
      }
      // 回合结束；但若期间用户又发了新消息（live 投递），继续下一轮而不是收尾
      if (!hasUserSince(sessionId, lastIncludedId)) break;
      continue;
    }

    // 执行工具
    const vision = modelVision(session);
    // 干预（整批还没开跑）：一个工具都不执行，整批补「未执行」回执后立刻插话。
    // 顺序不能反：必须先闭合批次（写完全部 tool 回执）再写 user 行，否则 user 会夹在
    // assistant.tool_calls 与 tool 回执之间，上游直接拒收。
    const headBeforeBatch = headPending(sessionId);
    if (headBeforeBatch && headBeforeBatch.mode === 'interject') {
      closeToolBatch(sessionId, '用户已介入并要求中止：');
      deliverPendingHead(sessionId);
      iter++;
      continue;
    }
    // 标题门槛信号：本批参数预检通过并真实执行 = 会话在干实事（finalize 据此判是否立题，
    // 见 maybeGenerateTitle）；errAck 批（参数畸形、下轮整轮对模型不可见）不算，
    // 被干预整批跳过（上面已 continue）也不计。
    if (!isErrAck) run.toolWorked = true;
    for (const tc of msgRow.tool_calls) {
      if (run.cancelled) break;
      const id = tc.id;
      log.debug('tool', sessionId + ' 调用 ' + tc.function.name + ' 参数: ' + String(tc.function.arguments || ''));
      bus.emit(sessionId, 'tool_call', { id, name: tc.function.name, arguments: tc.function.arguments });
      let output;
      let isError = false;
      // 参数校验：解包后仍非法（JSON 不合法/缺必填）就直接挡下，绝不把 undefined 交给 shell 执行
      const chk = checkToolArgs(tools, tc.function.name, tc.function.arguments);
      if (chk.error) {
        // 把正确形状告诉模型，替它纠正包装习惯
        output = chk.error;
        isError = true;
      } else {
        // 工具执行中的增量输出（terminal 长命令）：50ms 或 16KB 合并成一帧 SSE，避免逐行刷包
        let liveBuf = '';
        let liveTimer = null;
        const flushLive = () => {
          if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
          if (!liveBuf) return;
          const chunk = liveBuf;
          liveBuf = '';
          bus.emit(sessionId, 'tool_output', { id, chunk });
        };
        try {
          output = await executeTool({ sessionId, taskDir: taskDirOf(sessionId), workDir: sessionWorkDir(sessionId), run, cfg, db, vision,
            onTaskCreated: () => { run.taskWrap = true; }, onCard: (card) => bus.emit(sessionId, 'ui_card', card),
            onOutput: (s) => { liveBuf += s; if (liveBuf.length >= 16384) flushLive(); else if (!liveTimer) liveTimer = setTimeout(flushLive, 50); },
            onDeepThink: (info) => {
              const m = (cfg.models || []).find(x => x.id === session.model_id);
              const supported = !!(m && m.thinking_params && Object.keys(m.thinking_params).length);
              log.info('skills', sessionId + ' 技能 ' + (info && info.skill) + ' 要求深度思考，本回合自动开启' + (supported ? '' : '（当前模型未配置 thinking_params，不生效）'));
              bus.emit(sessionId, 'think_auto', { on: true, skill: info && info.skill, supported });
            } }, // 通用 UI 卡片 → SSE（ctx 由 executeTool 透传给 MCP 与内置工具） // 定时即下班：工具只打标记，收口在 finalize（回合结束后才能解绑归档）

            tc.function.name, chk.args);
        } catch (err) {
          output = 'Error: ' + (err && err.message || String(err));
          isError = true;
        }
        flushLive();
      }
      // 工具可返回 {text, image_rel}（read_file 读图且模型支持 vision，压缩产物在 .imgcache/，
      // text 是 imageReceipt 生成的结构化 JSON 回执）：落库时以 image_ref 内容块拼进 tool 消息
      // （哨兵 JSON，见 llm.js encodeBlocks）；buildMessages 发请求前把未消费的图现签成公网
      // 外链 image_url 块，并入该批回执之后的一条 user 消息发送（tool 角色带图非标准形态，
      // 上游支持度差）；前端工具卡走带 cookie 的下载路由渲染。
      let outText;
      let imageRel = null;
      if (output && typeof output === 'object' && typeof output.text === 'string') {
        outText = output.text;
        if (output.image_rel) imageRel = String(output.image_rel);
      } else {
        outText = String(output == null ? '' : output);
      }
      if (run.cancelled && !isError) outText = (outText ? outText + '\n' : '') + '（用户已终止任务）';
      // 只拦「同一批 tool call 里重复读同一文件」：一次请求里塞两份完全相同的图没意义。
      // 跨批次重读一律放行。不按「本回合投递过没有」拦，也不按「图还在不在上下文里」拦：
      // 前者会把第二次读取永久锁死（实测模型被逼去重新造图）；后者靠服务端推测模型看没看到，
      // 一厢情愿——模型说拿不到就该给。再者文件可能已被重新生成，路径相同内容不同，
      // 拦掉就是把新像素挡在门外（压缩产物的 rel 含 size+mtime，不同内容自然是不同 rel）。
      if (imageRel) {
        if (!run.imgDelivered) run.imgDelivered = new Map();
        if (run.imgDelivered.get(imageRel) === iter) {
          const patched = patchImageReceipt(outText, {
            image_attached: false, reason: 'already_delivered', retryable: true,
            hint: '同一批 tool call 里已为这个文件投递过图片，本次不再重复；需要重看时在下一轮再读即可',
          });
          outText = patched !== null
            ? patched
            : outText + '\n[同一批 tool call 里已为这个文件投递过图片，本次不再重复；需要重看时在下一轮再读即可]';
          imageRel = null;
        } else {
          run.imgDelivered.set(imageRel, iter);
        }
      }
      // 回执自报的「环境故障」也算失败（UI 打 ✕、库里 is_error=true），预期拒绝不算：
      // no_vision / too_large / past_session / already_delivered / link_unavailable 都是正常答复。
      // 限定工具名再解析，避免把 db 的大块查询结果白解一遍。
      if (!isError && tc.function.name === 'read_file' && typeof outText === 'string' && outText.charAt(0) === '{') {
        try {
          const o = JSON.parse(outText);
          if (o && o.kind === 'image' && o.ok === false && (o.reason === 'decode_failed' || o.reason === 'sharp_missing')) isError = true;
        } catch (_) { /* 非结构化回执（旧格式）不处理 */ }
      }
      log.debug('tool', sessionId + ' ' + tc.function.name + (isError ? ' 失败: ' : ' 完成: ') + outText);
      const toolContent = imageRel
        ? encodeBlocks([
            { type: 'text', text: outText },
            { type: 'image_ref', rel: imageRel },
          ])
        : outText;
      // 先落库再广播：回执带上消息行 id（msg_id），前端工具卡据此挂「删除本条」按钮
      const toolMsgId = saveMessage(sessionId, { role: 'tool', tool_call_id: id, name: tc.function.name, content: toolContent, is_error: isError });
      bus.emit(sessionId, 'tool_result', {
        tool_call_id: id, name: tc.function.name,
        // 工具卡只是实时预览切片；落库与模型上下文是全文——不加标记会被读成「工具只输出了这么多」。
        content: outText.length > 20000 ? outText.slice(0, 20000) + '\n…（工具卡仅显示前 20000 字符，完整结果见模型上下文/历史重载）' : outText,
        is_error: isError,
        // 实时工具卡预览图：带 cookie 的会话内下载路由（与历史重渲染同源），非 base64
        image_url: imageRel ? '/api/sessions/' + encodeURIComponent(sessionId) + '/files/download?path=' + encodeURIComponent(imageRel) : undefined,
        msg_id: toolMsgId,
      });
      // 干预（当前工具已跑完、回执已落库）：同批剩余调用不再执行，闭合批次后立刻插话。
      // 不杀进程——这就是「干预」与「立即发送」的唯一区别。
      const headAfterTool = headPending(sessionId);
      if (headAfterTool && headAfterTool.mode === 'interject') {
        closeToolBatch(sessionId, '用户已介入并要求中止：');
        deliverPendingHead(sessionId);
        break;
      }
    }
    // 取消（含「立即发送」硬中断）：本批还没跑到的调用补合成回执，否则库里留下
    // 「有调用无回执」的孤儿行，下一轮请求必被上游拒收（本次顺手修掉的存量 bug）。
    if (run.cancelled) closeToolBatch(sessionId, run.interruptReason || '用户已终止任务：');
    iter++;
  }
  if (iter >= maxIter && !run.cancelled) {
    const text = '⚠️ 已达到最大工具迭代次数（' + maxIter + '），自动停止。可继续输入让我接着干。';
    const stopId = saveMessage(sessionId, { role: 'assistant', content: text });
    bus.emit(sessionId, 'assistant_message', { id: stopId, content: text, created_at: now() });
  }
}
// 解析单条 SSE meta 行（按第一个 ':' 切 k,v 分发），构造回调供 streamAssistant 使用。
// 状态 last_id / retry_time 跨多次调用保持（一次 streamAssistant 内），便于后续关联。
// 分发规则（来自 SSE 调试日志规范）：
//   id    → last_id = v         （静默）
//   retry → retry_time = v      （静默）
//   event → log.debug event 名  （如 'event: error'）
//   k=''  && v='ping'           → 当作 event=ping，debug 打
//   k=''  其他                  → 注释行（如 :keep-alive），debug 打
//   其它                       → 未知字段，debug 打原行
function makeSseMetaHandler(sessionId) {
  let last_id = null;
  let retry_time = null;
  return function handleSseMeta(line) {
    const t = line.trim();
    const i = t.indexOf(':');
    const k = i < 0 ? t : t.slice(0, i);
    const v = i < 0 ? '' : t.slice(i + 1).trim();
    if (k === 'id') {
      last_id = v;
    } else if (k === 'retry') {
      retry_time = v;
    } else if (k === 'event') {
          log.debug('sse', sessionId + ' event: ' + v);
        } else if (k === '' && v === 'ping') {
          log.debug('sse', sessionId + ' event: ' + v);
        } else if (k === '') {
          log.debug('sse', sessionId + ' comment: ' + v);
        } else {
          log.debug('sse', sessionId + ' meta: ' + line);
        }
  };
}


// 流式接收 assistant 输出并转发 SSE。返回 callModel 结果。
async function streamAssistant(sessionId, run, session, messages, tools) {
  run.abortController = new AbortController();
  // 工具参数流式调试计数：start 建卡次数 / 参数碎片数 / 累计字符（判断上游是否真的分片下发）
  const tcDbg = { starts: 0, frags: 0, chars: 0 };
  try {
    const handleSseMeta = makeSseMetaHandler(sessionId);
    // key_slot 定位会话占用的具体 key 副本（model_id 只到「平台/模型」）
    const result = await callModel(cfg, session.model_id, messages, tools, {
      key_slot: session.model_slot,
      // 增量上下文用：<core_id>:<user>:<session_id>:<archived_cnt>。
      // archived_cnt = 已被压缩掉的行数，它就是「压缩代数」：压缩后自增 → id 自变 →
      // relay 找不到缓存并回 409 → 发全量重建。裁剪不改它（只换内容不删行），
      // 所以裁剪不会打断增量。只有带 store: true 的模型才真的用它（llm.js 判断）。
      context_id: contextIdOf(session),
      signal: run.abortController.signal,
      shouldCancel: () => run.cancelled,
      onText: delta => bus.emit(sessionId, 'assistant_delta', { text: delta }),
      onReasoning: delta => bus.emit(sessionId, 'reasoning_delta', { text: delta }),
      // 工具调用早反馈：id+name 就绪即建卡，参数碎片流式下发（长参数生成期间前端不再空等）
      onToolCallStart: t => {
        tcDbg.starts++;
        log.debug('tool', sessionId + ' tool_call 早反馈：建卡 name=' + t.name + ' id=' + t.id);
        bus.emit(sessionId, 'tool_call_start', { id: t.id, name: t.name });
      },
      onToolCallArgs: t => {
        tcDbg.frags++;
        tcDbg.chars += (t.args || '').length;
        // 首片必打，其后每 20 片一行，避免超大参数刷屏
        if (tcDbg.frags === 1 || tcDbg.frags % 20 === 0)
          log.debug('tool', sessionId + ' tool_call 参数流式：第 ' + tcDbg.frags + ' 片，累计 ' + tcDbg.chars + ' 字');
        bus.emit(sessionId, 'tool_call_args', { id: t.id, args: t.args });
      },
      // 本轮是否启用深度思考；由 postUserMessage 从消息 POST 参数写进 run
      deepThink: !!run.deepThink,
      onMeta: handleSseMeta,
      onFetchParams: params => log.debug('req', JSON.stringify(params, null, 2)),
      onBadData: raw => log.warn('sse', sessionId + ' 坏帧：' + raw.slice(0, 200)),
      // data 解析成功但没有 choices 也无 usage 的怪帧（含 evt.error 的错误帧已在 callModel 内转 throw 上屏）：
      // 之前会伪装成"0 字"沉默忽略，这里 warn 把原始 evt 打出来便于定位。
      onBadEvent: evt => log.warn('sse', sessionId + ' 上游怪帧（无 choices）：' + JSON.stringify(evt).slice(0, 500)),
    });
    // 本轮上游响应总览：帧数 + 文本长度 + 工具调用 + finish + aborted。
    // sseFrames=0 且 aborted=false 表示上游未发任何 data（疑似流异常）；其他情况可快速区分
    // “上游发了一堆帧但 content 为空” 与 “根本没调用成功”。
    // 末尾附工具参数流式统计：frags=1 说明上游把整段参数打包在单帧里（前端看不到逐片效果，非链路 bug）。
    // aborted 细分来源：cancel=用户终止置位；stream=未置取消标志但流被 AbortError 掐断
    //（如上游连接异常），排查时一眼区分“被人停了”与“链路自己断了”。
    log.info('sse', sessionId + ' 本轮汇总：帧 ' + (result && result.sseFrames || 0) +
          '，finish=' + (result && result.finish_reason || '-') +
          '，aborted=' + (result && result.aborted ? (run.cancelled ? 'cancel' : 'stream') : 'false') +
          (tcDbg.starts ? '，tool_call早建卡 ' + tcDbg.starts + ' 张，参数碎片 ' + tcDbg.frags + ' 片/' + tcDbg.chars + ' 字' : ''));
    return result;
  } finally {
    run.abortController = null;
  }
}

function hasUserSince(sessionId, sinceId) {
  const r = db.prepare(
    "SELECT COUNT(*) AS c FROM messages WHERE session_id = ? AND role = 'user' AND id > ?"
  ).get(sessionId, sinceId);
  return r.c > 0;
}

// 校验工具调用参数，返回 { args, error }。error 非空 = 结构性错误（JSON 非法/缺必填）：
// 执行挡下，且整条 assistant 标 errAck，发请求时整轮移出模型上下文（见 llm.buildMessages），
// 防止模型模仿自己的坏样本反复出错死循环。args 为空串视为空对象（无参工具正常执行）。
function checkToolArgs(tools, name, raw) {
  const s = String(raw == null ? '' : raw).trim();
  let args;
  if (!s) args = {};
  else {
    try { args = JSON.parse(s); }
    catch (_) {
        return { args: null, error: 'Error: Invalid tool call arguments (not valid JSON).' };
    }
  }
  const def = (tools || []).find(t => t && t.function && t.function.name === name);
  const required = def && def.function.parameters && def.function.parameters.required;
  // null/undefined 都算缺；空串放行（如 write_file content:"" 写空文件合法），
  // 必填串参传空的场景由各工具自己的中文校验兑底（path 空→「路径不能为空」，url 空→「缺少参数 url」…）。
  const missing = required && required.length
    ? required.filter(k => args[k] == null) : [];
  if (missing.length) {
    // 错误回显面向弱模型：点名缺失字段 + 枚举候选值 + 指出必须落在参数顶层（信封形错误现场教学）。
    const props = (def && def.function.parameters && def.function.parameters.properties) || {};
    const hints = missing.map(k => (props[k] && Array.isArray(props[k].enum)) ? k + '（可选值：' + props[k].enum.join('|') + '）' : k);
    return { args: null, error: 'Error: ToolCall Missing Params: ' + hints.join('、') + '。必填参数缺失，请补全后重新调用（参数必须直接放在顶层，不要包在 arguments 等外层里）。' };
  }
  return { args, error: null };
}

function toolSchemaOf(tools, name) {
  for (const t of tools || []) if (t && t.function && t.function.name === name) return t.function.parameters || null;
  return null;
}

// 部分弱模型会把工具参数多包一层外层（{"arguments":{...}} 甚至多层/信封形），
// 这里按工具 schema 剥回顶层载荷。返回解包后的对象；无包裹或解析失败返回 null（保留原样）。
function unwrapToolArgs(tools, name, raw) {
  const schema = toolSchemaOf(tools, name);
  let cur = raw;
  let changed = false;
  for (let i = 0; i < 5 && cur != null; i++) {
    if (typeof cur === 'string') {
      try { cur = JSON.parse(cur); changed = true; } catch (_) { return null; }
      continue;
    }
    if (typeof cur !== 'object' || Array.isArray(cur)) return null;
    const keys = Object.keys(cur);
    const hasArgProp = !!(schema && schema.properties && schema.properties.arguments);
    let inner = null;
    // {"arguments": {...}} / {"parameters": {...}}：仅当该键不是工具自身的参数名
    if (!hasArgProp && keys.length === 1 && (keys[0] === 'arguments' || keys[0] === 'parameters')
        && cur[keys[0]] && typeof cur[keys[0]] === 'object') {
      inner = cur[keys[0]];
    }
    // {"function": {...}} 信封
    if (!inner && keys.length === 1 && keys[0] === 'function' && cur.function && typeof cur.function === 'object') inner = cur.function;
    // {"name": "...", "arguments": {...}} 信封（arguments 为字符串时先解一层再判）：若顶层除信封键外还有
    // 兄弟键（如模型把 op 落在包裹外），必须合并保留——只剥层不吞键；
    // 曾因吞掉顶层 op 造成「Missing Params: op」无限重试死循环。
    if (!inner && !hasArgProp && cur.arguments != null && !Array.isArray(cur.arguments)) {
      let a = cur.arguments;
      if (typeof a === 'string') { try { a = JSON.parse(a); } catch (_) { a = null; } }
      if (a && typeof a === 'object') {
        if (Object.keys(cur).length === 1) inner = a;
        else {
          inner = Object.assign({}, cur);
          delete inner.arguments;
          Object.assign(inner, a);
        }
      }
    }
    if (!inner) break;
    cur = inner;
    changed = true;
  }
  if (typeof cur === 'string') { try { cur = JSON.parse(cur); changed = true; } catch (_) { return null; } }
  if (!changed || !cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
  return cur;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ---------- 对外 API ----------
// 新建即绑模（无排队）：指定了优先模型（welcome 预选）就取其平台「最不 active」的 key；
// 模型无效或平台无槽位退回全局优先级选。池完全为空直接报错（配置问题），不建吊儿郎当的会话。
// 从某条用户消息分叉：新建会话，把该消息之前的历史原样复制过去，正文回填给前端。
// 只复制不重跑——新会话拿到的是分叉点之前的上下文，分叉点及之后的东西模型一点看不到。
// 标题保持源会话不变（用户要求）；work_dir/模型/assistant_type 一并继承。
// 新会话 status='completed' 不占模型槽，用户发第一条消息时再走正常的激活/分配流程。
function forkSession(sessionId, messageId, user) {
  const src = getSession(sessionId);
  if (!src) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const point = db.prepare('SELECT id, role, content, type FROM messages WHERE id = ? AND session_id = ?')
    .get(messageId, sessionId);
  if (!point) throw Object.assign(new Error('消息不存在'), { status_code: 404 });
  if (point.role !== 'user') throw Object.assign(new Error('只能从用户消息分叉'), { status_code: 400 });
  if (point.type === 'archived') {
    throw Object.assign(new Error('这条消息在存档段里，分叉过去模型也看不到'), { status_code: 400 });
  }
  const id = genTaskId();
  const ts = now();
  // 标题带「（分叉）」后缀：列表里两个同名会话分不清；源标题还没生成（空）时保持空，后续照常自动生成
  const title = src.title ? src.title + '（分叉）' : '';
  db.prepare(
    "INSERT INTO sessions (id, title, status, model_id, model_slot, last_model_id, held_at, assistant_type, user, work_dir, created_at, updated_at, deep_think) VALUES (?,?,'completed',?,?,?,?,?,?,?,?,?,?)"
  ).run(id, title, src.model_id || '', null, src.last_model_id || src.model_id || '',
    null, src.assistant_type || 'secretary', src.user || user || '', src.work_dir || '', ts, ts,
    src.deep_think ? 1 : 0); // 思考开关随会话走：分叉后新会话保持源会话的思考状态
  profile.freezeSnapshot(db, id); // 画像快照随会话冻结：分叉也要一份，否则新会话首轮没有画像
  // 只搬「有效上下文」：archived 行不复制（新会话不会再压缩它们，搬过去只白占地方、
  // UI 还多一截淡色存档段）；summary 只留最后一个（压缩后的上下文起点，更早的已被它概括）。
  const lastSum = db.prepare(
    "SELECT MAX(id) AS id FROM messages WHERE session_id = ? AND id < ? AND type = 'summary'"
  ).get(sessionId, point.id);
  const lastSumId = (lastSum && lastSum.id) || 0;
  // tool_calls / tool_call_id 原样复制，配对关系不变；tool_call_msg_ids 由 GET /sessions/:id 现算
  const r = db.prepare(
    'INSERT INTO messages (session_id, role, content, reasoning, tool_calls, tool_call_id, name, type, is_error, usage, created_at) ' +
    'SELECT ?, role, content, reasoning, tool_calls, tool_call_id, name, type, is_error, usage, created_at ' +
    'FROM messages WHERE session_id = ? AND id < ? ' +
    "  AND COALESCE(type, '') != 'archived' " +
    "  AND (COALESCE(type, '') != 'summary' OR id = ?) " +
    'ORDER BY id'
  ).run(id, sessionId, point.id, lastSumId);
  log.info('task', sessionId + ' 分叉 → ' + id + '（复制 ' + r.changes + ' 条，分叉点 #' + point.id + '）');
  return { id, copied: r.changes, prefill: point.content || '' };
}

// forcedId：由调用方指定会话 id（API 通道按客户端 uuid 生成，与 genTaskId 的 task- 序列互不干扰）。
// 不做唯一性预检——调用方已按 id 查过会话（存在则复用，走不到这里），撞主键由上层兜底。
function createSession(title, preferModelId, assistantType, user, workDir, forcedId) {
  // 用户锁定模型（auth.users[].model）优先于前端预选；锁定值无效/被禁用时退回原逻辑（用前端预选或全局自动选择）。
  const lock = lockedModelOf(user);
  const lockValid = !!lock && platformModels(platformOf(lock)).includes(lock);
  if (lock && !lockValid) {
    log.warn('model', '用户 ' + (user || '-') + ' 锁定的模型 ' + lock + ' 无效或已禁用，按原逻辑选择');
  }
  const want = String((lockValid ? lock : preferModelId) || '');
  let key = null, modelId = '';
  if (want && platformModels(platformOf(want)).includes(want)) {
    key = chooseKey(platformOf(want), true);
    if (key) modelId = want;
    else log.warn('model', '新建会话指定模型 ' + want + ' 的平台暂无可用 key，退回全局选择');
  }
  if (!key) {
    key = chooseKey('', false);
    if (!key) throw Object.assign(new Error('无可用模型：请检查配置并重启服务'), { status_code: 503 });
    modelId = chooseModel(platformOf(key.id), '') || '';
    if (!modelId) throw Object.assign(new Error('无可用模型：请检查配置并重启服务'), { status_code: 503 });
  }
  const id = forcedId || genTaskId();
  // 手选目录：直接当作会话工作目录（不建 task-* 子目录）；未选 = 沿用 workspace_root/<会话id>。
  // 选中的目录必须已存在（normalizeWorkDir 已校验），绝不在用户目录里替它 mkdir。
  // 两种情况下目录都由工具执行时懒建（见 tools/executor.js 的 executeTool），纯文本对话不留空目录。
  const wd = normalizeWorkDir(workDir);
  db.prepare(
    "INSERT INTO sessions (id, title, status, model_id, model_slot, last_model_id, held_at, assistant_type, user, work_dir, created_at, updated_at) VALUES (?,?,'held',?,?,?,?,?,?,?,?,?)"
  ).run(id, title || '', modelId, key.id, modelId, now(), assistantType || 'secretary', user || '', wd, now(), now());
  db.prepare('UPDATE model_pool SET last_used_at = ? WHERE id = ?').run(now(), key.id);
  profile.freezeSnapshot(db, id); // 冻结画像快照：仅创建/清空时点注入，会话内恒定（见 user-profile.js）
  // 新建会话默认走模型配置的 profile（未配 = 全量默认组合 + profile-default.txt），不再有顾问阶段
  emitStatus(id);
  const session = getSession(id);
  return session;
}

// ---------- 待投递消息（排队 / 干预 / 立即发送） ----------
// 三种模式的差别只在「何时写库」，写库之前一律躺在 pendings 里（见文件头注释的铁律）：
//   queue      → 本轮 finalize 后投递（默认；浏览器关了也照发，因为队列在服务端）
//   interject  → 当前工具批次闭合 / 本条回复落库后立即投递，同一回合内让模型看到
//   now        → 硬中断（杀进程 + abort 流，本回合判 cancelled），收尾后立刻投递
// 只允许升级队首：越过后面的消息先发会让对话顺序不可解释（前端也只有队首有这两个按钮）。
function newPendingId() {
  return 'q_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function publicPending(it) {
  return { id: it.id, content: it.content, mode: it.mode, created_at: it.created_at };
}

function pendingList(sessionId) {
  return pendings.get(sessionId) || [];
}

function headPending(sessionId) {
  const list = pendings.get(sessionId);
  return list && list.length ? list[0] : null;
}

function listPending(sessionId) {
  return pendingList(sessionId).map(publicPending);
}

// 清空队列（用户点「停止」、删会话、清空会话）：逐条广播，前端条幅随之消失。
function clearPendings(sessionId) {
  const list = pendings.get(sessionId);
  if (!list || !list.length) return 0;
  pendings.delete(sessionId);
  for (const it of list) bus.emit(sessionId, 'pending_removed', { id: it.id, reason: 'cancelled' });
  log.info('msg', sessionId + ' 清空待投递消息 ' + list.length + ' 条');
  return list.length;
}

// 入队。没有在跑的回合时，任何模式都等价于立即发送（队列只对运行中的回合有意义）。
// opts.mode：
//   queue（默认）→ 排到队尾，本轮收尾后发（网页端发消息走这条）
//   interject   → 插队到所有 queue 之前，下一个安全边界就投递（IM/渠道消息走这条：
//                 用户是在实时对话，不应该排在网页端被动排队的消息后面）
function enqueueMessage(sessionId, content, opts) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const text = String(content == null ? '' : content).trim();
  if (!text) throw Object.assign(new Error('content 不能为空'), { status_code: 400 });
  const mode = (opts && opts.mode) === 'interject' ? 'interject' : 'queue';
  const run = runs.get(sessionId);
  if (!run || !run.looping) {
    const r = postUserMessage(sessionId, text, { deepThink: !!(opts && opts.deepThink) });
    return { message_id: r.message_id, delivered: r.delivered, pending: [] };
  }
  const item = {
    id: newPendingId(), content: text,
    deepThink: !!(opts && opts.deepThink), mode, created_at: now(),
  };
  const list = pendingList(sessionId).slice();
  if (mode === 'interject') {
    // 累加式干预：队列里若已有一条还没投递的干预，就把新文本追加到它后面，
    // 而不是再新建一条（避免 agent 卡住时干预堆积触发队首升级 409）。
    const last = [...list].reverse().find(x => x.mode === 'interject');
    if (last) {
      last.content = last.content + '\n' + text;
      pendings.set(sessionId, list);
      bus.emit(sessionId, 'pending_added', publicPending(last));
      log.info('msg', sessionId + ' 干预追加合并（队列 ' + list.length + '）：' + text.slice(0, 60).replace(/\s+/g, ' '));
      return { pending_id: last.id, queued: true, pending: list.map(publicPending), merged: true };
    }
    // 没有可合并的干预 → 插到第一条「排队」消息之前；已有的干预保持先来后到。
    const i = list.findIndex(x => x.mode === 'queue');
    if (i < 0) list.push(item); else list.splice(i, 0, item);
  } else {
    list.push(item);
  }
  pendings.set(sessionId, list);
  bus.emit(sessionId, 'pending_added', publicPending(item));
  log.info('msg', sessionId + ' 待投递消息入队（' + mode + '，队列 ' + list.length + '）：' + text.slice(0, 60).replace(/\s+/g, ' '));
  return { pending_id: item.id, queued: true, pending: list.map(publicPending) };
}

// 升级队首：interject（跑完当前这一步就插话） / now（立刻中断本轮）。
// 回合已经结束（没在跑）时直接投递——用户点按钮时恰好收尾，不该把消息卡在队列里。
function promotePending(sessionId, qid, action) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const list = pendingList(sessionId);
  const idx = list.findIndex(x => x.id === qid);
  if (idx < 0) throw Object.assign(new Error('待发送消息不存在'), { status_code: 404 });
  if (idx !== 0) throw Object.assign(new Error('只能升级队首消息：前面的消息还没发出去'), { status_code: 409 });
  const run = runs.get(sessionId);
  if (!run || !run.looping) {
    deliverPendingHead(sessionId);
    return { ok: true, delivered: true, pending: listPending(sessionId) };
  }
  const item = list[0];
  if (action === 'now') {
    item.mode = 'now';
    bus.emit(sessionId, 'pending_added', publicPending(item)); // 前端按 id upsert，按钮态跟着变
    run.interruptReason = '用户选择立即发送：';
    run.cancelled = true;
    killRunProcs(run);
    if (run.abortController) { try { run.abortController.abort(); } catch (_) {} }
    log.info('msg', sessionId + ' 立即发送：中断当前回合，收尾后投递队首');
  } else {
    item.mode = 'interject';
    bus.emit(sessionId, 'pending_added', publicPending(item));
    log.info('msg', sessionId + ' 干预：等待当前工具/回复结束后插话');
  }
  return { ok: true, pending: listPending(sessionId) };
}

// 取消队列里的一条（条幅上的 ×）。任意一条都可删：删队首后剩下的自然顺延，顺序仍是 FIFO。
function cancelPending(sessionId, qid) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const list = pendingList(sessionId);
  const idx = list.findIndex(x => x.id === qid);
  if (idx < 0) throw Object.assign(new Error('待发送消息不存在'), { status_code: 404 });
  const next = list.slice();
  next.splice(idx, 1);
  if (next.length) pendings.set(sessionId, next); else pendings.delete(sessionId);
  bus.emit(sessionId, 'pending_removed', { id: qid, reason: 'cancelled' });
  log.info('msg', sessionId + ' 取消待投递消息 ' + qid);
  return { ok: true, pending: next.map(publicPending) };
}

// 投递队首：写库 + 广播。调用方必须已保证处在安全边界（批次已闭合 / 回合已收尾）。
// 落库走 postUserMessage：正在跑时它是 live 追加（下一轮迭代自动带上），没在跑时直接开新一轮。
function deliverPendingHead(sessionId) {
  const list = pendingList(sessionId);
  if (!list.length) return null;
  const item = list[0];
  const next = list.slice(1);
  if (next.length) pendings.set(sessionId, next); else pendings.delete(sessionId);
  const r = postUserMessage(sessionId, item.content, { deepThink: item.deepThink });
  const row = db.prepare('SELECT created_at FROM messages WHERE id = ?').get(r.message_id);
  bus.emit(sessionId, 'pending_removed', { id: item.id, reason: 'delivered' });
  // 排队期间前端不画这条消息（它还不是历史），落库这一刻才画
  bus.emit(sessionId, 'user_message', {
    id: r.message_id, content: item.content,
    created_at: (row && row.created_at) || item.created_at, pending_id: item.id,
  });
  log.info('msg', sessionId + ' 待投递消息已送达（原模式 ' + item.mode + '，剩余 ' + next.length + ' 条）');
  return r;
}

// 用户消息入口：不再排队——任意非 looping 状态都是「拿模型立即开跑」（delivered 恒 live）；
// 绑定失效（配置改动后原模型被删/禁用）由 ensureBinding 自动改选，用户无感。
// opts.deepThink: true 时启用模型该「深度思考」参数（记在会话 run 上，正在跑的回合下一轮迭代会取到最新值）。
// 新建会话需在 runLoop 之前先预建 run 以携带该值。
function postUserMessage(sessionId, content, opts) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  // 临时提问（旁路回合）：沿用当前上下文问一句，答完把整轮存档，前后历史不受影响。
  // 必须等手上这一轮跑完再问——插进正在跑的循环会落在工具批次中间，破坏调用↔回执配对。
  const side = !!(opts && opts.side);
  const cur = runs.get(sessionId);
  if (side) {
    if ((cur && cur.looping) || session.status === 'active') {
      throw Object.assign(new Error('会话正在执行，等这一轮跑完再临时提问'), { status_code: 409 });
    }
  } else if (cur && cur.side && cur.looping) {
    // 旁路回合进行中：外来消息不能直接入库，否则 id 落在归档区间里会被一起吃掉。
    // 排队链路走 enqueueMessage 的进队列，碰不到这里；能撞上的是直接调 postUserMessage 的调用方。
    throw Object.assign(new Error('会话正在临时提问，稍后再发'), { status_code: 409 });
  }
  const messageId = saveMessage(sessionId, { role: 'user', content });
  // 预建/更新 run 记录，记下本轮的 deepThink（被 runLoop / callModel 读取）
  const run = getRun(sessionId, true);
  run.deepThink = !!(opts && opts.deepThink);
  // 显式赋值（不写成 if(side) run.side = true）：run 对象按会话复用，残留标记会让下一轮被白归档
  run.side = side;
  if (side) {
    run.sideFrom = messageId; // 存档边界：从这条提问行（含）到最后一条
    // 旁路回合得借 active 才进得去 runLoopInner 的状态判断，收尾要原样还回去
    run.sideRestore = {
      status: session.status, held_at: session.held_at,
      completed_at: session.completed_at, cancelled_at: session.cancelled_at,
    };
  } else {
    run.sideFrom = 0;
    run.sideRestore = null;
  }
  // 随消息落库：重进会话按它回填按钮，压缩回合也读它
  db.prepare('UPDATE sessions SET deep_think = ? WHERE id = ?').run(run.deepThink ? 1 : 0, sessionId);
  // 真实用户消息到达：若还有个「尚未开跑」的压缩回合（见 summarizeContext），
  // 让它作废，避免新消息被误当成压缩回合处理；已在跑（looping）的不动，
  // 由其收尾时自行清空 summarizing。
  if (run.summarizing && !run.looping) run.summarizing = null;
  if (session.status === 'active' && run.looping) {
    // 正在跑：下一轮迭代会从 DB 重新加载历史，自动带上这条消息
    return { message_id: messageId, delivered: 'live' };
  }
  // 其余全部状态（held/active 闲置/completed/cancelled/遗留 queued）：确保有效绑定后直接开跑
  ensureBinding(session);
  touch(sessionId, { status: 'active', held_at: null, completed_at: null, cancelled_at: null });
  emitStatus(sessionId);
  runLoop(sessionId);
  return { message_id: messageId, delivered: 'live' };
}

function stop(sessionId) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  // 「停止」= 全停：待投递队列一并作废。否则 finalize 会立刻把队首当成新回合发出去，
  // 与用户按停止的意图相反（「立即发送」不走这里，它只中断当前回合、保留队首）。
  clearPendings(sessionId);
  const run = runs.get(sessionId);
  if (run) {
    run.cancelled = true;
    run.interruptReason = '用户已终止任务：';
    killRunProcs(run);
    if (run.abortController) { try { run.abortController.abort(); } catch (_) {} }
  }
  if (session.status === 'active') {
    // run 在循环退出处会 finalize；若无循环在跑则直接收尾（绑定保持，追问仍可换绑后继续用原模型）
    if (!run || !run.looping) {
      touch(sessionId, { status: 'cancelled', cancelled_at: now(), held_at: null });
      runs.delete(sessionId);
      bus.emit(sessionId, 'done', { status: 'cancelled' });
    }
  } else {
    touch(sessionId, { status: 'cancelled', cancelled_at: now(), held_at: null, completed_at: null });
  }
  emitStatus(sessionId);
  return { ok: true };
}

// 重命名会话：标题必填，最长 100 字。
function renameSession(sessionId, title) {
  const s = getSession(sessionId);
  if (!s) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const t = String(title || '').trim();
  if (!t) throw Object.assign(new Error('名称不能为空'), { status_code: 400 });
  if (t.length > 100) throw Object.assign(new Error('名称不能超过 100 字'), { status_code: 400 });
  // 手动改名即上锁：显式留痕「标题为用户所起」。自动标题（maybeGenerateTitle）本就见非空即跳，
  // 锁不改现有行为，仅为后续可能覆写标题的逻辑留一道防线。
  touch(sessionId, { title: t, title_locked: 1 });
  log.info('task', sessionId + ' 重命名为「' + t + '」');
  return { ok: true, title: t };
}

// 只改 sessions.work_dir，不搬目录：文件夹名用户自己整理，平台只负责让会话指过去。
// 目录必须存在——它就是文件工具的根，指向不存在的路径会让后续读写全报错。
// 运行中拒绝：当前回合的路径已按旧根解析过了。
function setWorkDir(sessionId, dir) {
  const s = getSession(sessionId);
  if (!s) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const run = runs.get(sessionId);
  if (run && run.looping) throw Object.assign(new Error('任务正在执行，请先终止再改'), { status_code: 409 });
  const abs = path.resolve(String(dir || '').trim());
  let st;
  try { st = fs.statSync(abs); } catch (_) { throw Object.assign(new Error('目录不存在：' + abs), { status_code: 400 }); }
  if (!st.isDirectory()) throw Object.assign(new Error('不是目录：' + abs), { status_code: 400 });
  touch(sessionId, { work_dir: abs });
  log.info('task', sessionId + ' 工作目录 → ' + abs);
  return { ok: true, work_dir: abs };
}

function deleteSession(sessionId, deleteDir) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  // 删行前先取目录：行没了 taskDirOf 会退回默认路径，且手选目录根本不归平台管。
  const sessionDir = taskDirOf(sessionId);
  const ownWorkDir = String(session.work_dir || '');
  stop(sessionId);
  // 尽力清理该会话在 executor 侧的预览槽（officecli 预览已迁 executor/preview.js；未配 executor 静默，失败只记日志不阻断删除）
  try { rexec.killPreviewSession(cfg, sessionId); } catch (_) {}
  db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM files WHERE session_id = ?').run(sessionId);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  const frags = memory.dropFragment(db, sessionId); // 日记随会话一并销毁：删掉的会话不该还活在长期记忆里
  if (frags) log.info('task', sessionId + ' 连带删除日记碎片 ' + frags + ' 条');
  autoCompressProposed.delete(sessionId); // 提议闸门随会话销毁
  if (deleteDir && !ownWorkDir) {
    // 只删平台自己建的会话目录（workspace_root/<会话id>）。手选工作目录是用户的资产，
    // 多个会话可以共用同一个目录，删会话绝不能连带删用户的项目。
    try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch (_) {}
  }
  bus.closeAll(sessionId);
  return { ok: true };
}

// 上下文压缩：phase-bar「压缩」按钮触发。不再往会话里插入指令消息：
// 压缩回合沿用默认 system prompt + 正常历史消息，末尾追加一条 user
//（templates/prompt-compress.txt 原文，见 llm.compressMessages），且不传 tools
//（见 runLoopInner 的 compressing 分支），模型直接基于历史输出摘要。
// 识别标记 = run.summarizing（仅在内存 run 上，不入库）：runLoopInner 据此换 prompt/去 tools，
// 并在压缩回合的收尾答复 emit 时带 is_summary: true，前端据此把气泡装进摘要卡片并淡出存档旧历史。
// 收尾落库：摘要行标 type='summary'，它之前的全部消息标 type='archived'
//（UI 保留展示、不再发给模型，后续对话从摘要开始）。
// 注意：压缩回合标记（run.summarizing）只在内存，服务重启即丢；旧版靠库里的指令行存活。
// 限制：与 clearSessionMessages 类似——会话执行中(active)禁止操作，避免和正在跑的回合抢上下文。
// 响应回显 prompt：前端「开始压缩后渲染成一条普通用户消息气泡」；只回一句短提示，
// 不回完整模板（压缩指令的真实内容在压缩回合开跑时实时序列化进 system prompt，
// 与气泡无关，气泡仅供展示、不入库也不发给模型）。
function summarizeContext(sessionId) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const run = runs.get(sessionId);
  if (run && run.looping) {
    throw Object.assign(new Error('任务正在执行，请先「终止」再压缩'), { status_code: 409 });
  }
  const prompt = '正在压缩上下文：AI 将基于完整对话记录生成摘要…';
  // 与 postUserMessage 同样的唤醒语义（不再排队、不落消息行）；run.summarizing 标记本回合为压缩回合，摘要产出后由 runLoopInner 清空。
  // 思考参数跟会话当前状态（由发消息时落库），换开关就换请求体，历史字节不受影响。
  const r = getRun(sessionId, true);
  r.summarizing = true;
  r.deepThink = !!session.deep_think;
  ensureBinding(session);
  touch(sessionId, { status: 'active', held_at: null, completed_at: null, cancelled_at: null });
  emitStatus(sessionId);
  runLoop(sessionId);
  return { prompt, delivered: 'live' };
}

// 自动压缩确认前的宽限期（ms）：超长回合刚结束时，前端还在收尾渲染（最终消息落 DOM、会话列表刷新等），
// 同一帧立刻弹窗询问会叠加卡顿，且抢先发言/手动压缩/终止都会改状态让提议过期；故满足条件后延迟再推送。
const AUTO_COMPRESS_GRACE_MS = 1500;
// 每会话至多弹一次确认框的闸门：无论用户确认还是取消，本会话都不再反复打扰
//（事件确有 SSE 观看者送达才计数；删会话/重启服务后重置。服务内存态，多实例部署不共享）。
const autoCompressProposed = new Set();

// 回合结束后的自动压缩「提议」检查（由 runLoop finally 调用，即 AI↔工具循环完全停止、finalize 收尾之后）。
// 规则：agent.auto_compress_tokens > 0 且本回合 In token 峰值（run.turnMaxPt，各模型轮 prompt_tokens 最大者）
// ≥ 阈值 → 延迟 AUTO_COMPRESS_GRACE_MS 后发 auto_compress 提议事件；服务端不再自动执行，
// 由前端弹 modal 询问，用户点「立即压缩」后才 POST /summarize 开启与手动「摘要」完全相同的压缩回合。
// 每会话至多提议一次（autoCompressProposed 闸门）：取消/忽略后不再反复弹窗，想压可手动点「压缩」。
// 护栏：压缩回合自身不再检查（防递归）；被终止的回合不触发；仅正常收尾进入 held 后触发；
// 延迟期间用户抢先发言/手动压缩/终止、手动断开都会改动 status 或 held_at，回调里校验后放弃推送；
// 无 SSE 观看者时事件静默丢弃且不计数（提议本就是交互式功能，下个超长回合还会再试）。
function maybeAutoCompress(sessionId, run, wasCompressTurn) {
  try {
    if (wasCompressTurn || run.cancelled) return;
    if (autoCompressProposed.has(sessionId)) return; // 本会话已弹过一次，不再提议
    const th = Math.floor(Number((cfg.agent || {}).auto_compress_tokens) || 0);
    const maxPt = run.turnMaxPt || 0;
    if (th <= 0 || maxPt < th) return;
    const s = getSession(sessionId);
    if (!s || s.status !== 'held') return; // 只有正常结束的回合才自动压缩；取消/已释放等状态不动
    const heldAt = s.held_at; // 记下本次进入 held 的时刻，延迟期间任何状态流转都会清掉或刷新它
    const timer = setTimeout(() => {
      try {
        if (run.cancelled) return;
        if (autoCompressProposed.has(sessionId)) return; // 延迟期间其他回合已弹过（双保险）
        const s2 = getSession(sessionId);
        if (!s2 || s2.status !== 'held' || s2.held_at !== heldAt) return; // 宽限期内会话有变动，撤回本次提议
        bus.emit(sessionId, 'auto_compress', { prompt_tokens: maxPt, threshold: th });
        // 确有人在看（事件送达）才消耗本会话唯一一次额度；没人看则下个回合结束仍有机会
        if (bus.clientCount(sessionId) > 0) autoCompressProposed.add(sessionId);
        log.info('msg', sessionId + ' 自动压缩提议已推送（回合 In ' + maxPt + ' ≥ 阈值 ' + th + '），等待用户确认');
      } catch (e) {
        log.warn('msg', sessionId + ' 自动压缩提议推送失败：' + (e && e.message || e));
      }
    }, AUTO_COMPRESS_GRACE_MS);
    if (timer.unref) timer.unref(); // 挂起的宽限定时器不应阻止进程退出
  } catch (e) {
    log.warn('msg', sessionId + ' 自动压缩提议检查失败：' + (e && e.message || e));
  }
}

// ---------- 长期记忆碎片（日记）：会话收口（下班）时为其生成一条事件碎片 ----------
// 与自动标题同模式：fire-and-forget + 内存防重入；绝不阻塞轮换路径（微信先回信，
// 日记后台慢慢落）。一片一行入 memory_fragments，day 由最后真实对话时刻（last_active_at）派生，
// 去重靠 (user, session_id) 主键；渲染/检索全在 memory.js。
// /clear 不记也不留：用户主动清零历史 = 不要这段记忆（已定调），旧碎片随清空一并撕掉（闹钟专柜除外，见 clearSessionMessages）。
// 摘要模型走候选链兜底（用户定调：日记错过即丢，不能死于会话原绑模型这一个单点）：
// 原绑 → 同平台其它 → 配置序其它，最多 3 个；全链失败/无可用模型才记带真实原因的降级占坑。
const journaling = new Set(); // 正在生成碎片的会话（防双发）
// 存档、系统注入与开场日记都不是对话本体——尤其 memory_note：不跳会把上一本日记摘要进新日记，雪球增殖。
const JOURNAL_SKIP_TYPES = new Set(['archived', 'channel_note', 'scheduler_note', 'memory_note']);
const JOURNAL_BUDGET = 24000; // 转录输入字数预算：超长旧会话取首尾、截中段

// 任务目录顶层文件清单已退出摘要输入与降级碎片（评审定稿）：目录里多是临时/中间文件，
// 喂给模型反诱导它把杂物当成果；成果由摘要从对话本身识别，M3 回忆时现查目录即天然存在性判定。

// 转录文本：只留 user/assistant 纯文本行（多模态块拆文本，工具调用/回执/系统注入不进日记），每条截 400 字。
// 不再带「会话标题」元信息：标题无信息量且会把摘要往复述标题的方向带（定稿）。
function journalTranscript(hist) {
  const lines = [];
  for (const row of hist) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    if (JOURNAL_SKIP_TYPES.has(row.type)) continue;
    let content = row.content || '';
    const blocks = decodeBlocks(content);
    if (blocks) content = blocks.map(b => (b && b.type === 'text' ? b.text : '[图片]')).join('\n');
    content = String(content).replace(/\s+/g, ' ').trim().slice(0, 400);
    if (!content) continue;
    lines.push((row.role === 'user' ? '用户' : '我') + ': ' + content);
  }
  let body = lines.join('\n');
  if (body.length > JOURNAL_BUDGET) {
    const half = Math.floor(JOURNAL_BUDGET / 2);
    body = body.slice(0, half) + '\n……(中段省略)……\n' + body.slice(body.length - half);
  }
  return body;
}

function journalMessages(hist) {
  const lang = (cfg.agent && cfg.agent.language) || '';
  const sys = '你是 AI 助理的日记写手：一次工作会话收口（下班）时，把它压缩成第一人称的日记片段'
    + '（这个 AI 记自己帮用户做过什么）。\n规则：\n'
    + '- 只写「发生了什么/交付了什么/有什么悬着没办完」，1~4 行，每行以 "- " 开头，一行一件事；\n'
    + '- 从对话本身识别真正交付的成果并点名（文件名原样）；临时文件与中间产物不算成果，不要提及；\n'
    + '- 不写感想与空泛总结；纯文本，总长不超过 180 字；不要标题、不要解释、不要时间前缀。'
    + (lang ? '\n使用语言：' + lang : '');
  return [
    { role: 'system', content: sys },
    { role: 'user', content: '--- 对话转录 ---\n' + journalTranscript(hist) },
  ];
}

// 清洗模型返回的日记体：剥围栏包裹、限 6 行、每行强制 "- " 头；空返 '' 触发降级。
function cleanJournalText(raw) {
  let t = String(raw || '').replace(/^\s*```[^\n]*\n?/, '').replace(/\n?\s*```\s*$/, '').trim();
  if (!t) return '';
  const lines = t.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 6);
  return lines.map(x => '- ' + x.replace(/^-+\s*/, '')).join('\n');
}

// 摘要候选模型链：原绑仍在配置且未禁用 → 首选（日记口吻贴合本会话风格）；
// 其后再取最多 2 个可用模型（同平台优先——避免整链死在同一家抖动的上游上）。
// 会话 model_id 为空/指向已删禁用模型都很常见（换配置、删平台、重启归位），日记不能因此报废。
const JOURNAL_MODEL_TRIES = 3;
function journalCandidateModels(s) {
  const all = (cfg.models || []).filter(m => m.enable !== false);
  const cands = [];
  const bound = s.model_id ? all.find(m => m.id === s.model_id) : null;
  if (bound) cands.push({ id: bound.id, key_slot: s.model_slot || (bound.platform + '#' + bound.key_index) });
  const plat = bound ? bound.platform : '';
  const others = all.filter(m => !cands.some(c => c.id === m.id))
    .sort((a, b) => (a.platform === plat ? 0 : 1) - (b.platform === plat ? 0 : 1));
  for (const m of others) {
    if (cands.length >= JOURNAL_MODEL_TRIES) break;
    cands.push({ id: m.id, key_slot: m.platform + '#' + m.key_index });
  }
  return cands;
}

// 最后真实对话时刻（毫秒）：注入/归档/摘要/工具回执都不算；没有对话时退回会话 updated_at。
// 这是日记的「事件时刻」，不可用 created_at（收口/迁移时间）替代。
function lastActiveAtOf(sessionId, fallback) {
  const r = db.prepare(
    "SELECT MAX(created_at) AS m FROM messages WHERE session_id = ? AND type IS NULL AND role IN ('user','assistant')"
  ).get(String(sessionId));
  return (r && r.m) || Number(fallback) || now();
}

// 生成并落库一个会话的日记碎片；返回 Promise<boolean>（是否写入）。调用方不需要等它。
function journalFragment(sessionId) {
  return new Promise(resolve => {
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    try {
      if (journaling.has(sessionId)) return done(false);
      const s = getSession(sessionId);
      if (!s || s.journaled_at) return done(false); // 已收口的会话不二次碎片（每会话唯一碎片的入口保证）
      // 事件时刻取最后一条真实对话消息；没有对话再退回 updated_at。day 与它同源，避免日期/时刻互相打架。
      const lastActiveAt = lastActiveAtOf(sessionId, s.updated_at);
      const day = memory.dayString(lastActiveAt);
      // 无论成败都落一条：降级版写明真实原因（调试页可见）；来源会话 id 是表列，正文零元数据。
      const finish = (body, reason) => {
        journaling.delete(sessionId);
        const r = memory.appendFragment(db, cfg, s.user, s.id, day,
          body || '- 本次工作未能生成摘要（' + (reason || '原因未知') + '），详情可按会话 id 回忆', lastActiveAt);
        if (r === 'added' || r === 'dupe') memory.markJournaled(db, sessionId, now()); // dupe 也算收口，不重试
        return r === 'added' || r === 'dupe';
      };
      const cands = journalCandidateModels(s);
      if (!cands.length) return done(finish(null, '配置中无可用模型'));
      journaling.add(sessionId);
      const messages = journalMessages(loadHistory(sessionId));
      // 候选逐个试：空回/报错即换下一个，全链失败才降级（单次失败不再杀日记）。
      const attempt = i => {
        const pick = cands[i];
        return callModel(cfg, pick.id, messages, null, { key_slot: pick.key_slot })
          .then(r => {
            const body = cleanJournalText(r && r.content);
            if (body) return body;
            throw new Error('空回复');
          })
          .catch(e => {
            log.warn('memory', sessionId + ' 日记摘要失败(' + pick.id + '): ' + (e && e.message || e));
            return i + 1 < cands.length ? attempt(i + 1) : null;
          });
      };
      attempt(0)
        .then(body => done(finish(body, body ? null : '候选模型均调用失败')))
        .catch(e => {
          log.warn('memory', sessionId + ' 日记摘要链异常: ' + (e && e.message || e));
          done(finish(null, '摘要过程异常'));
        });
    } catch (e) {
      journaling.delete(sessionId);
      log.warn('memory', sessionId + ' 日记碎片异常: ' + (e && e.message || e));
      done(false);
    }
  });
}

// 定时即下班（定稿）：创建定时任务 = 本工作台会话收口，碎片用任务 brief 纯模板，零 LLM。
// 由 finalize 在回合 done 广播后调用（时序安全：attachBus 监听在 done 回调里已同步捕获绑定并入队投递，
// 删 channel_sessions 不影响本次微信回复；投递只依赖 wechat_bindings 表）。
// 收口三件套：碎片按事件日入表（一片一行，本会话从此退出 4h 空闲流程；任务执行痕迹不落日记，
// 用户拿「任务是什么 + 成果文件」即可回溯全貌）+ 顺手归档 + 解绑退位。
// 回合内任务又被删的边缘：查无任务即放弃，退回 4h 空闲轨道。
function taskClockOut(sessionId) {
  try {
    const s = getSession(sessionId);
    if (!s || s.journaled_at) return; // 空闲收口抢先落地过，不重复
    const t = db.prepare('SELECT cron_expr, prompt, brief FROM scheduled_tasks WHERE session_id = ?').get(sessionId);
    if (!t) return;
    const what = String(t.brief || t.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const lastActiveAt = lastActiveAtOf(sessionId, s.updated_at);
    const r = memory.appendFragment(db, cfg, s.user, s.id, memory.dayString(lastActiveAt),
      '- 用户让我设了个闹钟：' + what + '（频率 ' + t.cron_expr + '）', lastActiveAt);
    if (r === 'added' || r === 'dupe') memory.markJournaled(db, sessionId, now());
    if (s.status === 'held') { try { releaseHold(sessionId); } catch (_) { /* 并发归档 */ } }
    const un = db.prepare('DELETE FROM channel_sessions WHERE session_id = ?').run(sessionId);
    log.info('memory', sessionId + ' 定时即下班：闹钟碎片入日记' + (un.changes ? '，通道解绑退位' : ''));
  } catch (e) {
    log.warn('memory', sessionId + ' 定时收口异常: ' + (e && e.message || e));
  }
}

// 会话级 /tmp 的宿主机实体：<任务目录>/.tmp（executor wrapper 把它 bind 进容器 /tmp，HOME/TMPDIR 也指这里，
// 跨 /exec 保留）。清空对话时一并抹掉：临时产物不该带进新一轮；删了下次执行 executor 懒重建，无副作用。
// 尽力而为：不存在不动；符号链接只断不跟进；失败只记日志不阻断清空。
function wipeSessionTmp(sessionId) {
  try {
    const dir = path.join(taskDirOf(sessionId), '.tmp');
    let st;
    try { st = fs.lstatSync(dir); } catch (_) { return; } // 不存在 = 无可清理
    if (st.isSymbolicLink()) { fs.unlinkSync(dir); return; }
    fs.rmSync(dir, { recursive: st.isDirectory(), force: true });
  } catch (e) {
    log.warn('msg', sessionId + ' 清理会话 .tmp 失败（不影响清空）：' + (e && e.message || e));
  }
}

// 清空会话的对话内容：删除该会话的全部消息记录，但保留会话本身与任务目录文件（绑定也保持，下次发言沿用原模型）；
// 会话级 /tmp（宿主机即 <任务目录>/.tmp，执行容器 bind 成容器内 /tmp）一并清空：清空的语义是“从零开始”，
// 上一轮留下的临时产物不该带进新一轮；执行容器遇到不存在的 .tmp 会懒重建，无副作用。
// 状态收尾为 completed；此后再次发言从零开始，不再携带旧历史。执行中的会话不允许清空，需先「终止」。
// 存档：把全部历史标成 archived（作废，不再发给模型），但一行不删。
// 与清空（clearSessionMessages）的区别：不删行、不清 /tmp、不清待投递队列、
// 不动标题和记忆碎片、不改会话状态——存档只是「上下文归零但留档」。
// archived_cnt 变了 → 增量上下文 id 自变，再显式作废一次指针，下一轮全量重建。
function archiveSessionMessages(sessionId) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const run = runs.get(sessionId);
  if (run && run.looping) {
    throw Object.assign(new Error('任务正在执行，请先「终止」再存档'), { status_code: 409 });
  }
  const cid = contextIdOf(session);
  const r = db.prepare(
    "UPDATE messages SET type = 'archived' WHERE session_id = ? AND (type IS NULL OR type != 'archived')"
  ).run(sessionId);
  invalidateContext(cid);
  log.info('task', sessionId + ' 存档全部历史（' + r.changes + ' 行，不删档）');
  return { ok: true, archived: r.changes };
}

function clearSessionMessages(sessionId) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const run = runs.get(sessionId);
  if (run && run.looping) {
    throw Object.assign(new Error('任务正在执行，请先「终止」再清空'), { status_code: 409 });
  }
  if (run) {
    run.cancelled = true;
    killRunProcs(run);
    if (run.abortController) { try { run.abortController.abort(); } catch (_) {} }
  }
  runs.delete(sessionId);
  clearPendings(sessionId); // 历史清零：队列里的消息也没了着落，一并作废
  const cid = contextIdOf(session); // 删行不影响 archived_cnt，先算后算等价
  db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
  invalidateContext(cid); // 历史清零：增量指针也得跟着作废
  wipeSessionTmp(sessionId);   // 会话级 /tmp 随清空一并抹掉（尽力而为，失败只记日志不阻断）
  autoCompressProposed.delete(sessionId); // 历史清零，恢复自动压缩提议额度
  // 标题随历史一并清零：旧标题描述的是已删除的对话，留着会让新对话文不对题；
  // 新一轮交互结束后 maybeGenerateTitle 见 title 为空会自动重新生成。
  // journaled_at 清零：清空 = 这单作业被撕掉，旧碎片随对话作废，新一轮将来可再收口。
  // 旧碎片要物理删除而非只清标记：(user, session_id) 主键 + INSERT OR IGNORE 下旧碎片会拦住新一轮
  // 收口（dupe 即占坑），日记里永远留的是那段已被抹掉的对话。
  // 例外：闹钟专柜（本会话仍挂定时任务）——/clear 不取消任务，它的 brief 碎片是「我有这个周期活」
  // 的唯一记录，撕不得；同时保持 journaled_at 占坑，免得空转录白烧一次摘要 LLM（结果仍是 dupe）。
  const isTaskHome = !!db.prepare('SELECT 1 FROM scheduled_tasks WHERE session_id = ?').get(sessionId);
  if (!isTaskHome) {
    const frags = memory.dropFragment(db, sessionId);
    if (frags) log.info('task', sessionId + ' 清空连带删除日记碎片 ' + frags + ' 条');
  }
  const reset = { status: 'completed', completed_at: now(), cancelled_at: null, held_at: null,
    title: null, title_locked: 0, journaled_at: null };
  if (isTaskHome) delete reset.journaled_at; // touch 会把 undefined 写成 NULL，这里直接不送这个键
  touch(sessionId, reset);
  profile.freezeSnapshot(db, sessionId); // 新一轮开始：画像快照随新一轮重新冻结
  bus.emit(sessionId, 'done', { status: 'completed' });
  bus.emit(sessionId, 'title', { title: null }); // 供其他打开同一会话的窗口同步清掉旧标题
  emitStatus(sessionId);
  return { ok: true };
}

// 删除单条消息（含工具/任务消息）：消息行直接从库里消失，下次模型请求的历史里就没有它了（buildMessages 只看库）。
// assistant 带 tool_calls 时连带删掉该轮的 tool 回执：只删 assistant 会留下无 tool_call 配对的
// 孤儿 tool 行，上游会拒收整个请求。单删 tool 回执则反向配对：把它在父 assistant 的
// tool_calls 里同步摘除（见 deleteToolMessage），保证「调用↔回执」始终成对。
function deleteMessage(sessionId, messageId) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const row = db.prepare('SELECT * FROM messages WHERE id = ? AND session_id = ?').get(messageId, sessionId);
  if (!row) throw Object.assign(new Error('消息不存在'), { status_code: 404 });
  if (row.role === 'tool') return deleteToolMessage(sessionId, row);
  const cid = contextIdOf(session); // 删之前先算：archived_cnt 不受删行影响，两者等价，但先算更直观
  let removed = 0;
  if (row.tool_calls) {
    let calls = [];
    try { calls = JSON.parse(row.tool_calls) || []; } catch (_) {}
    for (const c of calls) {
      if (!c || !c.id) continue;
      removed += db.prepare("DELETE FROM messages WHERE session_id = ? AND role = 'tool' AND tool_call_id = ?")
        .run(sessionId, c.id).changes;
    }
  }
  db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
  // 删中间一条：后面的行位置全变，但末尾行 id 没变，锚点查不出来——主动作废增量指针，
  // 下一轮改发 X-Context-Reset 全量重建，否则 relay 缓存里还留着被删那行，增量拼出来会错位。
  invalidateContext(cid);
  return { ok: true, id: messageId, removed: removed + 1 };
}

// 覆盖式编辑用户消息：删掉该条及其后的全部历史（含 tool 回执/摘要），再以新内容重开一轮。
// 编辑点是 user 行，前缀必然停在 assistant，不会留下无配对的 tool_call。
// 运行中不支持：runLoop 每轮重载历史，中途截断会让当前回合的 tool 回执缺失。
function editUserMessage(sessionId, messageId, content, opts) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const row = db.prepare('SELECT id, role FROM messages WHERE id = ? AND session_id = ?').get(messageId, sessionId);
  if (!row) throw Object.assign(new Error('消息不存在'), { status_code: 404 });
  if (row.role !== 'user') throw Object.assign(new Error('只能编辑用户消息'), { status_code: 400 });
  const run = runs.get(sessionId);
  if (run && run.looping) throw Object.assign(new Error('任务正在执行，请先终止再编辑'), { status_code: 409 });
  // 先确保能开跑：无可用模型时抛 503，避免删完历史却发不出去
  ensureBinding(session);
  const removed = db.prepare('DELETE FROM messages WHERE session_id = ? AND id >= ?').run(sessionId, messageId).changes;
  // 尾部截断：锚点本就能查出，但这里紧接着就重新发消息，一并作废指针更直接
  invalidateContext(contextIdOf(session));
  const r = postUserMessage(sessionId, content, opts);
  log.info('msg', sessionId + ' 编辑消息 ' + messageId + '，丢弃其后 ' + Math.max(0, removed - 1) + ' 条历史');
  return Object.assign({ removed: removed }, r);
}

// 原地改写某条消息的正文（调试上下文用）：不删后续历史、不重跑，只覆盖 content。
// 运行中拒绝——runLoop 每轮重载历史，中途改会和当前回合拼出来的请求对不上。
// 改的是历史里的一行：末尾行 id 没变，锚点查不出差异，主动作废增量指针，
// 下一轮改发 X-Context-Reset 全量重建，否则 relay 缓存里还是改之前的文本。
function patchMessageContent(sessionId, messageId, content) {
  const session = getSession(sessionId);
  if (!session) throw Object.assign(new Error('会话不存在'), { status_code: 404 });
  const row = db.prepare('SELECT id FROM messages WHERE id = ? AND session_id = ?').get(messageId, sessionId);
  if (!row) throw Object.assign(new Error('消息不存在'), { status_code: 404 });
  const run = runs.get(sessionId);
  if (run && run.looping) throw Object.assign(new Error('任务正在执行，请先终止再修改'), { status_code: 409 });
  db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, messageId);
  invalidateContext(contextIdOf(session));
  return { ok: true, id: messageId };
}

// 删工具回执（任务执行卡片）：同步把对应 tool_call 从父 assistant 的 tool_calls 里摘掉，
// 避免留下「有调用无结果」被严格上游拒收。父回合若是纯工具调用轮（无文本）且已无
// 其余调用，则整行一起删（空气泡没有意义）；有文本则保留为普通文本回复。
// tool_call_id 全局唯一，LIKE 只是初筛，命中后按 JSON 精确确认。
function deleteToolMessage(sessionId, row) {
  db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
  let removed = 1;
  const parents = db.prepare(
    "SELECT id, content, tool_calls FROM messages WHERE session_id = ? AND role = 'assistant' AND tool_calls LIKE ? ORDER BY id DESC"
  ).all(sessionId, '%' + row.tool_call_id + '%');
  for (const p of parents) {
    let calls = [];
    try { calls = JSON.parse(p.tool_calls) || []; } catch (_) { continue; }
    const left = calls.filter(c => c && c.id !== row.tool_call_id);
    if (left.length === calls.length) continue; // LIKE 误中，不是这条
    if (!left.length && !(p.content || '').trim()) {
      db.prepare('DELETE FROM messages WHERE id = ?').run(p.id);
      removed++;
    } else if (!left.length) {
      db.prepare('UPDATE messages SET tool_calls = NULL WHERE id = ?').run(p.id);
    } else {
      db.prepare('UPDATE messages SET tool_calls = ? WHERE id = ?').run(JSON.stringify(left), p.id);
    }
    break; // id 唯一，命中即止
  }
  // 同上：回执被删、父调用也改过 tool_calls，历史已被控——作废增量指针
  const s = getSession(sessionId);
  if (s) invalidateContext(contextIdOf(s));
  return { ok: true, id: row.id, removed };
}

function setModelPool(cfg_, db_, bus_) { cfg = cfg_; db = db_; bus = bus_; }

module.exports = {
  setModelPool: setModelPool,
  init: syncModelPool,
  getDb: () => db,
  getBus: () => bus,
  getConfig: () => cfg,
  activeRuns,
  createSession,
  forkSession,
  postUserMessage,
  enqueueMessage,
  promotePending,
  cancelPending,
  listPending,
  stop,
  releaseHold,
  renameSession,
  setWorkDir,
  deleteSession,
  archiveSessionMessages,
  clearSessionMessages,
  summarizeContext,
  deleteMessage,
  editUserMessage,
  patchMessageContent,
  getSession,
  getRun,
  hasPendingUser, // API 通道判「本轮还没答完」用（与 runLoopInner 立题同口径）
  taskDirOf,
  loadHistory,
  checkToolArgs, // 参数预检/信封解包两个纯函数：导出供探针与回归验证（运行链路由 runLoopInner 内部调用）
  unwrapToolArgs,
  closeToolBatch, // 批次闭合兜底：导出供回归验证（正常链路由 runLoopInner / finalize 调用）
  saveMessage,
  recordModelUsage,
  modelUsageStats,
  bindToSession,
  journalFragment,
  TOOL_DEFINITIONS,
  effectiveTools,
};
