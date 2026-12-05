# Gleanash 中继(relay)

[English](README.md) | [한국어](README.ko.md) | [日本語](README.ja.md) | **简体中文**

Gleanash 的中继。它是一个 Cloudflare Worker,每个房间(room)对应一个 Durable Object,使用 WebSocket Hibernation API。

Gleanash 是一个没有服务器的端到端加密图片库。同一个图库的每台设备都保存完整副本,并在可能时彼此直接(WebRTC)同步。中继是中间的一个小部件:它让同一图库的设备在房间里**互相找到对方**,并在没有直连通路时**转发它们的帧**。这些帧在设备之间已经加密并经过认证,所以中继转发的是它读不懂的字节。它不存储任何东西,什么也读不到,也不记录任何日志(代码中没有 `console` 输出,Workers Logs 也保持关闭)。

本仓库是 Gleanash 源码树中 relay 文件夹的公开副本。Worker、测试和配置齐全,可独立使用;应用本身不在其中。

| 路径 | |
|---|---|
| `src/index.js` | Worker 和 `Room` Durable Object(约 300 行) |
| `wrangler.toml` | 部署配置 |
| `test/relay.test.mjs` | 针对本地 `wrangler dev` 的行为测试 |
| `test/dev.mjs` | 为测试在本地启动中继(`node test/dev.mjs 8811`) |

## 协议

```
GET /health                                   -> 200 {"ok":true,"service":"gleanash-relay","protocol":1}
GET /v1/room/<32 位 hex>?id=<peer>&inst=<inst>   (WebSocket 升级)
```

- **room**:32 个小写十六进制字符。房间 id 是图库设备与中继共享的唯一信息。**id**:设备的对等端 id,由 `A-Za-z0-9_-` 组成,1–32 个字符。**inst**:每个进程的实例 id,同样的字符集,1–64 个字符。请求有误返回 `400`,路径不存在返回 `404`,不是 WebSocket 升级返回 `426`,不被允许的浏览器 origin 返回 `403`。
- **中继 → 客户端,文本(JSON)**:连接时一次 `{"t":"welcome","you":id,"peers":[..]}`;设备进出时 `{"t":"join","peer":id}` 和 `{"t":"leave","peer":id}`;帧的收件人不在时 `{"t":"gone","peer":id}`;新连接被拒绝时 `{"t":"dup"}`;以及 `{"t":"error","why":..}`。
- **客户端 → 中继,二进制**:`[u8 n][收件人 id,n 字节][payload]`。
  **中继 → 客户端,二进制**:`[u8 n][发件人 id,n 字节][payload]`,发件人 id 由中继填入。客户端发来的文本帧不会被转发。
- 文本 `ping` 由运行时直接回答 `pong`,不会唤醒对象。
- **同一个 id 出现两次。** 同一实例重新连接会替换它旧的套接字(close `4000`)。沉默的套接字(`STALE_MS` 内既没有消息也没有 ping)会被新连接替换(`4002`)。如果存在另一个实例的存活套接字,说明同一台设备有两个副本,新连接被拒绝(`4001`,`dup`)。

| close 码 | 含义 |
|---|---|
| `4000` | 被同一实例替换 |
| `4001` | id 重复,新连接被拒绝 |
| `4002` | 过期的连接被替换 |
| `4008` | 房间已满(`MAX_PEERS`) |
| `4029` | 速率限制(`RATE_PER_SEC`、`RATE_BURST`) |
| `4030` | 每日上限(字节数或消息数) |
| `4031` | blob 上限(`BLOB_CAP`) |
| `4400` | 协议错误(坏帧) |

### 中继在载荷里唯一会看的东西

中继不区分媒体类型,但会对文件传输施加一个无状态的上限。它只读取已经解开外层的载荷的**第一个字节**。中继能识别的会话帧有两种:

- `0x11` BLOB:`type(1) tag(4) seq(8) stream(4) offset(8) gmac(16) payload`,41 字节的头,后面是文件分块的密封字节。
- `0x05` BATCH:`0x05` 后面跟任意多个 `u32 大端长度 ‖ 帧`;批次不嵌套。

如果一个 BLOB 的末端(`offset + payload 长度`)超过 `BLOB_CAP`,就不转发,并以 `4031` 关闭发送方。比头部还短的帧或被截断的批次属于格式错误:跳过检查,由两端设备去拒绝。中继不读取条目 id、MIME 类型、文件大小或逐文件状态,也不写入任何东西。请把 `BLOB_CAP` 至少设为不低于客户端仅直连阈值(direct-only threshold)。

## 本地测试

Node 18 或更高(使用过 22)。不需要 Cloudflare 账号。

```
npm install
npm test        # 在 127.0.0.1:8811、8812、8814 和 8815 启动 wrangler dev,运行测试,然后停止
```

`wrangler dev` 还会为检查器占用端口 + 1000。`node test/dev.mjs 8811` 可手动启动一个中继(运行到被终止为止)。

## 部署

需要一个 Cloudflare 账号。起步用免费套餐就够了(免费套餐上的 Durable Object 必须基于 SQLite,`wrangler.toml` 已这样声明;本项目从不写入存储)。

1. 在 `wrangler.toml` 中把 `ALLOWED_ORIGINS` 设为你的 Web 应用的 origin(多个用逗号分隔,必须完全一致,带 `https://`,末尾不要斜杠)。原生应用不发送 `Origin` 头,始终被允许;浏览器总会发送,因此要被检查(`*` 表示允许所有 origin)。如需同一账号下的自定义域名,取消 `routes` 的注释。
2. 登录并部署:
   ```
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   wrangler 会打印地址 `https://<name>.<你的子域名>.workers.dev`,其中 `<name>` 是 `wrangler.toml` 里的 `name`。客户端使用的中继 origin 就是把这个地址的 `https` 换成 `wss`。
3. 检查:`curl https://<地址>/health` 返回 `{"ok":true,"service":"gleanash-relay","protocol":1}`。
4. 检查 origin 规则:带允许的 `Origin` 向 `/v1/room/00000000000000000000000000000000` 发 WebSocket 升级请求,返回 `400`(允许,但没有 id);带其他 origin 则返回 `403`。

### 需要在 Cloudflare 控制台检查的设置

- **Workers & Pages → 你的 Worker → Settings → Observability**:Workers Logs **关闭**(`wrangler.toml` 设置了 `[observability] enabled = false`)。请求日志的 URL 中会包含房间 id。出于同样的原因,正常运行时不要执行 `wrangler tail`。
- **Durable Objects**:首次部署后会出现 `Room` 命名空间,无需配置。存储量始终为 0 字节。
- **Security → WAF → Rate limiting rules**(公开发布时建议设置;需要自定义域名,`workers.dev` 上不可用;免费套餐允许一条规则):对 WebSocket 升级设一条规则,例如对以 `/v1/room/` 开头的路径,每个 IP 每 10 秒最多 60 次请求,超出则封禁 10 秒。它能在连接到达 Worker 之前限制连接尝试(猜测配对码、滥用满员房间、单个客户端开启大量房间)。中继内部的限制是按房间和按连接的;按 IP 的限制只有这条规则。
- **套餐**:公开发布时请使用 **Workers Paid**。免费套餐每天 100,000 次请求(收到的 WebSocket 消息按 1/20 次请求计)在大约一千名活跃用户时就会用完,用完后当天所有人的中继都会停止。

### 限制(`wrangler.toml` 的 `[vars]`)

| 变量 | 默认值 | |
|---|---|---|
| `MAX_PEERS` | 16 | 每个房间的连接数 |
| `MAX_MESSAGE_BYTES` | 262144 | 每条 WebSocket 消息(含路由头) |
| `DAILY_BYTES` | 8589934592 | 每个房间每个 UTC 日的软上限,仅在内存中(房间空闲后重置) |
| `DAILY_MESSAGES` | 200000 | 每个房间每个 UTC 日收到消息数的软上限,与 `DAILY_BYTES` 一样仅在内存中。ping(由运行时应答)不计入。超出后:`error daily messages`,close `4030` |
| `RATE_PER_SEC` / `RATE_BURST` | 300 / 600 | 每个连接每秒的消息数(令牌桶) |
| `STALE_MS` | 60000 | 沉默的连接可被同一 id 的另一个实例替换 |
| `BLOB_CAP` | 10485760 | 每个 BLOB 分块的 `offset + payload` 字节数:超出的分块不转发,并以 `4031` 关闭发送方 |

取这些值的原因:收到的 20 条消息计为一次请求,所以 `DAILY_MESSAGES` 把一个房间限制在每天 10,000 次计费请求以内。普通房间每天的消息数远低于 2,000。以 64 KiB 分块隧道传输 8 GiB 是 131,072 条数据消息,200,000 在此之上为批次、credit 和 ack 消息留出余量,因此真实的传输不会在触到 `DAILY_BYTES` 之前被截断。`RATE_PER_SEC` 取 300:5 MB/s 的隧道在每条 64 KiB 时每秒约需 80 条消息。两个每日计数都是软上限:它们只在内存中,房间 hibernate 后即重置(中继从不写存储),因此它们限制的是滥用成本,并非硬性保证。如果修改了某个值,请同时修改这一段。

在 `wrangler.toml` 中修改,然后再次运行 `npx wrangler deploy`(也可以在控制台里以变量形式设置)。

## 更新

再次运行 `npx wrangler deploy`。部署新版本时已打开的 WebSocket 会被切断;客户端会带退避重连,会话恢复后不丢数据。

## 本仓库是怎么生成的

它由脚本从 Gleanash 源码树生成:复制 relay 文件夹,把注释中指向源码树其他部分的引用改写掉,然后把结果推送到这里。请不要手工编辑这里的文件,下次同步会覆盖它们。
