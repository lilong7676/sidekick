# ADR 0005：Linear 事件经使用者自己的 Cloudflare Worker 中转

- 状态：已拍板（2026-12-18，使用者，会话 9ff09a5b）；Phase 5.0 已实测（2026-12-18），结论在末尾
- 设计见 [plan.md](../plan.md) §4「Linear」，阶段见 §11 Phase 5。

## 背景

使用者想在 Linear 上做两件事：别人 @ 他时由 sidekick 接；他把一个 issue 交给本机的 agent 处理。第二件事有现成的产品 Merlin，使用者用过，觉得不好用。

Linear 给 agent 的正式机制是这样的（2026-12-18 读的开发者文档）：

- 建一个 OAuth app，安装时带 `actor=app`，scope 里加 `app:assignable`（能被派活）和 `app:mentionable`（能被 @）。安装要 workspace admin。派给 app 后 issue 的负责人不变，app 记为 `delegate`。
- 派活或 @ app 时，Linear 自动建一个 agent session，推送 `AgentSessionEvent`：`created` 是新任务，`prompted` 是追问或停止（`agentActivity.signal = stop`）。
- app 用 `agentActivityCreate` 回 activity：`thought` / `action` 是过程，`elicitation` 是问人，`response` 是结果，`error` 是失败。Linear 把它们显示在 session 里。

几条限制决定了怎么接：

1. webhook 只发给 "a publicly accessible HTTPS, non-localhost URL"，5 秒内要回 200。
2. 送不到时只重试 3 次，分别在 1 分钟、1 小时、6 小时后，之后 webhook 可能被停用，要手动打开。
3. `created` 后 10 秒内没有 activity，session 显示无响应；30 分钟没有，记为 stale。
4. Linear 文档明说不鼓励轮询。

sidekick 跑在使用者的笔记本上，会睡眠，没有公网地址。

## 比较过的三条路

| | 做法 | 问题 |
|---|---|---|
| 轮询 | 用 app 的 token 拉 `agentSessions`，不要公网 | 为了 10 秒内回应要 5 秒拉一次，追问还要再拉 activities；Linear 不鼓励。使用者否了：不优雅 |
| tunnel 直连本机 | 开源项目 Axis（github.com/axisosme/Axis）：cloudflared / ngrok / Caddy 把 webhook 转到本机服务，事件存在本机加密的 SQLite；它的 macOS app 让 Mac 不睡 | 电脑睡着 webhook 就送不到，碰上限制 2，只能靠不让 Mac 睡，合盖就不管用；固定地址要一个托管在 Cloudflare 的域名 |
| **Worker 信箱（选这个）** | Worker 收 webhook、验签，存进一个 Durable Object；daemon 主动连过去取 | 多一个要部署的云端组件 |

## 决定

- **每个使用者部署自己的 Worker**，用自己的 Cloudflare 账号（免费版就够，Durable Object 的 SQLite 后端在免费版可用），用自己 workspace 的 Linear app。sidekick 仓库只提供 Worker 代码和部署命令，**不做公共托管的 relay 和 app**：那样所有用户公司的 Linear 事件都会经过维护者的账号，维护者还要保管所有人的 app 密钥。
- **Worker 不放任何 Linear 凭证。** 它只有 webhook 签名密钥、daemon 连接用的 relay token 和 workspace id。被攻破时，别人只能看到还没取走的编号，动不了 Linear。代价：电脑睡着时没人在 10 秒内应答，session 显示无响应。只有使用者能给自己的 app 派活（别人派的会被婉拒），所以这个状态只有他看得到。
- **信箱只存编号，不存正文。** 存 action、session id、issue id、发起人 id、评论 id、追问的 activity id、signal、收到时间。`promptContext`、`previousComments`、`guidance`、issue 和评论正文、追问原文都不存。两个原因：
  1. Durable Object 删掉的数据 30 天内还能用时间点恢复找回来，正文只能一开始就不进去。
  2. 电脑睡了几个小时，期间 issue 可能改过、派活可能撤了。daemon 拿到编号后回 Linear 读当前状态再动手，不按过时的内容办事。
- **daemon 主动往外连**（WebSocket），Mac 不开任何入站端口。
- **「别人 @ 我本人」不走 Worker**，用 personal API key 读 Linear 的通知收件箱。Linear 不会把普通人的通知推给 app；想推送，就得订阅整个 workspace 的评论再挑出 @ 使用者的，等于全公司的评论都流经个人的 Cloudflare，只为把一分钟的延迟缩到几秒，不值得。收件箱本身就是 Linear 存着的，电脑睡着不会丢。

## 从 Axis 借鉴的

1. **webhook 的内容只当展示。** 执行前拿 token 回 Linear 读 issue、activity、评论，指令只认读回来的。和「信箱只存编号」是同一个原则。
2. **谁能派活可配置。** Axis 要求是绑定 team 的成员；sidekick 默认只认使用者本人，profile 里可以加人。
3. **Linear team 对应本地项目。** 在哪个目录干活只看本地配置，Linear 发来的内容改不了。
4. **开工前同步 issue 状态**，也是 Linear 的最佳实践：issue 不在 started / completed / canceled 时，转到 team 的第一个 started 状态。

另外加一条：sidekick 派的 T3 会话在跑时阻止空闲睡眠。它补的是信箱管不到的情况：活干到一半，电脑因为空闲睡着了。

## Phase 5.0 实测（2026-12-18）

relay 部署在使用者自己的 Cloudflare 账号（workers.dev 子域），Linear app 建在公司 workspace，只在本 workspace 可见，webhook 只勾 Agent session events。用 `scripts/linear-probe.ts` 收事件、发 activity。

1. **client credentials 就够。** 用它换的 token（scope 回来是 `app:assignable app:mentionable read write`，30 天，不带 refresh token）换到之后，app 用户就出现在 workspace 里，能被派活，也能被 @，不用走 `actor=app` 的浏览器授权安装。daemon 在 token 过期前用 client id / secret 重新换一个即可。
2. **scope 用这四个**：`read`、`write`、`app:assignable`、`app:mentionable`。`write` 少不了，开工时要改 issue 的状态（`issueUpdate`），所以没去试去掉它之后还能不能发 activity。
3. **载荷里有要用的字段。**
   - 直接派活：`created`，带 `agentSession.creatorId`、`issueId`，以及第一条 prompt 的 `agentActivity.id` / `userId`；`commentId` 为空。
   - 评论里 @：同样是 `created`，多一个 `commentId`（那条评论），第一条 prompt 就是评论正文。
   - 停止：`prompted`，`agentActivity.signal = "stop"`，session 状态变 `stopping`；agent 发一条 `response` 后转成 `complete`。
   - 停止后再回复：`prompted`，signal 为空，session 回到 `pending`，还是同一个 session。
   - 派活后 Linear 自动把 delegate 设成 app，状态不变（实测停在 Backlog），转 started 要 agent 自己做。
4. **`Linear-Delivery` 变不变不重要。** 没造出重试来测。daemon 不按投递编号去重，改按 session id 加 activity id：每个 `created` 和 `prompted` 都带着那条 prompt 的 activity id，它在 Linear 里唯一且不变。投递编号只当信箱里的键。
5. **10 秒不是硬门槛。** 从派活到 relay 收到不到 1 秒，到 daemon 收到不到 1 秒，发出 `thought` 一共约 1.5 秒（直接派活 07:59:07.3 → 07:59:08.9；评论 @ 08:00:09.4 → 08:00:10.4）。追问后不回应，API 里的状态 40 多秒仍是 `pending`，没有单独的「无响应」状态。30 分钟后的状态和补发后能不能恢复，这次没测成：测到第 22 分钟时测试 issue 被删了（见 7），下一个测试 issue 再测。
6. **被 @ 的通知类型是 `issueCommentMention`**（评论里 @），从使用者收件箱里已有的 3 条读到。同一个收件箱里还有 `issueNewComment`、`issueAssignedToYou`、`issueStatusChanged`、`pullRequestReviewRequested`、`agentSessionUpdated`。issue 描述里 @ 的类型（文档里叫 `issueMention`）没遇到。
7. **删掉 issue，每个 session 都收到一条 stop。** 测试 issue 进回收站时（2026-12-18 08:22:23Z），它的两个 session 各来一条 `prompted`，signal 是 `stop`。之后这两个 session 都读不到了（`Entity not found: AgentSession`）。daemon 把这种 stop 记成 `skipped: session gone`，不回应：要回的 session 已经不存在了。
