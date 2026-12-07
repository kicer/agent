// 上游调用：OpenAI 兼容 /chat/completions 流式接口（由 cli-proxy-api 代理）。
// 累积 content 与 tool_calls 分片；支持 abort。
const fs = require('fs');
const path = require('path');

// 增量上下文：context_id -> { len }（本进程认为 relay 已存到第几条）。
// 只存指针不存正文；进程重启即清空 → 下一轮发全量，relay 整段替换，行为正确。
// 不存 hash：id 里已经带 archived_cnt（压缩代数），压缩后 id 自变、缓存自然对不上。
const ctxState = new Map();

const SYSTEM_PROMPT_TEMPLATE = fs.readFileSync(path.join(__dirname, 'templates', 'profile-default.txt'), 'utf8');

// 上下文压缩提示词（templates/prompt-compress.txt）：点「压缩」时不插入指令消息。
// 压缩回合（见 compressMessages）沿用默认 system prompt + 正常历史消息，
// 末尾追加一条 user（本模板原文，参考 titleMessages 的拼法），且该回合不传 tools。
// 需要调整压缩策略时直接改这个模板文件。
const COMPRESS_PROMPT_TEMPLATE = fs.readFileSync(path.join(__dirname, 'templates', 'prompt-compress.txt'), 'utf8');

// 自动生成会话标题提示词（templates/prompt-title.txt）：会话建立后第 1 次交互完成时触发。
// 与压缩回合不同，这里**不带 system prompt**：直接复用历史里的 user/assistant 文本消息，
// 末尾追加一条 user（本模板，{{language}} 占位符替换为配置语言），见 titleMessages。
const TITLE_PROMPT_TEMPLATE = fs.readFileSync(path.join(__dirname, 'templates', 'prompt-title.txt'), 'utf8');

// 拼标题回合的 messages：历史原样（只留 user/assistant 纯文本行）+ 末尾一条标题指令 user。
// 与 buildMessages 同取舍：archived 行不进；__blocks__ 哨兵 JSON 还原为文字，图片以 [图片] 占位；
// 含 tool_calls 的 assistant 行无文本内容则跳过，tool 回执行整体跳过（只要对话主干）。
// 注入行不进（白名单制，新合成 type 默认排除）：[CTX] channel/memory 是固定模板文本，
// 喂给标题模型等于拿广告词做摘要；scheduler_note/errAck/旧 summarize_request 同类系统噪音。
// 白名单里 summary 与 task_brief 例外保留：它们本身就是会话主题的最佳凝缩（阶段切换后
// 旧历史全 archived，只剩 task_brief 可读）；profile 快照不在 messages 表，天然不进。
const TITLE_ROW_TYPES = new Set([null, undefined, 'summary', 'task_brief']);
function titleMessages(history, language) {
  const messages = [];
  for (const row of history || []) {
    if (!TITLE_ROW_TYPES.has(row.type)) continue;
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    let content = row.content || '';
    const blocks = decodeBlocks(content);
    if (blocks) content = blocks.map(b => (b && b.type === 'text' ? b.text : '[图片]')).join('\n');
    if (!content.trim()) continue;
    messages.push({ role: row.role, content });
  }
  const lang = String(language || '').trim() || 'the same language as the conversation';
  messages.push({ role: 'user', content: TITLE_PROMPT_TEMPLATE.replaceAll('{{language}}', () => lang) });
  return messages;
}

// system prompt 进程内恒定（利于上游前缀缓存）。多套并存：默认模板 + 每套 model_profiles
// 的自定义 prompt（文本随配置加载时读入，见 config.js normalizeModelProfiles，经
// setProfilePrompts 注册）。请求时按 profile 名选取——纯内存指针选择，零 IO。
function buildSystemPrompt() {
  return SYSTEM_PROMPT_TEMPLATE;
}

let PROFILE_PROMPTS = {}; // profile 名 -> 自定义 prompt 全文（不含技能段/语言后缀）
function setProfilePrompts(map) {
  PROFILE_PROMPTS = map || {};
  _promptTextCache = new Map(); // 注册表变化后拼接结果需重建
}

// 部署级回复语言指令：拼在 system prompt 末尾（尾部对弱模型约束力最强）。
// 同一进程内恒定，不破坏前缀缓存；改配置需重启生效。
// system prompt 每次请求都随 messages 发出，拼接结果按 (profile, 语言) 缓存，不重复分配大字符串。
let _promptTextCache = new Map(); // 'profile\u0000lang' -> text

// 部署形态决定的环境段：模板里的 {APP_ENV_SECTION} 由两份小模板填充（mode 由 server.js 启动时选定）。
// 为什么不能写成一段「两边都成立」的话：服务器形态是容器（每会话隔离、会话级 /tmp、只读 skills），
// 本地形态是用户自己那台机器（无沙箱、真实共享 /tmp）——两边的环境事实互相矛盾，混着写会误导模型。
// 只选一次、进程内恒定，和技能段同属「前缀缓存不得抖动」的部分。
const APP_ENV_TOKEN = '{APP_ENV_SECTION}';
const ENV_TEXTS = {
  server: fs.readFileSync(path.join(__dirname, 'templates', 'env-server.txt'), 'utf8').trim(),
  local: fs.readFileSync(path.join(__dirname, 'templates', 'env-local.txt'), 'utf8').trim(),
};
let ENV_TEXT = ENV_TEXTS.server;
function setEnvMode(mode) {
  ENV_TEXT = ENV_TEXTS[mode] || ENV_TEXTS.server;
  _promptTextCache = new Map(); // 环境段换了，拼接结果必须重建
}

// 自定义 profile prompt 里写了占位符也照样生效（没写就是没有环境段，同技能段规则）。
function withEnvSection(text) {
  return text.indexOf(APP_ENV_TOKEN) >= 0 ? text.split(APP_ENV_TOKEN).join(ENV_TEXT) : text;
}

// “可用技能”段落（skills.formatSkillListForPrompt）：启动时快照（server.js）与技能变更后
//（routes/skills.js）经 setSkillListText 更新。插入位置由模板内的 {APP_SKILLS_SECTION} 占位符决定
//（拼在技能规则旁边，模型一眼看到清单，不再盲猜尾部多出来的孤儿段落）：
// - 模板含占位符 → 就地替换（默认模板与自定义 prompt 同机制）；
// - 默认模板没占位符 → 兑底尾拼（兼容手改模板时删掉了占位行）；自定义 prompt 没占位符 → 无技能段（完全接管）。
// 仅技能增删/描述变化时更新，否则进程内恒定，不破坏前缀缓存。
const APP_SKILLS_TOKEN = '{APP_SKILLS_SECTION}';
let SKILL_LIST_TEXT = '';
function setSkillListText(text) {
  SKILL_LIST_TEXT = text || '';
  _promptTextCache = new Map(); // 列表变化后拼接结果需重建
}

function withSkillList(text, appendFallback) {
  if (text.includes(APP_SKILLS_TOKEN)) {
    // split/join：替掉所有出现位；清单为空时顺手压掉替换留下的空行
    return text.split(APP_SKILLS_TOKEN).join(SKILL_LIST_TEXT).replace(/\n{3,}/g, '\n\n').trim();
  }
  if (appendFallback && SKILL_LIST_TEXT) text += '\n\n' + SKILL_LIST_TEXT;
  return text;
}

// override：调用方现传的 system prompt（API 通道每会话不同，缓存键无法收敛）→ 不进全局缓存、直算。
// override === ''（API 会话没配 prompt）= 真裸模型：不拼默认模板、环境段、技能段、语言段，
// 返回空串由 buildMessages 直接省掉 system 消息（默认模板是给任务台用的，带 ## Tools/技能清单，
// 应用侧纯问答不需要也不该看到）。其余情况拼装路径与 profile 完全同源。
function systemPromptText(language, profile, override) {
  if (override === '') return '';
  const t = String(language || '').trim();
  const hasOverride = override !== undefined && override !== null;
  const key = hasOverride ? '' : (profile || 'default') + '\u0000' + t;
  if (key) {
    const hit = _promptTextCache.get(key);
    if (hit) return hit;
  }
  // 环境段先替（模板里的占位符），再拼技能段：自定义 prompt 没放占位符就真没有环境段/技能段
  const custom = hasOverride ? override : (profile && PROFILE_PROMPTS[profile]);
  let text = withSkillList(withEnvSection(custom || SYSTEM_PROMPT_TEMPLATE), !custom);
  if (t) text += '\n\n## Reply Language\n' +
    '- ALWAYS respond to the user in ' + t + '. Tool descriptions, tool outputs and errors are usually in English — ' +
    'never let them switch your reply language. Tool names, parameters, code, file paths and shell commands stay as-is; ' +
    'every sentence addressed to the user MUST be in ' + t + '.';
  if (key) _promptTextCache.set(key, text);
  return text;
}

// 多模态内容块存取：messages.content 列为 TEXT，含图片的 tool 消息
// 以 {"__blocks__":[content...]} 哨兵 JSON 落库（见需求 §5），
// 发请求时还原为 OpenAI 内容块数组（text + image_url）。tool/user 消息共用。
function encodeBlocks(blocks) { return JSON.stringify({ __blocks__: blocks }); }
function decodeBlocks(content) {
  if (typeof content !== 'string' || !content.startsWith('{"__blocks__":')) return null;
  try {
    const parsed = JSON.parse(content);
    return Array.isArray(parsed.__blocks__) ? parsed.__blocks__ : null;
  } catch (_) { return null; }
}

// 含图行的解析缓存：哨兵 JSON 带 base64 大字段，工具循环里每个请求都整段 JSON.parse，
// 已消费的图片解析完还只留文字块，纯重复劳动。按行 id 把解析结果挂在 session 上：
// 单进程内存模型，行内容入库后不再变更，同一行只解析一次。
// 缓存的是原始块数组而非「消费后投影」——消费与否仍按 lastAck 实时判定，
// 删除后续 assistant 让图片回到「未消费」（需重新携带 base64）时也自然正确。
function cachedDecodeBlocks(session, row) {
  if (typeof row.content !== 'string' || !row.content.startsWith('{"__blocks__":')) return null;
  let cache = session.blocksCache;
  if (!cache) cache = session.blocksCache = new Map();
  if (cache.has(row.id)) return cache.get(row.id);
  const blocks = decodeBlocks(row.content);
  if (blocks) cache.set(row.id, blocks);
  return blocks;
}

// read_file 图片回执是单个 JSON 对象（字段契约见 tools/executor.js 的 imageReceipt）。
// 发送侧要改写回执时只动字段，绝不追加句子：拼在 JSON 后面会让整条回执不可解析，
// 模型又退回「从自然语言里猜像素到底到没到」。非 JSON / 非图片回执（旧库散文、文本读取正文）
// 返回 null，调用方自行回退。
function patchImageReceipt(text, patch) {
  if (typeof text !== 'string' || text.charAt(0) !== '{') return null;
  let o;
  try { o = JSON.parse(text); } catch (_) { return null; }
  if (!o || o.kind !== 'image') return null;
  return JSON.stringify(Object.assign(o, patch));
}
// 图片编号标签：从回执字段生成「read_file <path> 1080×1920」，只用于把图与回执对上号。
// 旧库散文回执退回首行（历史行照旧可读）。
function imageLabel(text) {
  if (typeof text === 'string' && text.charAt(0) === '{') {
    try {
      const o = JSON.parse(text);
      if (o && o.kind === 'image') return 'read_file ' + (o.path || '') + (o.width && o.height ? ' ' + o.width + '×' + o.height : '');
    } catch (_) { /* 落到下面按散文取首行 */ }
  }
  return (text || 'read_file 图片回传').split('\n')[0];
}

// 将 DB 消息行转为 OpenAI messages 数组（不含 system，由调用方拼接）。
// 图片两种形态：旧库/用户粘贴附件的 image_url 块（data: URL）原样透传；
// 新版 read_file 读图存的是 image_ref 块（{rel}，指向任务目录 .imgcache/ 产物）。
// tool 回执里的未消费图不放在回执内发送——tool 角色带 image_url 非标准形态，
// 大量 OpenAI 兼容上游会整批忽略或只认批次最后一张，模型看不到图却见回执写着
// 「已回传」，会反复 read_file 补看（死循环烧 token，见多模态回退复盘）；
// 故回执里只留文字（read_file 读图时是一个结构化 JSON 对象，字段见
// tools/executor.js 的 imageReceipt；发送侧只改字段、不追加句子），图块现签成
// image_url（mintUrl 公网链回调）后统一并入
// 该批之后的一条 user 消息（user 角色各家通吃）：逐图说明文字全部置顶、图块按回执顺序紧随
//（对齐官方示例排布；探针实测 DS 对交替排布也兼容，取低风险形态），
// 并只对本批新增的图附「一句话说明」的自检指令——兼作送达自检，破弱模型的“没收到”
// 惯性叙事；早前批次不再重复要求描述（旧版对全部未消费图每轮重发祈使句，驱动了重复循环）；
// 签不到（base_url 未配等）降级为文字占位，绝不把 image_ref 这种非标准块发上游。
// 省 token：图块保留到「最后一次写过文本的 assistant」之前——模型把图片描述写在 content
// 里、同时继续发 tool_calls，就是它确实看到像素的证据。旧判据只认「无 tool_calls 的收尾
// 回复」，于正常的多步任务（工具轮不停）里图永远算未消费，每轮都把「逐张简述…然后继续
// 完成用户的任务」重发一遍，模型照做又产生 tool_calls——自我维持的重复循环（2026-10 实机：
// 同一批图被反复描述直到人工终止）。没写任何文本的中间轮仍算「没看过」，图继续随请求
// 携带（14:33 实测：图已进上下文而模型仍自述没看到，行为鲁棒优先于极致省钱）。
// DB 始终存全量：UI 历史照常渲染图片，模型如需重看可再次 read_file（新回执在尾部）。
// 重放时只省略像素块、**不改写回执字段**：回执是历史事实，改写成「未投递」会让模型
// 把当时成功的读图误判为失败，进而反复重读同一条（2026-10 实机循环的直接成因）。
// 压缩摘要相关行（见 engine.runLoopInner / summarizeContext）：
// - type='summary'（assistant，收尾答复）：不跳过。它是压缩后后续轮次的上下文起点，
//   正常以 assistant 历史行发给模型；压缩收尾时打此标。
// - type='archived'（压缩时摘要之前的全部旧行，含旧摘要/指令/工具轮）：不发模型。
//   即压缩的核心语义：UI 照常保留展示，但后续对话从摘要开始，旧历史不再烧 token。
// - type='summarize_request'（旧版压缩指令，已废弃）：新版压缩不再产生这种消息行
//   （压缩回合见 compressMessages），此处分支仅为兼容旧库里残留的指令行。
// errAck 行（AI tool call 参数错误，见 engine.checkToolArgs）：整条不发给模型，
// 关联 tool 回执按 id 一并跳过（否则会留下无 tool_call 配对的孤儿 tool 消息，上游拒收）；
// 改以一条 user 错误提示替代，让模型看到原因后重新生成工具调用 ——
// 坏样本留在上下文里只会被模型继续模仿，反复报同一个错。
// profile：本轮生效的 prompt+tools 组合名（model_profiles，见 engine.resolveProfileName），
// 空 = 默认全量组合。
// withProfile=false 时跳过画像快照注入（压缩回合专用，见 compressMessages）。
function buildMessages(session, language, mintUrl, profile, withProfile, trimOn, promptOverride) {
  // prompt 显式为空（API 会话没配 prompt）→ 整条 system 消息都不发，直接裸对话。
  const sys = systemPromptText(language, profile, promptOverride);
  const messages = sys ? [{ role: 'system', content: sys }] : [];
  // 用户画像快照（sessions.profile_snapshot，建会话/清空时冻结，见 user-profile.js）：
  // 作为 system 后首条 user 注入，会话内字节恒定不破坏前缀缓存；
  // 刻意不落 messages 表：阶段切换归档、压缩摘要都只动 messages 表，碰不到它。
  if (withProfile !== false && session.profile_snapshot) messages.push({ role: 'user', content: session.profile_snapshot });
  const history = session.history;
  // 行被删除后清理残留的图片解析缓存条目（只增不清会缓慢泄漏；条数不会超过现存行数）
  if (session.blocksCache && session.blocksCache.size > history.length) {
    const ids = new Set(history.map(r => r.id));
    for (const k of Array.from(session.blocksCache.keys())) if (!ids.has(k)) session.blocksCache.delete(k);
  }
  // 裁剪预扫：① 每行距尾的 assistant 轮数（rounds）与真人回合数（turns），一趟从尾往头扫；
  // ② tool_call id → function（result 侧规则需要反查工具名）。
  // turns 只数「真实用户消息」（role=user 且 type 为空）：channel_note / memory_note 这类注入行
  // 不是回合边界（与 engine 立题同口径），数进去会让回合数虚高、提前裁掉本回合的内容。
  // trimOn=false（压缩回合）或没配规则时整个跳过。
  const trimActive = trimOn !== false && (TRIM.argsByTool.size > 0 || TRIM.resultByTool.size > 0);
  const roundsAfter = new Map();
  const turnsAfter = new Map();
  const callById = new Map();
  if (trimActive) {
    let n = 0;
    let t = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      const r = history[i];
      roundsAfter.set(r.id, n);
      turnsAfter.set(r.id, t);
      if (r.role === 'user' && r.type == null) t++;
      if (r.role === 'assistant' && r.type !== 'archived' && r.type !== 'errAck') n++;
    }
    if (TRIM.resultByTool.size > 0) {
      for (const r of history) {
        if (r.role !== 'assistant' || !r.tool_calls) continue;
        try { for (const c of JSON.parse(r.tool_calls) || []) if (c && c.id && c.function) callById.set(c.id, c.function); } catch (_) {}
      }
    }
  }
  // tool 回执按 tool_call_id 索引：给 errAck 行拼错误提示时取执行时挡下的原因
  const toolRowById = new Map();
  // 只收「会下发」的回执：archived 行不进模型，不能拿它当配对凭据
  //（否则 assistant 的调用被保留、回执却被跳过，上游照样拒收）。
  for (const row of history) {
    if (row.role !== 'tool' || !row.tool_call_id || row.type === 'archived') continue;
    toolRowById.set(row.tool_call_id, row);
  }
  // 已下发的 tool_call id 集合：tool 行按它反查自己有没有「主」。
  // 与下面的调用侧过滤合成「读侧配对兜底」：库里的孤儿行（旧版本中途终止留下的有调用无回执、
  // 或历史被外部改动）一律不进请求——严格上游对配对是硬约束，缺一条整请求被拒。
  // 只影响发给模型的那一份，DB 与 UI 完全不动。
  const emittedCallIds = new Set();
  // 预扫：每条带 tool_calls 的 assistant「紧跟着它的那批回执」里真实存在的 call id。
  // 只往下扫连续的 tool 行，遇到 user/assistant 就停——上游要求 tool 回执紧跟在
  // 带 tool_calls 的 assistant 后面，中间夹任何消息（旧版 live 追投就可能把 user 插进来）
  // 都会让整批非法。所以不能拿「全库里有这条回执」当配对凭据。
  const pairedByAssistant = new Map(); // assistant 行 id -> Set(call_id)
  for (let i = 0; i < history.length; i++) {
    const r = history[i];
    if (r.role !== 'assistant' || !r.tool_calls) continue;
    const ids = new Set();
    for (let j = i + 1; j < history.length && history[j].role === 'tool'; j++) {
      // archived 回执不进模型，不能当作「已答复」凭据（否则调用被保留、回执被跳过）
      if (history[j].type === 'archived') continue;
      if (history[j].tool_call_id) ids.add(history[j].tool_call_id);
    }
    pairedByAssistant.set(r.id, ids);
  }
  // 「已消费」分界 = 最后一条**写过文本**的 assistant 行（不要求无 tool_calls）：
  // 描述写在 content 里 + 继续调工具，就是模型真看到图的证据（见文件头注释的循环复盘）。
  // errAck / archived 不发模型，不算回复：它们之前的图不算被消费。
  let lastAck = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    const r = history[i];
    if (r.role !== 'assistant' || r.type === 'errAck' || r.type === 'archived') continue;
    if (String(r.content || '').trim()) { lastAck = i; break; }
  }
  // 「本批新增」起点 = 最后一条 assistant 行之后的 tool 回执（engine 每轮把新回执行追加在末尾）。
  // 只有这些图带「请描述」的祈使句；更早批次仍未消费的图只静默携带，否则模型每轮都被
  // 要求重述一遍旧图，进而把旧任务再推一遍。
  let lastAssistantRow = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'assistant') { lastAssistantRow = i; break; }
  }
  const newFrom = lastAssistantRow + 1;
  const dropToolCallIds = new Set();
  // 旧版 summarize_request 「已答复」判定的前置信息：最后一次「回合收尾回复」（无 tool_calls 的 assistant）的位置。
  // 指令行在其之后 = 还在等 AI 响应这条指令（旧版压缩回合未收尾），应发给模型；在其之前 = 旧指令，跳过防污染。
  // 新版压缩不再产生这种行（改为替换 system prompt），此处仅处理旧库升级后的残留数据。
  let lastClosingAssistant = -1;
  history.forEach((row, i) => {
    if (row.role === 'assistant' && !row.tool_calls) lastClosingAssistant = i;
  });
  // 未消费图片的暂存区：tool 回执降级为纯文本，图块收集到这里，
  // 循环结束后合并成一条 user 消息发送（顺序约束：天然落在该批全部回执之后、
  // 且是模型下一次的直接输入，assistant→tool 回执的紧邻约束不被打断）。
  const pendingImages = [];   // 待投递的图块（按回执顺序；签不到时不占位）
  const pendingLabels = [];   // 每图一行「对应回执」说明，合并进首条文字块（text 置顶、图在后）
  let imgSeq = 0;
  let newCount = 0;           // 其中本批新增的图数：为 0 时不带「请描述」的祈使句
  history.forEach((row, i) => {
      // archived：UI 可见，但不进入模型上下文（节省 token）
      if (row.type === 'archived') return;
      // error_note：失败文案，只给 UI 留痕，不进模型（否则被当成模型的真实回复带下去）
      if (row.type === 'error_note') return;
      // summarize_request（旧版遗留行）：仅在未收尾的旧压缩回合内发给模型，其余一律跳过
      if (row.type === 'summarize_request') {
        if (i > lastClosingAssistant && (row.content || '').trim()) {
          messages.push({ role: 'user', content: row.content, __rowId: row.id });
        }
        return;
      }
      if (row.role === 'assistant') {
      if (row.type === 'errAck') {
        let calls = [];
        try { calls = JSON.parse(row.tool_calls || '[]') || []; } catch (_) {}
        const errs = [];
        const echo = [];
        for (const c of calls) {
          if (!c || !c.id) continue;
          dropToolCallIds.add(c.id);
          const tr = toolRowById.get(c.id);
          const txt = tr && typeof tr.content === 'string' ? tr.content : '';
          if (txt.startsWith('Error:')) errs.push(txt);
          // 回显你上轮实际提交的参数形：errAck 整轮移除后模型看不到自己的作答，光挨骂无法改——
          // 给它「答卷」对照着修形状（标注为错误样本，不被当作合法调用模仿）。
          echo.push(c.function && c.function.name ? c.function.name + '(' + String(c.function.arguments || '').slice(0, 200) + ')' : '');
        }
        messages.push({
          role: 'user',
          content: '[系统] 你上一轮的 tool call 参数有误，未正确执行并已从对话历史中移除。\n' +
            (echo.length ? '你上轮实际提交的参数（仅供纠错对照，不要原样重复）：\n' + echo.join('\n') + '\n' : '') +
            '错误详情：\n' +
            (errs.join('\n') || 'Error: ToolCall Invalid Params') +
            '\n请严格按工具参数定义修正后重新调用。',
        });
        return;
      }
      const m = { role: 'assistant', content: row.content || '', __rowId: row.id };
      // 思维链回传原料：存库 reasoning 随原样带给 callModel（中性内部键，按模型
      // reasoning_ack_field 改名注入后此键必被剥除，不会泄往上游）。
      if (row.reasoning) m.__reasoning = row.reasoning;
      if (row.tool_calls) {
        let calls = [];
        try { calls = JSON.parse(row.tool_calls) || []; } catch (_) { calls = []; }
        // 配对兜底（读侧）：只下发本批确有回执的调用。旧版本中途终止、外部工具异常、
        // user 行插进批次中间，都会留下无法配对的调用，严格上游会拒收整个请求。
        const pairedIds = pairedByAssistant.get(row.id) || new Set();
        const paired = calls.filter(c => c && c.id && pairedIds.has(c.id));
        if (!paired.length) {
          // 整轮调用都没回执：纯工具轮整行不发；带正文的保留为普通文本回复
          if (!String(m.content || '').trim()) return;
        } else {
          m.tool_calls = paired;
          for (const c of paired) emittedCallIds.add(c.id);
          if (trimActive && TRIM.argsByTool.size > 0) trimToolCallArgs(m.tool_calls, roundsAfter.get(row.id) || 0, turnsAfter.get(row.id) || 0);
        }
      }
      if (!m.content) delete m.content;
      messages.push(m);
      return;
    }
    // errAck 轮的 tool 回执：随该轮一起丢弃，避免无主 tool 消息
    if (row.role === 'tool' && dropToolCallIds.has(row.tool_call_id)) return;
    // 孤儿 tool 回执（调用行被过滤/存档/errAck 丢弃）：单独下发必被上游拒收，直接跳过
    if (row.role === 'tool' && !emittedCallIds.has(row.tool_call_id)) return;
    // tool/user 行：含图哨兵 JSON 还原为内容块（解析结果按行 id 缓存）；已消费的图只留文字描述 + 标记
    const blocks = cachedDecodeBlocks(session, row);
    let content = row.content || '';
    if (blocks) {
      if (i < lastAck) {
        // 已消费的图重放时**只省略像素，不改写回执**：回执记的是「那次读取发生了什么」
        //（当时确实投递了）；「这次重放不重复发」只是传输细节，不该写进历史事实。
        // 若改写成 image_attached:false / reason:omitted_already_sent / retryable:false，
        // 模型会把历史读图当成失败、认为「这次没拿到画面」，于是反复重读同一条（实测循环）。
        // 确实需要重看时它自己再 read_file 即可，那条新回执会是完整的成功回执。
        content = blocks.filter(b => b && b.type === 'text').map(b => b.text).join('\n');
      } else if (row.role === 'tool') {
        // 未消费的图：回执只留文字，图块挪进批次后的 user 合并消息（见 pendingImages/Labels）
        const texts = blocks.filter(b => b && b.type === 'text').map(b => b.text);
        content = texts.join('\n');
        const label = imageLabel(texts[0]);
        const isNew = i >= newFrom;
        let mintFailed = false;
        for (const b of blocks) {
          if (!b || (b.type !== 'image_ref' && b.type !== 'image_url')) continue;
          let block = b;
          if (b.type === 'image_ref') {
            const url = mintUrl ? mintUrl(b.rel) : null;
            if (!url) { mintFailed = true; continue; } // 签不到就不占编号：没图可描述
            block = { type: 'image_url', image_url: { url } };
          }
          const seq = ++imgSeq;
          if (isNew) newCount++;
          pendingImages.push(block);
          pendingLabels.push('[图片 ' + seq + ']' + (isNew ? '（本批新增）' : '') + ' ' + label
            + (isNew ? '' : '（早前批次，已投递过，不要重复描述）'));
        }
        // 签不到外链 = 本次请求像素确实到不了：当场把回执字段降级，让模型拿到的是
        // 「ok 但 image_attached=false + reason」，而不是一句需要它自己解读的说明。
        if (mintFailed) {
          const degraded = patchImageReceipt(content, {
            image_attached: false, reason: 'link_unavailable', retryable: false,
            hint: '服务端签不出图片外链，本张图的像素未能随本次请求送达；重读也无法送达，请直接告知用户',
          });
          if (degraded !== null) content = degraded;
        }
      } else {
        // user 行（粘贴附件/旧形态）：image_url 块（data: URL）原样；image_ref → 现签公网外链
        //（每次请求重签，不过期）
        content = blocks.map(b => {
          if (!b || b.type !== 'image_ref') return b;
          const url = mintUrl ? mintUrl(b.rel) : null;
          return url ? { type: 'image_url', image_url: { url } } : { type: 'text', text: '[图片外链不可用：请直接告知用户，勿反复重读同一文件]' };
        });
      }
    }
    if (row.role === 'tool') {
      if (trimActive && typeof content === 'string') content = trimToolContent(content, row, callById, roundsAfter, turnsAfter);
      messages.push({ role: 'tool', tool_call_id: row.tool_call_id, name: row.name, content, __rowId: row.id });
    } else {
      messages.push({ role: row.role, content, __rowId: row.id });
    }
  });
  // 未消费图片合并发送：图上文字置顶、图块紧随（同序）。
  // 只有「本批新增」的图才能带祈使句——旧版对所有未消费图每轮都写「逐张简述…然后
  // 继续完成用户的任务」，模型把它当成新的用户任务，描述完继续干活→又产生 tool_calls→
  // 图仍算未消费→再要求描述，自维持重复。早前批次只静默携带并明确「不要重复描述」。
  if (pendingImages.length) {
    const tail = newCount
      ? '\n标注「本批新增」的图片是本轮新投递的：各用一句话说明里面有什么（确认像素已收到），'
        + '然后继续你手头的工具流程。本条不是新的用户任务，不要在这里展开分析。'
      : '\n以上均为早前批次已投递过的图片（像素仍在上下文中）：不要重复描述，专注完成用户的任务。';
    messages.push({
      role: 'user',
      content: [{ type: 'text',
        text: '[系统提示] 以下不是用户新输入，是你此前 read_file 回传的图片（按回执顺序）：\n'
          + pendingLabels.join('\n')
          + tail }]
        .concat(pendingImages),
    });
  }
  return messages;
}

// ---------- 重负载占位裁剪（历史重放省 token） ----------
// 策略只在配置里：默认值来自 config.js 的 DEFAULTS.agent.trim.rules，config.yml 写了
// agent.trim.rules 就整体替换（[] = 全关）。本模块不含任何工具名或默认阈值；未注入 = 不裁剪。
// 语义：某条工具调用/回执距对话尾部 ≥rounds 个 assistant 轮**且** ≥turns 个真人回合后，把其中
//「可再生的重负载」——args 侧指定参数正文、result 侧整段回执——换成单行占位再发给上游。
// rounds = 「后面 AI 又说了几句话」，turns = 「后面又来了几条真人消息」；
// turns:1 就是「回合内绝不裁，跨过用户回合边界才裁」（长回合里防模型反复重读同一段）。
// 只应给可再生/快照型工具开规则：占位只改发给上游的副本（DB/UI 照旧可看全量），但模型侧
// 一旦被裁就再也看不到那段内容（如 terminal 的一次性输出）。
// 纯函数、与压缩归档正交（archived 行本来就不进模型）。距离按现存行数：删中间消息可让已占位行
// 短暂复活全文（一次性断前缀缓存，与图片消费 i<lastAck 同一语义，接受）。
function compileTrimRules(rules) {
  const argsByTool = new Map();
  const resultByTool = new Map();
  for (const r of rules || []) {
    if (!r || !r.tool) continue;
    const rounds = Math.max(0, Math.floor(Number(r.rounds)) || 0);
    const turns = Math.max(0, Math.floor(Number(r.turns)) || 0);
    // 两个距离都写 0 = 规则关闭（config.js 归一化时已丢弃，这里兼容手搓 cfg）
    if (rounds <= 0 && turns <= 0) continue;
    const rule = {
      rounds,
      turns,
      minChars: Math.max(0, Math.floor(Number(r.min_chars)) || 0),
      fields: Array.isArray(r.fields) ? r.fields.map(String) : [],
      statusRe: null,
    };
    if (r.side === 'result' && r.status_regex) {
      try { rule.statusRe = new RegExp(String(r.status_regex)); } catch (_) { /* config.js 已校验 */ }
    }
    if (r.side === 'args') argsByTool.set(String(r.tool), rule);
    else if (r.side === 'result') resultByTool.set(String(r.tool), rule);
  }
  return { argsByTool, resultByTool };
}
let TRIM = compileTrimRules([]);
function setPayloadTrim(agentCfg) {
  const trim = (agentCfg && agentCfg.trim && typeof agentCfg.trim === 'object' && !Array.isArray(agentCfg.trim))
    ? agentCfg.trim : {};
  TRIM = compileTrimRules(Array.isArray(trim.rules) ? trim.rules : []);
}
function omittedMarker(size, extra) {
  return '[OMITTED' + (extra || '') + ', size=' + size + ']';
}
// args 侧占位：只洗规则点名的顶层字符串参数，其余参数原样保留（path/url 等恢复指针不动）。
// 改写的是已 parse 副本，DB 行不动，重新 stringify 保持 JSON 合法。
function trimToolCallArgs(calls, rounds, turns) {
  for (const c of calls || []) {
    if (!c || !c.function) continue;
    const rule = TRIM.argsByTool.get(c.function.name);
    if (!rule || rounds < rule.rounds || turns < rule.turns) continue;
    let args;
    try { args = JSON.parse(c.function.arguments || ''); } catch (_) { continue; }
    if (!args || typeof args !== 'object' || Array.isArray(args)) continue;
    let changed = false;
    for (const f of rule.fields) {
      const v = args[f];
      if (typeof v !== 'string' || v.length < rule.minChars) continue;
      args[f] = omittedMarker(v.length);
      changed = true;
    }
    if (changed) c.function.arguments = JSON.stringify(args);
  }
}
// result 侧占位：整段回执换单行。图片回执（blocks 非空）在上游分支里已还原成文字/图块，
// 这里只处理纯文本；status_regex 可把状态码写进占位（如 fetch 的 HTTP 状态）。
function trimToolContent(content, row, callById, roundsAfter, turnsAfter) {
  if (typeof content !== 'string') return content;
  const fn = callById.get(row.tool_call_id);
  const name = row.name || (fn && fn.name) || '';
  const rule = TRIM.resultByTool.get(name);
  if (!rule) return content;
  if ((roundsAfter.get(row.id) || 0) < rule.rounds) return content;
  if ((turnsAfter.get(row.id) || 0) < rule.turns) return content;
  if (content.length < rule.minChars) return content;
  let extra = '';
  if (rule.statusRe) {
    const m = rule.statusRe.exec(content);
    if (m && m[1]) extra = ', http_status=' + m[1];
  }
  return omittedMarker(content.length, extra);
}

// 拼压缩回合的 messages（参考 titleMessages 的拼法）：默认 system prompt + 正常历史
//（与 buildMessages 同取舍：archived 不发、旧摘要/工具轮照常），末尾追加一条 user
//（prompt-compress.txt 原文，历史就在它前面的 messages 里，不再填占位符）。
// 调用方（engine.runLoopInner 的 compressing 分支）照常带 tools：工具段在最前，删掉等于断整段
// 前缀缓存；模型偶尔会为核对事实调一次，那一轮的文字仍按摘要处理（见 isSummary 判定）。
// 【缓存铁律】压缩请求必须与上一次常规请求字节同构、只在尾部追加指令：画像快照与
// 占位裁剪一律照常（不传 withProfile/trim = 同一拼法），也不裁历史中间任何注入行——
// 从首个被删/被改动行起前缀缓存全断，等于全价重读（旧代码 withProfile=false 把坐在
// 第 1 条的快照抽掉，比裁历史更隐蔽）。模型把画像转述进摘要无伤大雅：快照本就每轮
// 瞬态重发，重复几行字换整段缓存命中，划算。标题回合是另一套无缓存最小请求，
// 才能用白名单狠筛——两套逻辑不可串用。
function compressMessages(session, language, mintUrl, profile, promptOverride) {
  const messages = buildMessages(session, language, mintUrl, profile, undefined, undefined, promptOverride);
  messages.push({ role: 'user', content: COMPRESS_PROMPT_TEMPLATE });
  return messages;
}

// 解析 SSE 行流，对每个 data: JSON 调用 onEvent。
// 可选回调：onMeta(line) 逐行接收非 data 字段（event:/id:/retry:/注释/未知字段），
//           onBadData(raw) 在 data 行 JSON.parse 失败时被调用（原始字符串）。
// 两个回调都可选，传入则启用；流式行为不变（data 仍逐帧下传到 onEvent）。
async function forEachSSEData(response, onEvent, onMeta, onBadData) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataPieces = [];
      for (const line of block.split('\n')) {
        const t = line.trim();
        if (t.startsWith('data:')) {
          dataPieces.push(t.slice(5).trim());
        } else if (t.length && onMeta) {
          // SSE 注释行以 ':' 开头（如 ":keep-alive"），这里原样交给 onMeta
          onMeta(t);
        }
      }
      if (!dataPieces.length) continue;
      const data = dataPieces.join('\n');
      if (data === '[DONE]') return;
      // 只把 JSON 解析失败归入坏帧；onEvent 内抛出的错误（如错误帧转的 throw）必须冒泡，不能被当成坏帧吞掉。
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch (_) {
        if (onBadData) onBadData(data);
        continue;
      }
      onEvent(parsed);
    }
  }
}

// 深度合并 src 到 dst（就地改 dst）：同名键两边都是普通对象则递归；其余 src 覆盖 dst。
// 用于将模型的 extra_params / thinking_params 合入上游请求体。
function deepMergeInto(dst, src) {
  for (const k of Object.keys(src || {})) {
    const sv = src[k];
    if (sv && typeof sv === 'object' && !Array.isArray(sv)
        && dst[k] && typeof dst[k] === 'object' && !Array.isArray(dst[k])) {
      deepMergeInto(dst[k], sv);
    } else if (sv && typeof sv === 'object') {
      // 切断与配置对象的引用关系
      dst[k] = Array.isArray(sv) ? sv.slice() : structuredClone(sv);
    } else {
      dst[k] = sv;
    }
  }
  return dst;
}

// 有些小模型（如 MiniCPM）不走 reasoning 字段，而是把思考过程混进 content 开头：
//   - 成对前缀：  <think>思考</think>答复（可连多个，也兼容 <thinking>）；
//   - 仅结束标记：思考</think>答复（无开标签，第一个 </think> 之前全是思考）。
// 只在「正文开头」识别思考块：命中才剥离，正文中段出现的字面 <think>/</think>
//（代码示例、讲解标签等）一律不动，避免误吞答案。
function splitInlineThinking(raw) {
  const text0 = String(raw || '');
  if (!/<\/?think/i.test(text0)) return { content: text0, reasoning: '' };

  let text = text0;
  let think = '';
  let matched = false;

  // A) 开头成对块：^\s*<think>…</think>，非贪婪；连续多个块一并剥离，中段的不碰
  const paired = /^\s*<think(?:ing)?>([\s\S]*?)<\/think(?:ing)>/i;
  let m;
  while ((m = paired.exec(text))) {
    think += m[1];
    text = text.slice(m[0].length);
    matched = true;
  }

  // B) 无成对块时，按 MiniCPM 风格处理孤立的结束标记：
  //    只有第一个 </think> 之前算思考（indexOf 只吃前缀，绝不回退到最后，
  //    否则正文里随便一个 </think> 会把前面的全部答案吸进思考面板）；
  //    且要求结束标记之前没有任何开标签——真正的「仅结束标记」风格本就无开标签，
  //    正文里合法写出的 <think>…</think>（代码示例/讲解标签）因此得以放行。
  if (!matched) {
    const lc = text.toLowerCase();
    const close = lc.indexOf('</think');
    const open = lc.indexOf('<think');
    if (close !== -1 && (open === -1 || open > close)) {
      const gt = text.indexOf('>', close);
      think += text.slice(0, close);
      text = text.slice(gt === -1 ? text.length : gt + 1);
      matched = true;
    }
  }

  // 没在开头命中思考块 → 原样返回，保护正文里的字面标签
  if (!matched) return { content: text0, reasoning: '' };

  return { content: text.trim(), reasoning: think.trim() };
}

// 剥离内部键 __rowId（锚点用）：有才拷贝，没就原样返回，避免每行都新建对象
function stripRowId(m) {
  if (!m || m.__rowId == null) return m;
  const c = Object.assign({}, m);
  delete c.__rowId;
  return c;
}

// 调模型一次。onText(textDelta) 回调流式文本。
// 返回 { content, tool_calls: [{id,name,arguments(string)}], finish_reason, usage, aborted }
// 可选回调 opts.onToolCallStart({id,name})：某 tool_call 首次凑齐 id+name 时触发一次；
// opts.onToolCallArgs({id,args})：此后该调用每段参数增量各触发一次（供前端流式渲染）。
// options.deepThink: true 时将 modelCfg.thinking_params 合并进 body。
async function callModel(cfg, modelId, messages, tools, options) {
  const opts = options || {};
  const controller = new AbortController();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', () => controller.abort());
  }
  // modelId = 「平台名/模型id」；opts.key_slot = 池槽位「平台#key下标」（会话占用的 key），两者合定位具体 key 副本；
  // 未传/未命中时退回按模型 id 取第一个副本（标题等旁路调用）。发给上游的模型名用 mid（原始 id）。
  const all = cfg.models || [];
  const modelCfg = (opts.key_slot ? all.find(m => m.id === modelId && m.platform + '#' + m.key_index === opts.key_slot) : null)
    || all.find(m => m.id === modelId);
  if (!modelCfg || !modelCfg.url) throw new Error('模型未在配置中定义或缺少 url: ' + modelId);

  const body = {
    model: modelCfg.mid || modelCfg.id,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: cfg.agent.temperature,
  };
  if (tools && tools.length) body.tools = tools;
  // 模型特有请求参数：与内置字段同名时额外优先（同时思考参数可覆盖）
  if (modelCfg.extra_params && Object.keys(modelCfg.extra_params).length) {
    deepMergeInto(body, modelCfg.extra_params);
  }
  if (opts.deepThink && modelCfg.thinking_params && Object.keys(modelCfg.thinking_params).length) {
    deepMergeInto(body, modelCfg.thinking_params);
  }
  // 思维链回传（逐模型 opt-in）：开思考时把 buildMessages 挂的内部键 __reasoning 按
  // reasoning_ack_field 写回 assistant 行；关思考时整段不发。带 tool_calls 的行缺思维链
  // 时用空串占位（缺失会被上游 400，空串实测通过）。__reasoning 是内部键，任何情况都剥。
  // __rowId（锚点用的库行 id）同样是内部键：没想发也不该发给上游，任何行有就剥。
  if (body.messages && body.messages.length) {
    const ack = modelCfg.reasoning_ack_field;
    const send = !!(ack && opts.deepThink);
    body.messages = body.messages.map(mm => {
      if (!mm || mm.role !== 'assistant') return stripRowId(mm);
      if (!mm.__reasoning) {
        if (!send || !mm.tool_calls) return stripRowId(mm);
        const c = Object.assign({}, mm);
        c[ack] = '';
        delete c.__rowId; // 内部键，不发给上游
        return c;
      }
      const c = Object.assign({}, mm);
      if (send) c[ack] = mm.__reasoning;
      delete c.__reasoning;
      delete c.__rowId;
      return c;
    });
  }

  const headers = { 'Content-Type': 'application/json' };
  if (modelCfg.api_key) headers.Authorization = 'Bearer ' + modelCfg.api_key;

  if (opts.onFetchParams) {
    const logBody = { ...body };
    delete logBody.messages;
    delete logBody.tools;
    opts.onFetchParams(logBody);
  }

  // ---- 增量上下文（context relay）----
  // 仅对显式 store: true 的模型生效，且必须带 opts.context_id。
  // id 尾部的 archived_cnt 就是「压缩代数」：压缩会把老行标 archived，代数一变 id 就变，
  // relay 自然找不到缓存并回 409，不需要额外传 hash。
  // 裁剪不改 id（只换内容不删行），所以它不会打断增量：relay 里留着完本文，模型读到的信息更多。
  //
  // 能不能只发新增，靠「锚点」判：上一轮发出去的最后一条库行(其 messages.id)还在不在
  // 本轮数组的同一位置上。历史被改只有两种形态——尾部截断（编辑/清空/压缩后）与中间挖洞
  //（删单条，由 invalidateContext 另行作废）——前者必然让锚点对不上。
  // 只比长度是不行的：编辑台丢弃历史后新内容又长出来，长度可能反而更大，切点就错位了，
  // relay 忠实 concat 出一份错位数组，上游按 tool_call_mismatch 拒收。
  const cid = opts.context_id;
  const storeOn = !!(modelCfg.store && cid);
  const fullBody = JSON.stringify(body);
  // 已剥内部键的全量数组（上面 map 的产物，保序保长）。增量分支会把它替换成尾部切片，
  // 所以先存一份：409 重试要拿它重发全量，不能拿原始 messages（那上面挂着 __rowId）。
  const strippedFull = body.messages;
  if (storeOn) {
    const st = ctxState.get(cid);
    headers['X-Context-Id'] = cid;
    // 锚点：上一轮发出去的数组里最后一条库行的 messages.id。
    const anchor = st && st.len > 0 ? messages[st.len - 1] : null;
    const anchorOk = !!(st && anchor && anchor.__rowId === st.lastRowId);
    if (anchorOk && messages.length === st.len) {
      // 数组与上次一模一样（错误重试 / 切模型但没新增消息）：发空增量，
      // relay 用缓存原样转发即可。缓存不在时它会回 409，下面重试一次全量。
      body.messages = [];
    } else if (anchorOk && messages.length > st.len) {
      // 前缀没动：只发新增。strippedFull 与 messages 同序同长，索引可直接沿用。
      body.messages = strippedFull.slice(st.len);
    } else {
      // 全量：首轮 / 进程重启 / 压缩后新 id / 历史被改
      headers['X-Context-Reset'] = '1';
    }
  }

  let res = await fetch(modelCfg.url + '/chat/completions', {
    method: 'POST',
    headers,
    body: storeOn ? JSON.stringify(body) : fullBody,
    signal: controller.signal,
  });

  // 409 = relay 那边没有这个 id 的缓存（重启 / TTL / LRU / 压缩换了 id）：改发全量重试一次。
  // 只重试一次：重发的是全量（带 Reset 头），relay 会整段存下，不可能再 409。
  if (storeOn && res.status === 409) {
    body.messages = strippedFull;   // 已剥内部键的全量，不能拿原始 messages
    headers['X-Context-Reset'] = '1';
    res = await fetch(modelCfg.url + '/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error('上游返回 ' + res.status + ': ' + text.slice(0, 500));
    err.upstream_status = res.status;
    throw err;
  }
  // 成功才更新“relay 已存到几条”：失败下一轮自然重发全量。
  // lastRowId 取本轮发出去的数组里最后一个「来自数据库的行」的 id（末尾可能是合成的
  // 图片提示行，没有 __rowId，要往前找）：它就是下一轮比对的锚点。
  if (storeOn) {
    let lastRowId = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i] && messages[i].__rowId != null) { lastRowId = messages[i].__rowId; break; }
    }
    ctxState.set(cid, { len: messages.length, lastRowId: lastRowId });
  }

  let content = '';
  let reasoning = '';
  let finishReason = null;
  let usage = null;
  let aborted = false;
  let sseFrames = 0; // 收到的上游 data 帧数（仅计数成功下传到 onEvent 的）
  const toolCalls = new Map(); // index -> {id, name, arguments}
  const announced = new Set();  // 已早广播的 slot idx（id+name 就绪即通知前端建卡，不等整轮生成完）
  const announcedLen = new Map(); // idx -> 已转发的参数字符数（参数碎片只发增量，不重复全量）

  try {
    await forEachSSEData(res, evt => {
      sseFrames++;
      if (opts.shouldCancel && opts.shouldCancel()) { aborted = true; controller.abort(); return; }
      if (evt.usage) usage = evt.usage;
      const choice = evt.choices && evt.choices[0];
      if (!choice) {
        // 部分代理把错误包成 HTTP 200 流内的 {"error":...} 帧：直接转 throw，
        // 汇入既有「非 200 → 重试/放弃 → ⚠️ 上屏」链路，不再静默吞帧。
        if (evt.error) {
          const msg = String(evt.error.message || evt.error.code || JSON.stringify(evt.error)).slice(0, 500);
          const err = new Error('上游错误帧: ' + msg);
          // 请求侧错误（参数不兼容等）重试也不会好，标 400 跳过重试
          if (/client_error|invalid_request/i.test(String(evt.error.code || '') + ' ' + String(evt.error.type || ''))) err.upstream_status = 400;
          controller.abort(); // 放掉底层连接（abort 不影响本次 throw）
          throw err;
        }
        // choices=[] 但含 usage：OpenAI 兼容协议最后一帧只发 token 统计，正常情况，
        // 不算错误帧。其它无 usage 也无 choices 的怪帧才走 onBadEvent。
        if (!evt.usage && opts.onBadEvent) opts.onBadEvent(evt);
        return;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};
      if (typeof delta.content === 'string' && delta.content.length) {
        content += delta.content;
        if (opts.onText) opts.onText(delta.content);
      }
      // 思考/推理字段：各家上游不一致，同时支持 reasoning 和 reasoning_content；只走一个，优先级 reasoning
      const rPiece = (typeof delta.reasoning === 'string' && delta.reasoning)
        || (typeof delta.reasoning_content === 'string' && delta.reasoning_content)
        || '';
      if (rPiece) {
        reasoning += rPiece;
        if (opts.onReasoning) opts.onReasoning(rPiece);
      }
      for (const tc of delta.tool_calls || []) {
        const idx = tc.index || 0;
        if (!toolCalls.has(idx)) toolCalls.set(idx, { id: '', name: '', arguments: '' });
        const acc = toolCalls.get(idx);
        if (tc.id) acc.id = tc.id;
        if (tc.function) {
          if (tc.function.name) acc.name += tc.function.name;
          if (tc.function.arguments) acc.arguments += tc.function.arguments;
        }
        // 早反馈：id+name 就绪即通知前端建卡（写大文件等长参数生成期间不再静默如卡死）；
        // 其后参数碎片按增量转发（流式填「生成参数中」卡片）。
        if (acc.id && acc.name && !announced.has(idx)) {
          announced.add(idx);
          announcedLen.set(idx, acc.arguments.length);
          if (opts.onToolCallStart) opts.onToolCallStart({ id: acc.id, name: acc.name });
        }
        if (announced.has(idx) && opts.onToolCallArgs) {
          const from = announcedLen.get(idx) || 0;
          if (acc.arguments.length > from) {
            announcedLen.set(idx, acc.arguments.length);
            opts.onToolCallArgs({ id: acc.id, args: acc.arguments.slice(from) });
          }
        }
      }
      },
      opts.onMeta,
      opts.onBadData,
    );
  } catch (e) {
    if (e && e.name === 'AbortError') aborted = true; else throw e;
  }
  if (opts.shouldCancel && opts.shouldCancel()) aborted = true;

  // 归一化：把混进 content 的思考标签剥离出来（流式阶段无法回溯，故在整轮收尾统一处理；
  // engine 落库/发 assistant_message 用的是这里的返回值，前端收尾会用干净正文覆盖流式文本）
  const split = splitInlineThinking(content);
  content = split.content;
  if (split.reasoning) reasoning = reasoning ? split.reasoning + '\n' + reasoning : split.reasoning;

  return { content, reasoning, tool_calls: Array.from(toolCalls.values()), finish_reason: finishReason, usage, aborted, sseFrames };
}

// 作废某会话的增量上下文指针：下一轮直接走 X-Context-Reset 全量重建。
// 用在「历史被挖了一个洞」的地方——删中间某条消息时，后面的行位置没变、
// 锚点（末尾行 id）查不出异常，但 relay 缓存里还留着被删那行，增量拼出来就错位了。
// 压缩不用调：压缩会改 cid（archived_cnt +1），自然回落。
function invalidateContext(cid) {
  if (cid) ctxState.delete(cid);
}

module.exports = { callModel, buildMessages, buildSystemPrompt, systemPromptText, setSkillListText, setEnvMode, setPayloadTrim, setProfilePrompts, encodeBlocks, decodeBlocks, compressMessages, titleMessages, patchImageReceipt, invalidateContext };
