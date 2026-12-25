// 设备（远端执行节点）接入层。
//
// 设备主动出站连 wss://<公网前缀>/dev/ws，core 维护连接表；工具调用时把命令推下去、
// 把 stdout/stderr/退出码收回来。设备侧不需要任何入站端口，所以家里的盒子、公司的
// Windows 都能直接在 NAT 后面接进来。
//
// 启用条件：有公网前缀（config.yml public_link.base_url 或 env PUBLIC_BASE_URL）
// 且配了 DEVICE_TOKEN。本地部署两者都没有，设备也连不进来，端点干脆不挂。
const crypto = require('crypto');
const fs = require('fs');
const WebSocket = require('ws');
const log = require('./log');

const PATH = '/dev/ws';
const PING_MS = 20000;        // nginx 默认 60s 空闲断，20s 足够安全
const DEAD_SEC = 61;          // 超过这么久没任何消息 → 判假死
const HELLO_MS = 10000;       // 连上后多久没 hello 就踢
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 600000;
const MAX_OUT_CHARS = 256 * 1024; // 单流回传上限，超出截断（免得一次把上下文塞爆）

const state = {
  enabled: false,
  token: '',
  db: null,
  wss: null,
  byName: new Map(), // name -> device
  pending: new Map(), // 请求 id -> { onChunk, onExit, onHealth }
};

function init(cfg, db) {
  const base = String((cfg.public_link && cfg.public_link.base_url) || '').trim();
  state.token = String(process.env.DEVICE_TOKEN || '').trim();
  state.db = db || null;
  state.enabled = !!(base && (state.token || state.db));
  if (state.enabled) {
    let host = base;
    try { host = new URL(base).host; } catch (_) { /* 保留原文 */ }
    log.info('devices', '设备接入已启用：wss://' + host + PATH);
  } else {
    log.info('devices', '设备接入未启用（' + (base ? '缺 DEVICE_TOKEN' : '无公网前缀') + '）');
  }
  return state.enabled;
}

function enabled() {
  return state.enabled;
}

// tokenOK：旧 DEVICE_TOKEN 直接放行；其余查 device_tokens 表（仅 approved）。
// 未登记的 token 在握手阶段放行，等 hello 时插入 pending 并拒绝执行（见 onHello）。
function tokenOK(given, bearer) {
  const g = String(given || '');
  if (!g) return false;
  if (state.token && g.length === state.token.length
      && crypto.timingSafeEqual(Buffer.from(g), Buffer.from(state.token))) return true;
  if (!state.db) return false;
  const row = state.db.prepare('SELECT status FROM device_tokens WHERE token_hash = ?').get(hash(g));
  return !!(row && row.status === 'approved');
}

function hash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function attach(server) {
  if (!state.enabled) return;
  state.wss = new WebSocket.Server({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch (_) { return; }
    if (url.pathname !== PATH) return; // 不认识的 upgrade 不归这层管
    const hdr = String(req.headers.authorization || '');
    const bearer = hdr.toLowerCase().startsWith('bearer ') ? hdr.slice(7).trim() : '';
    const given = bearer || url.searchParams.get('token') || '';
    // 有 db 时允许未登记 token 先建连，等 hello 决定：pending 拒执行 / approved 放行 / revoked 踢。
    // 没 db 时保留原行为（只认旧 DEVICE_TOKEN）。
    if (!state.db && !tokenOK(given)) {
      log.warn('devices', '设备接入被拒：token 不匹配（来自 ' + (req.socket.remoteAddress || '?') + '）');
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    state.wss.handleUpgrade(req, socket, head, ws => state.wss.emit('connection', ws, req, given));
  });
  state.wss.on('connection', onConnection);
  setInterval(() => {
    const now = Date.now();
    for (const dev of state.byName.values()) {
      if (now - dev.lastSeen > DEAD_SEC * 1000) {
        log.warn('devices', '设备无消息超时，断开：' + dev.name);
        try { dev.ws.terminate(); } catch (_) {}
        continue;
      }
      try { dev.ws.send(JSON.stringify({ t: 'ping' })); } catch (_) {}
    }
  }, PING_MS).unref();
}

function onConnection(ws, req, given) {
  const dev = {
    ws, name: null, os: '', arch: '', shell: '', shellPath: '', shellVer: '', root: '', ver: '',
    connectedAt: Date.now(), lastSeen: Date.now(), helloTimer: null,
    given: given || '', authed: false, status: 'pending',
  };
  dev.helloTimer = setTimeout(() => {
    if (!dev.name) { try { ws.close(4001, 'hello timeout'); } catch (_) {} }
  }, HELLO_MS);

  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(String(raw)); } catch (_) { return; }
    dev.lastSeen = Date.now();
    if (m.t === 'hello') return onHello(dev, m);
    if (!dev.authed) return; // 未批准/未认证的连接不许做任何事
    if (m.t === 'chunk') {
      const p = state.pending.get(m.id);
      if (p && p.onChunk) p.onChunk(m);
      return;
    }
    if (m.t === 'exit') {
      const p = state.pending.get(m.id);
      if (p && p.onExit) p.onExit(m);
      return;
    }
    if (m.t === 'file.chunk') {
      const p = state.pending.get(m.id);
      if (p && p.onFileChunk) p.onFileChunk(m);
      return;
    }
    if (m.t === 'file.done') {
      const p = state.pending.get(m.id);
      if (p && p.onFileDone) p.onFileDone(m);
      return;
    }
    if (m.t === 'health') {
      const p = state.pending.get(m.id);
      if (p && p.onHealth) p.onHealth(m);
    }
  });

  ws.on('close', () => {
    clearTimeout(dev.helloTimer);
    if (dev.name && state.byName.get(dev.name) === dev) {
      state.byName.delete(dev.name);
      log.info('devices', '设备下线：' + dev.name);
    }
  });
  ws.on('error', () => {});
}

function onHello(dev, m) {
  clearTimeout(dev.helloTimer);
  dev.name = String(m.name || '').trim() || ('dev-' + crypto.randomBytes(3).toString('hex'));
  dev.os = String(m.os || '');
  dev.arch = String(m.arch || '');
  dev.shell = String(m.shell || '');
  dev.shellPath = String(m.shell_path || '');
  dev.shellVer = String(m.shell_ver || '');
  dev.root = String(m.root || '');
  dev.ver = String(m.ver || '');

  // 审批：旧 DEVICE_TOKEN 直接通过；其余查/登记 device_tokens（pending 不放行）
  const legacy = state.token && dev.given.length === state.token.length
    && crypto.timingSafeEqual(Buffer.from(dev.given), Buffer.from(state.token));
  if (legacy) {
    dev.authed = true;
    dev.status = 'approved';
  } else if (state.db) {
    const h = hash(dev.given);
    const now = Date.now();
    let row = state.db.prepare('SELECT * FROM device_tokens WHERE token_hash = ?').get(h);
    if (!row) {
      state.db.prepare('INSERT INTO device_tokens (token_hash, device_id, name, model, status, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(h, String(m.device_id || ''), dev.name, String(m.model || ''), 'pending', now, now);
      row = state.db.prepare('SELECT * FROM device_tokens WHERE token_hash = ?').get(h);
      log.info('devices', `新设备待批准：${dev.name}（token_hash=${h.slice(0, 8)}，运行 scripts/device-tokens.js approve ${h.slice(0, 8)}）`);
    } else {
      state.db.prepare('UPDATE device_tokens SET last_seen = ?, name = ?, device_id = ?, model = ? WHERE token_hash = ?')
        .run(now, dev.name, String(m.device_id || ''), String(m.model || ''), h);
    }
    dev.status = row.status;
    dev.authed = row.status === 'approved';
    if (row.status === 'revoked') {
      log.warn('devices', `设备已吊销，拒绝接入：${dev.name}（token_hash=${h.slice(0, 8)}）`);
      try { ws.close(4003, 'revoked'); } catch (_) {}
      return;
    }
    if (row.status === 'pending') {
      log.info('devices', `设备待批准，已拒执行：${dev.name}（token_hash=${h.slice(0, 8)}）`);
    }
  } else {
    try { ws.close(4001, 'unauthorized'); } catch (_) {}
    return;
  }

  const old = state.byName.get(dev.name);
  if (old && old !== dev) {
    log.warn('devices', '同名设备重新接入，踢掉旧连接：' + dev.name);
    try { old.ws.close(4000, 'replaced'); } catch (_) {}
  }
  state.byName.set(dev.name, dev);
  log.info('devices', `设备上线：${dev.name}（${dev.os}/${dev.arch} shell=${dev.shellPath || dev.shell} ${dev.shellVer} root=${dev.root} status=${dev.status}）`);
}

function pick(name) {
  let dev;
  if (name) dev = state.byName.get(String(name).trim()) || null;
  else {
    const first = state.byName.values().next();
    dev = first.done ? null : first.value;
  }
  return dev && dev.authed ? dev : null;
}

function list() {
  const now = Date.now();
  return [...state.byName.values()].map(d => ({
    device: d.name,
    os: d.os,
    arch: d.arch,
    // shell 是模型的命令入口：kind 决定调用形式（sh -c / cmd /c），path 决定实际解释器
    //（/bin/sh 可能是 dash、bash 或 busybox），ver 拿得到就给。
    shell: d.shell,
    shell_path: d.shellPath,
    shell_ver: d.shellVer,
    root: d.root,
    ver: d.ver,
    connected_sec: Math.round((now - d.connectedAt) / 1000),
    idle_sec: Math.round((now - d.lastSeen) / 1000),
  }));
}

function health(name) {
  const dev = pick(name);
  if (!dev) return Promise.reject(new Error(name ? `设备 ${name} 不在线` : '当前没有设备在线'));
  const id = newJobId();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new Error(`设备 ${dev.name} 未在 5s 内回应 health`));
    }, 5000);
    state.pending.set(id, {
      onHealth(m) {
        clearTimeout(timer);
        state.pending.delete(id);
        resolve({
          device: dev.name, os: dev.os, arch: dev.arch,
          uptime_sec: m.uptime_sec, host_uptime_sec: m.host_uptime_sec,
          load1: m.load1, load5: m.load5, load15: m.load15,
          mem_total_mb: m.mem_total_mb, mem_free_mb: m.mem_free_mb,
          disk_total_gb: m.disk_total_gb, disk_free_gb: m.disk_free_gb, temp_c: m.temp_c,
        });
      },
    });
    try {
      dev.ws.send(JSON.stringify({ t: 'health', id }));
    } catch (e) {
      clearTimeout(timer);
      state.pending.delete(id);
      reject(new Error('下发 health 失败：' + e.message));
    }
  });
}

function newJobId() {
  return crypto.randomBytes(6).toString('hex');
}

function exec({ device, command, cwd, timeout_ms }) {
  return new Promise((resolve, reject) => {
    const dev = pick(device);
    if (!dev) {
      const raw = device ? state.byName.get(String(device).trim()) : null;
      return reject(new Error(raw && raw.status === 'pending'
        ? `设备 ${raw.name} 待批准（运行 scripts/device-tokens.js approve ${raw.name}）`
        : (device ? `设备 ${device} 不在线` : '当前没有设备在线')));
    }
    const cmd = String(command || '');
    if (!cmd.trim()) return reject(new Error('command 不能为空'));
    const tmo = Math.min(Math.max(Number(timeout_ms) || DEFAULT_TIMEOUT_MS, 1000), MAX_TIMEOUT_MS);
    const id = newJobId();
    const started = Date.now();
    let out = '';
    let err = '';
    let truncated = false;
    let settled = false;

    const done = payload => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      state.pending.delete(id);
      resolve(payload);
    };

    // 兜底看门狗：设备侧本来就会按 timeout 杀进程，这里再晚 10s 收尸，防止设备掉线后永远挂着
    const watchdog = setTimeout(() => {
      done({
        device: dev.name, code: -1, killed_by: 'watchdog', ms: Date.now() - started,
        stdout: out, stderr: err, truncated,
        note: '设备未在超时后回传结果（可能已掉线）',
      });
    }, tmo + 10000);

    state.pending.set(id, {
      onChunk(m) {
        const text = Buffer.from(String(m.chunk || ''), 'base64').toString('utf8');
        if (m.out === 'err') {
          if (err.length + text.length > MAX_OUT_CHARS) { truncated = true; err += text.slice(0, Math.max(0, MAX_OUT_CHARS - err.length)); }
          else err += text;
        } else {
          if (out.length + text.length > MAX_OUT_CHARS) { truncated = true; out += text.slice(0, Math.max(0, MAX_OUT_CHARS - out.length)); }
          else out += text;
        }
      },
      onExit(m) {
        done({
          device: dev.name,
          code: typeof m.code === 'number' ? m.code : -1,
          killed_by: m.killed_by || '',
          ms: Number(m.ms) || Date.now() - started,
          stdout: out,
          stderr: err + (m.err ? String(m.err) : ''),
          truncated: truncated || !!m.truncated,
        });
      },
    });

    try {
      dev.ws.send(JSON.stringify({
        t: 'exec', id, cmd, cwd: cwd ? String(cwd) : '', timeout_ms: tmo,
      }));
    } catch (e) {
      state.pending.delete(id);
      clearTimeout(watchdog);
      reject(new Error('下发命令失败：' + e.message));
    }
  });
}


// ---------- 文件通道 ----------
// core 与设备之间拉/推单个文件，复用同一条 WS：256 KiB 一块，base64 传输。
// 写盘一律先落 .part，size 与 sha256 都对上才 rename——不留半截文件。
const FILE_CHUNK = 256 * 1024;           // 每块 256 KiB
const MAX_FILE = 2 * 1024 * 1024 * 1024; // 单文件上限 2 GiB
const FIRST_CHUNK_MS = 30000;            // 请求发出后等第一块（覆盖设备端 open/stat）
const IDLE_MS = 30000;                   // 块与块之间的空闲超时：只看卡不卡，不看总共多久
const DONE_WAIT_MS = 60000;              // push 发完最后一包后等设备确认
const WS_HIGH = 4 * 1024 * 1024;         // 发送缓冲高水位，超了就歇一会

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 流式算 sha256：2 GiB 不能整块读进内存
function hashFile(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p)
      .on('data', c => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

// pull：设备 → 会话目录
// 超时按「空闲」算：首块 30s，之后每收到一块重置 30s。稳定但慢的链路不会被误杀。
function pull({ device, remotePath, localPath }) {
  return new Promise((resolve, reject) => {
    const dev = pick(device);
    if (!dev) return reject(new Error(device ? `设备 ${device} 不在线` : '当前没有设备在线'));
    if (!remotePath) return reject(new Error('remote_path 不能为空'));

    const id = newJobId();
    const tmp = localPath + '.part';
    const out = fs.createWriteStream(tmp);
    const hash = crypto.createHash('sha256');
    let got = 0;
    let settled = false;
    let paused = false;
    let idle = null;

    const finish = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(idle);
      state.pending.delete(id);
      // 背压可能把连接停在 pause 上：结束时必须恢复，否则后续所有消息都收不到
      if (paused) {
        paused = false;
        try { dev.ws.resume(); } catch (_) {}
      }
      return true;
    };
    const fail = msg => {
      if (!finish()) return;
      try { out.destroy(); } catch (_) {}
      try { fs.unlinkSync(tmp); } catch (_) {}
      reject(new Error(msg));
    };
    const bump = ms => {
      clearTimeout(idle);
      idle = setTimeout(() => fail(`${ms / 1000}s 没有收到数据，判定卡住`), ms);
    };
    bump(FIRST_CHUNK_MS);

    state.pending.set(id, {
      onFileChunk(m) {
        if (settled) return;
        bump(IDLE_MS);
        let b;
        try { b = Buffer.from(String(m.data || ''), 'base64'); } catch (_) { return fail('数据块解码失败'); }
        got += b.length;
        if (got > MAX_FILE) return fail('文件超过 2GiB 上限');
        hash.update(b);
        // 磁盘比网络慢时暂停从连接读，等 drain 再恢复——否则缓冲会在内存里堆到 OOM
        if (!out.write(b) && !paused) {
          paused = true;
          try { dev.ws.pause(); } catch (_) {}
          out.once('drain', () => {
            paused = false;
            try { dev.ws.resume(); } catch (_) {}
          });
        }
      },
      onFileDone(m) {
        if (settled) return;
        clearTimeout(idle);
        if (m.err) return fail(String(m.err));
        out.end(() => {
          if (!finish()) return;
          const sum = hash.digest('hex');
          if (typeof m.size === 'number' && m.size !== got) {
            try { fs.unlinkSync(tmp); } catch (_) {}
            return reject(new Error(`大小不符：收到 ${got}，设备报 ${m.size}`));
          }
          if (m.sha256 && String(m.sha256).toLowerCase() !== sum) {
            try { fs.unlinkSync(tmp); } catch (_) {}
            return reject(new Error('sha256 不符'));
          }
          try { fs.renameSync(tmp, localPath); } catch (e) { return reject(e); }
          resolve({ device: dev.name, bytes: got, sha256: sum, path: localPath });
        });
      },
    });

    dev.ws.send(JSON.stringify({ t: 'file', id, op: 'read', path: remotePath }));
  });
}

// push：会话目录 → 设备
// 发送阶段不设总超时（core 自己知道在发，靠 bufferedAmount 控节奏），
// 发完最后一包才开始等设备确认（60s）。
async function push({ device, localPath, remotePath }) {
  const dev = pick(device);
  if (!dev) throw new Error(device ? `设备 ${device} 不在线` : '当前没有设备在线');
  if (!remotePath) throw new Error('remote_path 不能为空');

  const st = fs.statSync(localPath);
  if (!st.isFile()) throw new Error('只能推文件，不能推目录：' + localPath);
  if (st.size > MAX_FILE) throw new Error('文件超过 2GiB 上限');
  const size = st.size;
  const sum = await hashFile(localPath);
  const id = newJobId();

  let settled = false;
  let doneTimer = null;
  let rejectDone = null;
  const done = new Promise((resolve, reject) => {
    rejectDone = reject;
    state.pending.set(id, {
      onFileDone(m) {
        if (settled) return;
        settled = true;
        clearTimeout(doneTimer);
        state.pending.delete(id);
        if (m.err) return reject(new Error(String(m.err)));
        resolve({ device: dev.name, bytes: size, sha256: sum, path: remotePath });
      },
    });
  });

  try {
    dev.ws.send(JSON.stringify({ t: 'file', id, op: 'write', path: remotePath, size, sha256: sum }));
    for await (const chunk of fs.createReadStream(localPath, { highWaterMark: FILE_CHUNK })) {
      dev.ws.send(JSON.stringify({ t: 'file.chunk', id, data: chunk.toString('base64') }));
      while (dev.ws.bufferedAmount > WS_HIGH) await sleep(10);
    }
    dev.ws.send(JSON.stringify({ t: 'file.done', id }));
  } catch (e) {
    settled = true;
    state.pending.delete(id);
    throw e;
  }

  // 发完最后一包才开始看门狗：设备还要算 sha、rename，慢盘上会停几秒
  doneTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    state.pending.delete(id);
    rejectDone(new Error(`发完最后一包后 ${DONE_WAIT_MS / 1000}s 仍未收到设备确认`));
  }, DONE_WAIT_MS);

  return done;
}

module.exports = { init, attach, enabled, list, health, exec, pull, push, PATH };
