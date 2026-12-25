#!/usr/bin/env node
// 设备自生成 token 的审批脚本（不依赖服务进程，直接读写 SQLite）。
//
//   node scripts/device-tokens.js                 # 列出全部（默认）
//   node scripts/device-tokens.js pending         # 只看待批准
//   node scripts/device-tokens.js approve <key>   # 批准（按设备名 / token_hash 前缀）
//   node scripts/device-tokens.js revoke <key>    # 撤销同意（设备需重连才生效）
//   node scripts/device-tokens.js delete <key>    # 删除记录（下次接入重新进 pending）
//
// <key> 匹配顺序：token_hash 前缀 → name 模糊（大小写不敏感）→ device_id 模糊；多条命中则报错要求更精确。
const path = require('path');
// 依赖装在 app/node_modules（服务器宿主未必全局装），补进模块搜索路径
module.paths.unshift(path.join(__dirname, '..', 'app', 'node_modules'));
const Database = require('better-sqlite3');

// 直接给 loadConfig 传项目根目录的 config.yml（容器里的路径 /app/config.yml 在宿主不存在）
const cfg = require('../app/server/config').loadConfig(path.join(__dirname, '..', 'config.yml'));
const dbPath = cfg.db_path.startsWith('/workspace/')
  ? path.join(__dirname, '..', 'data', path.basename(cfg.db_path))
  : cfg.db_path;
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

const TABLE = 'device_tokens';
const cmd = process.argv[2] || 'list';
const key = process.argv.slice(3).join(' ').trim();

function fmt(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function show(rows) {
  if (!rows.length) { console.log('（无记录）'); return; }
  const pad = (s, n) => String(s == null ? '' : s).padEnd(n).slice(0, n);
  console.log(pad('STATUS', 9) + pad('HASH', 10) + pad('NAME', 40) + pad('DEVICE_ID', 16) + pad('MODEL', 18) + 'FIRST_SEEN / LAST_SEEN');
  for (const r of rows) {
    console.log(pad(r.status, 9) + pad(r.token_hash.slice(0, 8), 10) + pad(r.name, 40)
      + pad(r.device_id, 16) + pad(r.model, 18) + fmt(r.first_seen) + ' / ' + fmt(r.last_seen));
  }
}

function find(q) {
  if (!q) return [];
  const all = db.prepare('SELECT * FROM ' + TABLE).all();
  const byHash = all.filter(r => r.token_hash.startsWith(q.toLowerCase()));
  if (byHash.length) return byHash;
  const lq = q.toLowerCase();
  return all.filter(r => (r.name || '').toLowerCase().includes(lq)
    || (r.device_id || '').toLowerCase().includes(lq));
}

function update(status, q) {
  if (!q) { console.error('缺少 <key>：设备名或 token_hash 前缀'); process.exit(1); }
  const hits = find(q);
  if (!hits.length) { console.error('未找到匹配设备：' + q); process.exit(1); }
  if (hits.length > 1) {
    console.error('匹配到 ' + hits.length + ' 台，请用更精确的 token_hash 前缀：');
    show(hits);
    process.exit(1);
  }
  const r = hits[0];
  if (status === 'approved') {
    db.prepare('UPDATE ' + TABLE + ' SET status=?, approved_at=? WHERE token_hash=?')
      .run(status, Date.now(), r.token_hash);
  } else {
    db.prepare('UPDATE ' + TABLE + ' SET status=? WHERE token_hash=?').run(status, r.token_hash);
  }
  console.log('[' + status + '] ' + r.name + ' (' + r.token_hash.slice(0, 8) + ')');
  show(db.prepare('SELECT * FROM ' + TABLE + ' WHERE token_hash=?').all(r.token_hash));
}

if (cmd === 'pending') {
  show(db.prepare("SELECT * FROM " + TABLE + " WHERE status='pending' ORDER BY first_seen").all());
} else if (cmd === 'approve') {
  update('approved', key);
} else if (cmd === 'revoke') {
  update('revoked', key);
} else if (cmd === 'delete') {
  if (!key) { console.error('缺少 <key>'); process.exit(1); }
  const hits = find(key);
  if (hits.length !== 1) { console.error('需唯一匹配，命中 ' + hits.length + ' 条'); show(hits); process.exit(1); }
  db.prepare('DELETE FROM ' + TABLE + ' WHERE token_hash=?').run(hits[0].token_hash);
  console.log('[deleted] ' + hits[0].name + ' (' + hits[0].token_hash.slice(0, 8) + ')');
} else if (cmd === 'list') {
  show(db.prepare('SELECT * FROM ' + TABLE + ' ORDER BY first_seen DESC').all());
} else {
  console.error('未知命令：' + cmd);
  process.exit(1);
}
