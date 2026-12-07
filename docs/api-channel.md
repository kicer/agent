# API 通道：给自建应用用的文本问答接口

一句话：**你的应用拿一个 token，带上自己的会话 uuid，就能把问题发给 agent 并取回回答。**
不用管工具、不用管上下文——历史在服务端，一问一答只传文本。

和网页端/微信一样跑在同一套引擎上，所以：会话在网页端列表里**看得见**（用该 token 对应的账号登录）、
用完自动压缩、模型由该账号在 `config.yml` 里锁定的那条决定。

---

## 一、准备：账号与 token

通道不认 cookie，只认 `Authorization: Bearer <token>`。token 从 `config.yml` 里的账号派生：

```yaml
auth:
  users:
    - user: app
      password: "<自己定>"
      role: user
      model: "foresh/cn:deepseek-v4.1-flash"   # 应用通道用哪个模型，这里定
```

```bash
node -e "console.log(require('crypto').createHash('sha256')
  .update('app\u0000<password>\u0000agent-api-v1').digest('base64url'))"
```

即 `base64url(sha256("用户" + \0 + "密码" + \0 + "agent-api-v1"))`。算一次贴进应用即可。

- **改 password + 重启 = 立刻吊销旧 token**（不需要额外配置）
- 泄露 token 不等于泄露密码（单向哈希）
- 会话的 `user` 字段就是这里配的账号 —— 想隔离就用不同账号，一个账号下的所有会话归它自己可见

---

## 二、三个接口

所有路径前缀 `/api/v1`，请求/响应都是 JSON。

| 接口 | 用途 |
|---|---|
| `POST /config` | 建会话 / 改配置（prompt、tools、标题） |
| `POST /chat` | 发消息，同步等结果或异步取句柄 |
| `GET /reply` | 异步模式下取回结果（单次查询，服务端不轮询） |

### 2.1 `POST /config`

```jsonc
{ "uuid": "user42",                       // 可选；不传则服务端生成并返回
  "prompt": "你是电商客服，回答不超过三句。",   // 可选：完全替换 system prompt
  "tools": ["terminal"],                  // 可选：已注册工具的名字白名单，[] = 零工具
  "title": "shopbot 会话" }                // 可选；不传则按首条消息自动起标题
```

```json
{ "uuid": "user42", "session_id": "api-app-user42" }
```

- `uuid` 是**你自己定的**，服务端加上 `api-<账号>-` 前缀当会话 id → `api-app-user42`。
  同一个 `uuid` 永远对应同一个会话，天然幂等。
- 只允许 `字母数字下划线短横线`、1–50 字符，否则 400（它会进文件系统路径，必须挡）。
- `prompt` 是**完全替换**，不是追加。它里面不放服务器提供的占位符，就真没有环境段/技能段。
- `tools` 只认**名字**，且必须在服务端已注册；不认识的名字静默丢弃，不报错。

### 2.2 `POST /chat`

```jsonc
{ "uuid": "user42",
  "text": "这个尺码偏大吗？",
  "prompt": "…",        // 可选：带上就写回会话配置，后续沿用
  "tools": ["…"],       // 可选：同上
  "async": false }      // 可选：true = 立即返回句柄
```

**同步（默认）**——阻塞到回合结束：

```json
{ "uuid": "user42", "session_id": "api-app-user42", "status": "done",
  "content": "偏大一码，建议选小一码。", "message_id": 49055, "interrupted": false }
```

**异步（`async: true`）**——立即返回，自己去 `reply` 取：

```json
{ "uuid": "user42", "session_id": "api-app-user42", "status": "running",
  "message_id": 49053, "interrupted": false }
```

`message_id` = **本次提问之前**的最后一条消息 id，下次 `reply` 原样带上即可圈定本轮。

回合正在跑时又来一条，会**中断上一轮**再发这条（`interrupted: true`）。中断是硬中断：
正在执行中的命令会被终止，模型下一轮会看到「用户已终止任务」的回执。

### 2.3 `GET /reply`

```
GET /api/v1/reply?uuid=user42&message_id=49053
```

| 响应 `status` | 含义 |
|---|---|
| `running` | 还在答，稍后再查 |
| `done` | 完成，`content` 是回答，`message_id` 是本条回答的 id |
| `idle` | 没在跑也没查到新回答（被中断、或该 id 之后确实没产出） |

只返回**最后一条** AI 结论：中间的「我先查一下」和工具过程一律跳过。
模型迭代到上限时引擎塞的那条 `⚠️ 已达到最大工具迭代次数` 也会照常返回——应用得知道这次没做完。

---

## 三、最小接入示例

```js
const BASE = 'http://127.0.0.1:8090/api/v1';
const TOKEN = '<token>';

async function ask(uuid, text) {
  const r = await fetch(BASE + '/chat', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid, text }),
  });
  if (!r.ok) throw new Error((await r.json()).error);
  const { content } = await r.json();
  return content;
}

// 长任务走异步
async function askAsync(uuid, text) {
  const start = await (await fetch(BASE + '/chat', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid, text, async: true }),
  })).json();

  for (let i = 0; i < 60; i++) {
    const r = await (await fetch(
      `${BASE}/reply?uuid=${uuid}&message_id=${start.message_id}`,
      { headers: { Authorization: 'Bearer ' + TOKEN } },
    )).json();
    if (r.status === 'done') return r.content;
    if (r.status === 'idle') return null;
    await new Promise(s => setTimeout(s, 1000));
  }
  throw new Error('timeout');
}
```

```bash
# curl 版
curl -X POST http://127.0.0.1:8090/api/v1/config \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"uuid":"user42","prompt":"回答不超过三句。","tools":[]}'

curl -X POST http://127.0.0.1:8090/api/v1/chat \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"uuid":"user42","text":"你好"}'
```

---

## 四、必须知道的几条

1. **同步模式有 180 秒上限**。超时返回 `504`，消息本身仍在服务端继续跑——
   所以超时后别急着重发（会打断上一轮），改用 `async: true` + `reply` 更稳。
2. **`config` 和 `chat` 带的 `prompt`/`tools` 都会写回会话**，后续请求不传就沿用。
   值没变时不会重复写库。想让某个会话回到零工具，显式传 `"tools": []`。
3. **零工具最快最省**。`tools` 一旦非空，回合长度就不可控（模型可能连调多轮），
   同步接口的耗时会从 1~2 秒变成 10 秒以上。
4. **只返回最后一条结论**，中间的工具调用文本不上报。所以别指望从 `content` 里看到执行细节——
   要看过程就用网页端（同 `uuid` 对应的会话在列表里）。
5. **日记不收**。API 会话不进长期记忆（`assistant_type = app:*` 在收口扫描里被排除），
   不会污染你下一个真人会话的上下文。
6. **改 password 后要重启服务**，token 才失效（配置是冷加载）。
