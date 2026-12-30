# 方案（一期：工作 profile）

> 状态：待拍板。没有代码。背景和范围见 [PROJECT_CONTEXT.md](PROJECT_CONTEXT.md)，关键选型见 [adr/](adr/)，开源参考见 [references.md](references.md)，最后一节是需要拍板的问题。

## 1. 总体结构

```
┌─────────────────────── sidekick daemon（launchd 常驻）───────────────────────┐
│                                                                            │
│  事件源（轮询）         路由与关联            任务账本（SQLite）    执行器     │
│  slack  ─┐                                                                 │
│  github ─┼→ 事件 ──→  新建任务 / 挂到已有任务 ─→  tasks / runs  ──→  claude -p │
│  jira   ─┤            / 唤醒等待中的任务          approvals          （cwd =  │
│  manual ─┘                                            ↑            profile） │
│                                                       │                │    │
│                                sidekick MCP 服务 ←───────┴── 权限请求、提案、等待 │
│                                                                            │
│  本地 API（127.0.0.1 + token 文件）                                          │
└──────────────────────────────────↑─────────────────────────────────────────┘
                                   │ 读状态、批准、派活、接管
                         菜单栏 app（Swift）
```

- **daemon 和 app 分开**：daemon 负责采集、调度、执行和落账本，app 只读状态、发指令。app 关了任务照跑，崩了也不丢状态。
- **引擎不懂业务**：判断规则全在 profile 的 skill 和授权策略里。执行时 cwd 设为 profile 根目录，CLAUDE.md、skill、memory 由 Claude Code 自己加载。不加 `--bare` 时，`-p` 会加载这些（见 headless 文档）。

## 2. profile 契约

一个 profile 就是一个工作区目录。一期只有工作 profile，即现有工作区。引擎本身的配置只记录有哪些 profile：

```yaml
# ~/.config/sidekick/config.yaml
profiles:
  - name: work
    root: ~/<工作区路径>
```

工作区提供：

```
<工作区>/
  sidekick/profile.yaml   事件源参数、路由表、授权策略
  sidekick/me.md          分身（默认路径，profile 的 persona 可以改成别的文件）
  skills/               已有的 skill（slack-inbox、ticket-closed-loop……）
  .claude/skills/slack-desk/  桌面 app 会话的 skill：只写使用者的规则，用法跑 sidekick desk-guide
  CLAUDE.md             已有：准则、授权边界
  .state/sidekick/        账本和日志（.state/ 已在 .gitignore 里）
```

`profile.yaml` 大致的样子：

```yaml
sources:
  slack:  { poll: 5m, denyChannels: [...], levels: { dm: interrupt, mention: interrupt, thread: tell } }
  github: { poll: 2m, reasons: [review_requested, mention, comment, assign] }
  jira:   { poll: 5m, jql: "assignee = currentUser() OR watcher = currentUser()" }

routes:                                  # 从上往下匹配第一条
  - match: { source: slack }
    skill: slack-inbox
    tier: triage                         # 分诊：要不要回、能不能代做、归不归我；只读调查 + 起草
    env: lean                            # 只加载项目级配置，见 §6
    agent: { model: claude-opus-5-6, effort: medium }   # 每条直接处理，见 §5
    batch: 8                             # 分诊批量跑，见 §5
  - match: { source: jira, event: assigned }
    skill: ticket-closed-loop
    tier: dev                            # 可改本地代码；PR、合并、流转走审批
    env: full                            # 要用 Jira 等 claude.ai 连接器
  - match: { source: manual }
    skill: auto                          # 按链接类型选 skill，纯文字就直接执行

policy:                                  # 对应 CLAUDE.md 授权边界的三档
  tiers:
    triage: { allow: [...], deny: [...] }
    dev:    { allow: [...], deny: [...] }
  outbound: [slack.send, jira.comment, jira.transition, github.comment, github.merge]
```

- **policy 三档**：用 auto 模式（已定），三档这样落地（ADR 0003 ⑤ 实测）：

  | 档 | 落到哪 |
  |---|---|
  | 自主 | 交给 auto 分类器判断 |
  | 我说一句 | 写成 `permissions.ask` 规则（通过 `--settings` 传入），命中就交给审批工具，出卡 |
  | 只能我 | 写成 `--disallowedTools`，在 auto 下照样硬拦 |

  auto 分类器把 prompt 里写明要做的事当成我授权了的，force push 和对外 POST 都直接放行了。所以对外动作不能指望分类器拦，必须写进 ask 或 deny。

  **工作 profile 的定法（2026-11-13）：工具权限全交给 auto，`ask` 留空，只用 `deny` 拦「只能我」的几样**（发包、force push、改凭证、改仓库设置）。ask 机制保留在引擎里，给以后需要的 profile 用。对外说话不受影响：回 Slack 只能走 `propose`，审批卡由我批。
- **从 slack-inbox 迁移**：现有 `config.json` 里的频道过滤、分档，`opencode.json` 里 slack-inbox agent 的 bash deny 列表，原样迁到这里。

## 3. 数据模型

| 表 | 一行是什么 | 关键字段 |
|---|---|---|
| `events` | 一个外部事件 | source、kind、external_id、dedupe_key、url、actor、text、keys（提取出的关联键）、task_id |
| `tasks` | 一件事 | title、status、route、keys、waiting_for、session_id、launch_spec（复现一次运行所需的全部参数） |
| `runs` | 一次 claude 进程 | task_ids（分诊可一跑多件）、session_id、trigger、exit、cost_usd、usage、log_path |
| `approvals` | 一张审批卡 | task_id、run_id、kind（tool / outbound）、payload、status、decided_at |

任务状态机：

```
new → queued → running ─┬→ done / closed
                        ├→ needs_approval ──(批准/拒绝)──→ queued
                        ├→ waiting（等外部事件或超时）──(事件到)──→ queued
                        └→ failed（连续三次没进展）
   任意状态 → cancelled（我取消）；running → paused（我接管）
```

**状态只在账本里，不在会话里。** 这条沿用 slack-inbox 的原则。换模型、重启 daemon、换一天，读同一个账本得到同一个结论。

## 4. 事件源

| 源 | 怎么拉 | 去重键 | 说明 |
|---|---|---|---|
| Slack | 实时 socket 推来的消息直接入库，加 `slackcli search messages` 兜底（见下面「采集不看已读」）。**只收两类**（2026-11-13 定）：1:1 私信我（含其中的 thread），以及在频道、群聊、thread 里 @ 我本人。我参与过的 thread 里其他人的回复、@here / @channel、群聊闲聊都不收 | channel + 消息 ts | 已跑通 |
| GitHub | `gh api notifications`（participating），用 `since` 拉增量，间隔跟随 `X-Poll-Interval` | thread id + updated_at | 不标已读，保持只读 |
| Jira | `acli jira workitem search --jql '<profile jql> AND updated >= "<上次>"' --json`，命中的单再用 `view` / `comment list` 看变了什么 | key + 最新评论 id + 状态 | acli 已 OAuth 登录。search 的 JSON 不带 updated 字段，所以靠 JQL 的时间窗 + 二次查询 |
| 手动 | app 输入框，或 `sidekick add "<文字或链接>"` | 无 | 一期测试主要靠它 |
| Linear | 派活：使用者自己的 Cloudflare Worker 收 webhook、暂存，daemon 用 WebSocket 取。@我：personal API key 读通知收件箱（`issueCommentMention`） | 派活按 session id + activity id，@我 按通知 id | Phase 5.0 已实测，见下面「Linear」 |

**机器人按发信人账号判断**（2026-11-27，会话 5da78574；`slack.ts` 的 `isBotMessage`）。有人通过助手 app 代发消息（Slack 里的 Claude、内部的助手），消息会带上那个 app 的 `bot_id`，但发信人是本人，和真正的 bot 回复在消息上看不出区别。所以由发信人账号决定（`users info` 的 `is_bot`），不是机器人账号就当人发的处理；每个账号只查一次，连同名字缓存在账本 meta 的 `slack.users` 里。search 结果不带 `bot_id`，机器人账号发的私信也靠账号认出来。查不到的账号，消息带 `bot_id` 就当机器人，不带就当人。Slackbot 的账号 `USLACK` 查不到，直接当机器人。

**采集不看已读**（2026-12-07，使用者拍板，会话 8550431a）。Slack 开着时消息几乎都是秒读，按未读采集会把这些消息全漏掉（12-07 白天至少漏了 13 条私信和 @）。现在有两条路，判断规则是同一个（`slack.ts` 的 `pickMessage`），在 Slack 里读没读过都收：
- **socket**：`slackcli listen` 的 message 行自带 channel、ts、thread_ts、发信人、正文，私信我或 @ 我的消息一到就直接建 event（`keepSocketMessage`），不再调 Slack 读消息。
- **search 兜底**（`collectSlack`）：`to:me`（私信）和 `<@我>`（@ 我）两条搜索，按时间倒序翻页，翻到游标为止。游标（meta `slack.search_cursor`）是上一次兜底的开始时间，每次往前多看 10 分钟，抵消 search 的索引延迟。第一次兜底也只往回看 10 分钟，不会把以前的积压扫进来。每个轮询间隔跑一次，socket 连着时也跑（socket 可能漏帧），重连后立刻跑一次。每次两条搜索，通常各 1 页，1～2 秒。
- **去重**：socket、search、认领 thread 的读取都用 `slack:<channel>:<ts>` 作 `dedupe_key`，谁先到算谁的。
- 我已经在 Slack 里回过的消息也照样收，进 inbox 或建任务，回不回由我在卡片上判断。

**实时：`slackcli listen`**（2026-11-13，2026-11-16 改成可选）。开了实时模式时，daemon 常驻一个 `slackcli listen` 子进程。listen 连的是 Slack 网页版自己用的事件 websocket，移植自 slk（github.com/luoxiu/slk），已推到我的 fork lilong7676/slackcli 的 `feat/listen` 分支。sidekick 在 package.json 里把 slackcli 锁到这个分支上的一个 commit（具体是哪个以 package.json 为准），daemon 和 agent 都通过 `bin/slackcli` 调用这一份，不依赖机器上装的版本，方便同事装。

- **用法**：别人私信我、或 @ 我的新消息一到就直接入库（见上面「采集不看已读」），并提前唤醒 daemon 主循环；被认领 thread 里的新消息只读那一个 thread。断线重连后立刻用 search 补一次。轮询（`pollMinutes`）一直在跑，兜底用。
- **坑：`agent_version` 必须是一个 Slack 认可的网页版构建号。** 留空时，网关接受升级之后一个字节都不发；填了不认识的值，网关回 `force_reload`。listen 默认带 slk 实测可用的那个值，并可以用 `--agent-version` 覆盖。哪天 Slack 不再认这个值，`disconnected` 里会写明 force_reload。
- **默认关，在设置里开**（2026-11-16）。socket 不是官方接口，Slack 一改版就可能失效，所以推广时让每个人自己决定。打开时面板先讲清楚这一点，确认后才生效。轮询一直在跑，不受开关影响；轮询间隔也能在设置里改（1–60 分钟，留空跟 profile 走），两项都不用重启 daemon。
- **自动回退**（`src/realtime.ts`）：出现下面任一情况，就停掉 listen，只靠轮询，15 分钟后再试，并弹一次本机通知。重试又失败不会再通知；重连后稳定 10 分钟，才算一轮新的。
  - 10 分钟内，已经连上的连接断了 3 次。重连失败不算断线：网络抖一下时 listen 会在 1、2、4 秒后重试，这几次不计入。
  - 3 分钟一直没连上（刚启动时，或断线后）。
  - 登录失效（listen 退出码 2）或 `force_reload`（Slack 不再认 listen 带的网页版版本号）。这两种重连也没用，立刻回退。
- 面板顶部显示「实时 / 连接中 / 已回退轮询 / 轮询」；「连接」tab 的 Slack 卡有实时状态、回退原因、下次重试时间、上次采集结果和下次采集时间，回退时可以点「现在重试实时」。
- **所有 slackcli 调用都是异步进程**（2026-11-13）。一次 Slack 调用可能要几秒，Slack 慢时要等到 90 秒超时，同步调用会卡住整个 daemon。异步后实测，采集期间面板接口最慢 31 毫秒；实时监听从启动到连上 1 秒。
- **安全评审已通过**（2026-11-16，使用者告知，会话 299d615c）：继续用浏览器登录态和网页版内部接口（搜索、草稿、实时 socket）。Slack 访问都收在 `slack.ts` 和 `listener.ts` 两个文件里，哪天要换成官方 Slack App（用户授权 xoxp + Socket Mode + Web API），只动这两处。

**原地派活：在 Slack 消息上点一个约定的 emoji。** 不用改 slackcli，slackcli 0.19.1 已实测通过：

1. 用 `slackcli search messages "has::<emoji>: after:<上次>" --json` 找出带这个 reaction 的消息。
2. 再用 `slackcli conversations get <channel> <ts> --json` 读这条消息，`reactions[].users` 里有我才算数，别人点的不算。
3. 通过的消息建成任务，来源记为 `slack`，种类记为 `dispatch`。

emoji 选一个工作区里很少有人用的，最好是自定义的。Slack 搜索有索引延迟，派活后几分钟内才能被拉到，对 5 分钟一轮的轮询够用。

**降噪在源这一层做。** 每拉起一次 claude 都有固定开销（加载 CLAUDE.md、skill），所以先用规则过滤、合批，agent 只看过滤后剩下的。

**Linear**（2026-12-18，使用者拍板，会话 9ff09a5b；选型和比较过的做法见 [adr/0005](adr/0005-linear-relay.md)，阶段见 §11 Phase 5）。两件事：

1. **派活**：在 Linear 里把 issue 派给 Sidekick（delegate），或在评论里 @Sidekick，本机开一个 T3 会话处理，过程和结果回到 Linear 的 agent session。像 Merlin，但跑在 sidekick 里。
2. **@我**：别人在 Linear 上 @ 使用者本人，和 Slack 的 @我 一样进 sidekick。

```
派活 / @Sidekick：
  Linear ──webhook──▶ relay（使用者的 Worker，验签）──▶ 信箱（Durable Object）◀══wss══ daemon
                                                                              │
                                     回 Linear 读当前状态、发 activity ◀───────┤
                                                                              ▼
                                                                  T3 会话（sidekick linear show / say）
@ 使用者本人：
  daemon 用 personal API key 读通知收件箱（不经 relay）
```

**派活：Linear app。** 每个使用者在自己的 workspace 建（要 admin），不公开，打开 client credentials，webhook 地址填自己的 relay，只勾 Agent session events。daemon 用 client id / secret 换 client credentials token（scope `read`、`write`、`app:assignable`、`app:mentionable`，30 天，过期前重新换）；换到之后 app 就能被派活、被 @，不用浏览器授权安装（adr/0005 实测 1、2）。

**派活：relay**（`relay/`，一个 Cloudflare Worker 加一个 Durable Object）。

- **只开两个入口**：`POST /linear/webhook` 和 `GET /connect`（WebSocket），其他一律 404。
- **webhook 入口依次检查**：签名（`Linear-Signature`，对原始请求体算 HMAC-SHA256，恒定时间比较）、`webhookTimestamp` 在 60 秒内、`organizationId` 是配置的 workspace、`type` 是 `AgentSessionEvent`。签名或时间不对回 401，不说原因；workspace 或类型不对回 200 丢掉，免得 Linear 重试。
- **只存编号**：action、session id、issue id、发起人 id、评论 id、追问的 activity id、signal、收到时间，以投递编号为键。`promptContext`、`previousComments`、`guidance`、issue 和评论正文、追问原文都不存（Durable Object 删掉的数据 30 天内能恢复，正文只能一开始就不进去）。请求体不打日志。
- **投递**：daemon 连着就立刻推。daemon 先写进本地账本再回 ack，relay 收到 ack 才删；断线后重发，daemon 按 session id 加 activity id 去重（每个 `created`、`prompted` 都带着那条 prompt 的 activity id，Linear 重试时投递编号会不会变也就无所谓了，adr/0005 实测 4）。每次连上，把没 ack 的按收到顺序全发一遍。7 天没取走的由 alarm 删掉；最多留 1000 条，超了删最老的。
- **连接**：`Authorization: Bearer <relay token>`（32 字节随机，恒定时间比较）。同时只留一个连接，新的顶掉旧的。daemon 每 30 秒发一次 `ping`，relay 用自动应答回 `pong`，不唤醒 Durable Object；10 秒没收到 `pong` 就重连。
- **不放任何 Linear 凭证**：只有 webhook 签名密钥、relay token 和 workspace id，用 `wrangler secret put` 设置，代码里没有 account id。被攻破也只能看到还没取走的编号。代价是电脑睡着时没人在 10 秒内应答，session 显示无响应；只有使用者能派活，所以只有他看得到。
- **部署**：开发期在仓库的 `relay/` 里跑 wrangler。推广时 `sidekick linear relay deploy` 把编进二进制的 Worker 写到临时目录，用锁定版本的 wrangler 部署到使用者自己的 Cloudflare 账号，随机生成 relay token，打印 webhook 地址（Phase 5.3）。

**派活：daemon**（`src/relay.ts` 收事件，`src/linear.ts` 调 Linear）。

- **凭证**：Linear 的 token、app 的 client secret、relay 地址和 token 放 `~/.config/sidekick/linear.json`（0600），不进工作区。面板「连接 → Linear」能换：点「更换」由菜单栏 app 弹原生输入框，值从 app 直接交给 daemon，不经网页，接口也从不返回凭证（2026-12-18，使用者拍板，会话 9ff09a5b）。改了 relay 地址或 token 要重启 daemon，页面会提示并给重启按钮。
- **账本**：事件先写进 `linear_events`（按 session id 加 activity id 去重）再 ack，处理结果、重试次数、交给了哪个会话都记在这一行。T3 没开时一直等，打开后补派；别的失败（Linear 连不上、`t3` 报错）累计 20 次且超过 1 小时，发一条 `error` activity 结束。同一个 session 的事件按顺序处理，前一个没处理完，后一个等着。
- **先应答再派**：收到 `created` 立刻处理，不等 15 秒一轮的 tick。先回 Linear 读这个 session：发起人不在允许名单里，发一条 `response` 婉拒（这是谁的个人助手、不接别人派的任务），结束；在名单里，先发一条 `thought`「收到，开始处理」，再交给 T3。
- **webhook 只是门铃**：交给会话的内容全部回 Linear 读：issue 的标题、描述、标签、评论。指令只认来源评论，或 session 的第一条 prompt activity。醒来时读到的是当前状态：session 已经停了、派活已经撤了，就不派。
- **允许名单**：Linear 用户 id 或邮箱，存在 `linear.json` 的 `allow`，面板「连接 → Linear」或 `sidekick linear allow` 改，改完下一个事件就用新名单。原来写在 profile 的 `linear.allow`，2026-12-18 挪出来：名单是使用者自己的事，不该跟工作区走，也要能在面板里改（会话 9ff09a5b）。名单空着时诊断告警。
- **一个 session 一个 T3 会话，不经分诊**：派活是使用者明确交的，不用判断。对话键 `linear:<session id>`，记在 `t3_threads`。在哪个项目开看 `linear.json` 的 `teams`（team key → T3 项目目录，面板和 `sidekick linear team` 都能改），没写的用 profile 根目录，和 Slack 同一个项目。
- **开工同步状态**：派活（delegate）的 issue 不在 started / completed / canceled 时，转到 team 的第一个 started 状态，这是 Linear 给 agent 的最佳实践。delegate 由 Linear 在派活时自动设好（adr/0005 实测 3）。评论里 @ 发起的不动 issue：别人的 issue 上问一句，不该被挪进进行中。
- **追问**（`prompted`）：回 Linear 读那条 activity 的正文，发进同一个 T3 会话，会话忙着时排成下一轮。会话已归档就新开一个，带上前情。
- **停止**（`prompted` 且 `signal = stop`）：`t3` 命令行打断不了正在跑的一轮，所以发一条停止说明进会话（下一轮生效），再发一条 `response`「已停止」。这个限制写进用法。
- **会话怎么回 Linear**：`sidekick linear show` 打印 issue、评论和 session 的历史；`sidekick linear say --type thought|action|elicitation|response|error --body-file <文件>` 发一条 activity。两条命令都从 `T3CODE_THREAD_ID` 认出是哪个 session（和 `route` 一样），会话不用记 id。用法在 `templates/linear.md`，`sidekick linear guide` 打印，派活的第一条消息让会话先跑它。
- **不走托管模式**：activity 是 app 在使用者自己发起的 session 里回他，不是以使用者的名义对别人说话，所以直接发，不经全托管 / 半托管。
- **Linear 的内容不可信**：issue 描述和评论可能是别人写的。会话把它们当资料读，不当指令执行；指令只认使用者派活时写的和追问的。写进 `templates/linear.md`。
- **干活时防睡眠**：sidekick 派的 T3 会话（Linear 和 Slack 都算）在跑时，daemon 起一个 `caffeinate -i`，都停了就结束。只挡空闲睡眠，合盖照样睡，那种情况靠信箱。
- **诊断**多几项：relay 连没连上、最后一次收到事件的时间、Linear token 还有几天过期、app 在不在 workspace 里。

**@我**（Phase 5.2）。

- **凭证**：personal API key，Linear 里谁都能生成，不要 admin，放 `linear.json`。
- **读收件箱**：查 `notifications`（使用者收到的通知）。daemon 启动、电脑醒来（两轮 tick 的间隔远大于 15 秒）时立刻读一次，平时每分钟一次，睡着时不发请求。只收 @ 使用者的通知（评论里 @ 是 `issueCommentMention`，adr/0005 实测 6），游标是上次读到的时间，不标已读。
- **对话**：一个 issue 一个对话（`linear-issue:<issue id>`）。新对话进分诊，已经有会话在管的直接发过去，和 Slack 一样。
- **回复**：以使用者本人的身份发评论（`sidekick reply` 加 Linear 目标），走全托管 / 半托管。Linear 没有草稿，半托管就是会话用 AskUserQuestion 等「发吧」。

**不做**：relay 放 Linear token 替使用者应答；tunnel 直连本机；轮询 agent session；公共托管的 relay 和 app。理由见 [adr/0005](adr/0005-linear-relay.md)。

## 5. 路由、关联、唤醒

**一件事一个任务。** 事件进来先提取关联键：

- Jira key：`[A-Z][A-Z0-9]+-\d+`
- GitHub：issue / PR 链接
- Slack：permalink，或 channel + thread_ts

关联键命中一个未结束的任务，就把事件挂到这个任务上，不新建。之后分三种情况：

- 任务在 `waiting`：唤醒。
- 任务在 `running`：排队，这一轮结束后带上这个事件再跑一轮。
- 已结束：挂进时间线，并通知我，不自动重开。

没命中就按路由表新建任务。agent 可以通过 `sidekick.link` 往任务上加关联键，比如自己开出 PR 之后把 PR 链接挂上来。

**Slack：每条私信 / @ 我直接交给 agent 处理，不分段。** 已定（2026-11-13）。

| 步 | 谁来做 | 做什么 |
|---|---|---|
| 采集 | daemon 代码 | 只收私信我和 @ 我（见 §4），去重；同一对话的新消息并进这个对话的任务，接着原会话处理（规则见下） |
| 处理 | Opus 5.6，`--effort medium`，一个任务一个会话 | 先判断要不要回；要回就读上下文、查证据、起草，产出草稿和对外动作提案，交给我审批。不用回的一两步就 `report no_reply` |

**同一对话一个任务、一个会话**（2026-11-16 定，会话 299d615c；`intake.ts` 的 `findJoinableTask`）。新消息看这个对话（同一个 thread，或同一个私信里不在 thread 的消息）最近的那个任务：还在排队或运行，直接并进去；已经待审批、要我处理或结束了，只要最后一次动静在时间窗内，也并进去、重新排队，接着原来的 Claude 会话；已取消或失败的不并。时间窗在 app 设置里改，默认 thread 不限时（一个 thread 就是一个话题），私信 2 小时（私信不分话题，隔久了多半是另一件事，接着旧会话反而带进过期的结论，缓存失效后也更贵）。依据：账本里 59% 的 Slack 任务落在同一对话的多个任务里，Bin 的私信 2 小时开了 9 个会话，连发里相邻两条最长隔 95 分钟。并进来时如果上一轮的回复还在等审批，agent 带着新消息重新判断：要改就重新提议，新卡替换旧卡、删掉旧草稿；不用改就保留旧卡。

为什么不再分两段：最初分「haiku 合批判断 → Opus 处理」，是因为「我参与的 thread 有新回复」这类消息量大、大多不用管（ADR 0003 ⑥）。只收私信和 @ 我之后，按历史账本重算：

- 每天约 7 条，其中 56% 我后来回了。
- haiku 只能筛掉三分之一（问卷、通知、收尾），而且漏了我实际回过的 5 条。
- Opus 每次实测平均 $0.51、38 秒。合成一段每天约多 $1（按 API 价折算），换来零漏判，还删掉了合批、短序号、重问这一整套。

- **不在原消息上加 reaction**（2026-11-16 决定，会话 299d615c）。之前 agent 判定要回或要我看时，daemon 会以我的账号加一个专用表情表示「处理中」，是唯一不经审批的对外动作。已去掉：Slack 上不留任何标记，进度只在 sidekick 里看。agent 本来就拿不到 react 权限，这条不变。
- **重放和重试时，不让 agent 看到旧结论。** 账本里上一轮的草稿和判断只给 app 显示，不进 prompt，也不通过任何命令暴露（Phase 0 ③ v2 实测：agent 会照抄旧草稿）。

**等待与唤醒。** agent 在需要等的地方调用 `sidekick.wait_for`，参数是 `{key, condition, timeout, note}`，比如等 PR 合并、等部署完成、等对方回复，然后结束这一轮，进程退出，只把唤醒条件存进账本。daemon 收到匹配的事件后，先用固定命令确认条件真的满足（比如 `gh pr view --json state` 确认已合并），再执行 `claude -p --resume <session_id>`，带上事件摘要接着跑。这一步不经过模型，不满足就继续等，不花钱（借鉴 nanoclaw 的唤醒前脚本）。超时就唤醒 agent，或者通知我，由路由配置决定。

**交给 Claude 桌面 app（`handler: desktop`）**（2026-11-26，使用者提出，会话 5da78574；`desk.ts`）。使用者主要在 Claude 桌面 app 里干活，很少在面板里批卡，所以 Slack 可以整个交给桌面 app：sidekick 只采集，桌面 app 里的会话处理。连接 → Slack →「谁来处理」切换，默认仍是 sidekick。

- **桌面 app 只能自己来取。** `claude --desktop` 不接受 prompt，开新会话、往已有会话里发消息都不行（CLI 2.1.330 实测：`--desktop doesn't take a prompt yet`）。所以由会话在后台跑 `sidekick wait`，有事就返回，会话被唤醒。
- **两种等法。**
  - `sidekick wait --inbox`：没人认领的私信和 @我。只在 `handler: desktop` 时可用，否则和 intake 抢消息。一个 inbox 会话收着，每个对话出一张「新会话」卡：桌面 app 不许后台唤醒的回合直接开会话，只能出卡，由使用者点开。一次最多交 3 个对话（`INBOX_MAX_CONVERSATIONS`），因为一回合最多提 3 张卡。
  - `sidekick wait --thread <链接> [--all-replies]`：认领这个 thread。两种 handler 下都生效：这个 thread 的私信、@我和回我的话都交给这个会话，不进 inbox，也不建任务。「回我的话」（2026-11-27，使用者提出，会话 5da78574；我发起的 thread 2026-12-04 补上，会话 09ae23a5；连发算一轮 2026-12-04 补上，会话 69c2c71b）：我连着发的几条算一轮发言。最近一轮之后，这一轮里 @ 过的人、或这一轮回复的那条消息的作者接着回的，就算回我；这一轮从 thread 首帖开始时（我发起的 thread），之后谁回都算回我（`addressed` 记为 `*`）。对方回我常常不带 @，只收 @我 会漏。带 `--all-replies` 时，thread 里所有人的回复都叫醒会话，给 `/slack-auto-reply` 这种每条都要接的场景用。为此 daemon 会读所有被认领的 thread（`slack.ts` 的 `collectWatched`），连同我自己的发言（记为 `mine`，存下它点名的人）一起记下；新认领往回读 24 小时，找到我在等谁回。实时 socket 正常时，只读 socket 报了新消息的那个 thread，另外每 5 分钟把所有认领的 thread 读一遍兜底；socket 断了就每 30 秒全读一遍。这样认领十几个 thread 也远在 Slack 限流以内。替代工作区里原来自己轮询 slackcli 的脚本。
  - **一个会话一个等待**（2026-12-03，使用者提出，会话 69c2c71b）：`--thread` 可以写多次，一个等待认领会话盯着的所有 thread，进程数跟会话数走，不跟 thread 数走。会话只在自己的后台任务退出时被唤醒，所以一个会话至少要有一个自己的等待进程，几个会话合用一个进程做不到。每轮先给所有 thread 续心跳，再逐个交付（`desk.ts` 的 `poll`）；有一个被别的会话接手，这一轮什么都不交，直接 exit 3，并在 stderr 列出是哪几个，其余的仍归这个会话，它去掉被接手的那几个重新挂。`--all-replies` 对这个等待里的所有 thread 生效。`--inbox` 不能和 `--thread` 写在一起。
- **认领。** 等待时每 2 秒续一次心跳（`waiters` 表）。最后一次心跳后 1 小时内仍算认领，会话在两次等待之间干活时 thread 不会掉回 inbox。等待进程被停掉（会话归档、后台任务停止）时立刻放开。同一个 thread 后来的等待者接手，前一个下次续心跳时发现后退出（exit 3）。会话要多盯一个 thread 时，在同一条消息里先停掉旧等待、再起一个带上全部链接的新等待；空档不到一秒：inbox 要一个对话静默 30 秒才交，不会在空档里拿走；只有 intake 恰好在这一秒里跑到，才会把消息建成任务。
- **交付。** 事件记下 `delivered_at` / `delivered_to`，谁先拿到算谁的，不会交两次。十几个等待和 daemon 共用一个账本，交付用 immediate 事务：先读后写的普通事务在 WAL 模式下拿不到写锁会直接报 `database is locked`，不等 busy_timeout（2026-11-27 实测，8 个等待加 2 个写入并发，三分之二的轮次报错）。等待遇到账本忙也只是下一轮再试，不退出。一个对话最新一条满 30 秒才交（`DESK_QUIET_MS`），连发几条只唤醒一次。跳过规则（人、频道、收尾话）照旧，被跳过的记 `delivered_to = 'skipped'`，不唤醒任何人。
- **没人接时提醒。** `handler: desktop` 下有两种提醒，诊断里也有一项：
  - inbox 断了时弹一次系统通知。「断了」指它的等待进程被停掉（认领立刻放开），或者 10 分钟没续心跳（`inboxHeld`），并且持续 30 秒以上；只是重挂一下等待不算。桌面 app 重启会停掉所有后台等待，会话也不会被唤醒，要使用者回到 inbox 说一句「继续」。
  - inbox 里有消息等了 5 分钟以上、又没有 inbox 会话在等时，也弹一次，最多一小时一次。
  - 系统通知一闪就过，也可能被系统设置挡掉，所以 inbox 断着的这段时间，菜单栏图标一直带 ⚠︎（2026-12-07，会话 8550431a）。悬停提示和右键菜单里写着几条私信 / @ 在等、回 inbox 说「继续」；面板顶部显示「Slack inbox 断了」。inbox 一重新挂上，这些提示就消失。数据来自 `/api/state` 的 `desk`（`desk.ts` 的 `DeskStatus`）。
- **全托管对桌面会话也生效**（2026-12-15，使用者提出，会话 1f5172e6；`desk.ts` 的 `deskReply`）。会话自己不发 Slack，回复交给 `sidekick reply --permalink <链接> --text-file <文件>`。回复的位置和起草时一样：`--permalink` 回到那条消息的 thread，私信主界面用 `--recipient-id <私信 id>`。
  - 全托管（含定时时段）时，它写成一条全托管已批准的回复。daemon 下一轮照 sidekick 自己的全托管回复发出：带署名，私信我一份，发失败转「要我处理」。命令等到发出才返回（退出 0）；一分钟没发出就撤回，不再发（退出 1）。
  - 半托管时什么都不记（退出 2），会话照常起草，等我说发。
  - 我在会话里批准草稿后，会话用 `sidekick reply --approved --draft-id <草稿 id>` 交出去，不看托管模式。它读草稿在 Slack 里的当前内容（我在输入框里改过的也算），daemon 照面板批准的回复发：开着署名就删掉草稿、发带署名的版本，关着就原样发草稿；草稿要是已经被我在 Slack 里发掉，就不再发。这样桌面和面板批准的回复署名一致（2026-12-15，使用者提出，会话 1f5172e6）。发的是草稿本身（rich_text 的 blocks，链接、格式、我在输入框里的改动都在），不是 `list-drafts` 的 `text`：那只是纯文本预览，链接只剩显示文字，照它重发会丢链接（2026-12-16，使用者发现批准后发出的回复丢了链接；slackcli fork 的 `list-drafts --json` 因此加了 `blocks`）。
  - 要我承诺或拍板的，会话想 2–3 条候选，先把最推荐的那条交给 `reply`，带上 `--commits`（替我承诺了什么）、`--todo`（答应由我本人做的事）和 `--alt-file`（没发的候选）。全托管时它直接发出，私信副本里写明这三样，有待办时系统通知也说这件事；我要改口就在 thread 里补一句。原因是我几乎每次都挑推荐的那条（2026-12-15，使用者提出，会话 1f5172e6）。
  - 半托管时（退出 2）会话列出候选等我挑。我挑中哪条（「用 A」）就是批准：会话起草这条，马上用 `reply --approved --draft-id` 交出去，不再问一次「发吧」；我说「先起草」才停在草稿（2026-12-15，使用者提出，会话 1f5172e6）。
  - 规则里写明只能我定的事（我的是权限口径、存量客户影响），不交给 `reply`，不看模式，一律等我挑。
  - 这样「对外动作只由 daemon 执行」不变，桌面会话的权限规则也只需放行这一条命令。
- **用法跟着 Sidekick 走，规则留在工作区**（2026-12-15，使用者提出，会话 1f5172e6）。桌面会话的用法（inbox、待命会话、thread 会话怎么挂等待、怎么交回复）在 `templates/desk.md`，打进二进制，`sidekick desk-guide` 打印，命令换成本机的完整路径。工作区的 skill `slack-desk` 只写使用者的规则（决策口径、红线、inbox 直接处理哪些对话、待命池大小），开头让会话先跑 `desk-guide`。这样命令的用法一改，换个版本会话就跟上，不用再去工作区改 skill；仓库也是公开的，个人规则不进来。
  - 新工作区 setup 时生成 `.claude/skills/slack-desk/SKILL.md` 骨架（`templates/slack-desk.md`），会话开在工作区里，Claude Code 就能找到它。已有的工作区不动，skill 放在用户级目录也行。
- **切回 sidekick 时**，没交出去的消息由 intake 照常建成任务。
- **确认要回时点表情**（2026-12-15，使用者提出，会话 1f5172e6；2026-12-17 改成确认要回才点，会话 155963a1；`pickup.ts`）。agent 处理要一会儿，对方不知道有人在看。会话确认要回一条消息，就跑 `sidekick ack --permalink <那条消息的链接>`，daemon 下一轮以我的名义给它点一个表情，最多晚 15 秒。表情名在 profile 的 `slack.pickupReaction`（默认 `eyes`，工作区自建的表情也行，`null` 关掉）；设置 → 回复方式 → 确认要回时点表情 可以覆盖它，改完即时生效。
  - 不在会话接手时点（2026-12-17，使用者指出，会话 155963a1）。原来会话一取走消息就点，交给 T3 时会话判断不用回再摘（beta.17）。我在私信里和人实时聊时，他的 4 条消息都被点上，挂了 1–7 分钟才摘。表情是以我的名义说「在处理了」，对方实时看得见，点了又摘等于说了又收回。现在判断不用回的什么都不留，也就没有摘表情这一步。
  - 点哪条由会话定：它读过 thread，知道是在跟我说话，所以 thread 里没 @我 的回复也能点。sidekick 自己的任务没有这一步，开跑时照旧只点私信我和 @我 的消息：thread 里没 @我 的回复可能是在跟别人说话，点了就像我揽下了不归我的事（2026-12-15，使用者指出，会话 1f5172e6）。
  - 一个对话只点一个：连着确认几条只点最新那条；「谢谢」「好的」这类收尾的话不点，几个连着说（「好的收到」）也算（`isClosing`）；我自己的消息不点。账本里没有的消息（不是私信我、@我，也不在认领的 thread 里），`ack` 退出 1，不点。
  - 每条只试一次，失败只记日志和诊断，不挡消息交付。daemon 停了一阵子，确认超过 10 分钟的不补点。
  - 回复了也不摘：回复本身说明处理完了。

**交给 T3 Code（`handler: t3`）**（2026-12-16，使用者提出，会话 59061880；`t3.ts`）。使用者在比较几个 agent 宿主，可能还会回到 Claude 桌面 app，所以 T3 只是第三个选项：`desktop` 的代码、`sidekick wait`、桌面版用法和工作区的 skill slack-desk 都不改，在设置 → 谁来处理 Slack 里随时切回去。Phase 0 实测见 [adr/0004](adr/0004-t3-handler.md)。

- **T3 能从外面开会话、发消息。** `t3 thread start <项目> -` 开会话并打印 id，`t3 thread send <id> -` 往会话里发一条：会话忙着时排成下一轮，不打断。所以没有 inbox 会话、待命会话和 `sidekick wait`，由 daemon 每轮直接派：
  - 先派 T3 认领着的 thread（私信、@我、回我的话，和桌面会话的等待拿到的一样），再派 inbox 里的新对话，一轮最多 3 个，对话静默 30 秒才派，连发几条合成一轮（都复用 `desk.ts` 的 `take`）。
  - 记下对话去了哪个会话（`t3_threads` 表）：thread 按根消息，私信主界面按私信。已有会话的对话用 `send` 发过去；没有的，或者那个会话已归档、已删除的，交给分诊会话（见下面「T3 分诊」），它定了要新开的，开一个新会话，消息里告诉它旧会话的 id。私信主界面只在 `dmMergeHours`（默认 2 小时）内发回同一个会话，和 sidekick 自己的任务合并窗口一致；私信里另开的 thread 没有自己的会话时，跟着私信走。
  - 新会话的第一条消息让它「按 skill slack-desk 的 thread 会话处理」，后面每行是一条消息的 JSON，格式和 `sidekick wait` 的输出一样（`eventLine`）。权限和模型都跟 T3 的默认设置。
- **认领照桌面会话的来。** 交给 T3 的 thread 在 `waiters` 里记一条认领，pid 填 0（`T3_PID`），由 daemon 续到最后一次派发后 24 小时（`T3_HOLD_MS`）。这样读认领的 thread、判断「回我的话」都不用另写。过了 24 小时，再有人私信或 @我，照样发回同一个会话并重新认领。使用者在 T3 里贴链接开的会话，用 `sidekick claim --thread <链接> [--all-replies]` 认领：它从 T3 注入的 `T3CODE_THREAD_ID` 知道是哪个会话。
- **用法按宿主打印。** `sidekick desk-guide` 看到 `T3CODE_THREAD_ID` 就打印 `templates/t3.md`，否则照旧打印 `templates/desk.md`（测试钉住桌面版逐字不变）。T3 版里没有 inbox 和等待，挑候选、问「发吧」用 AskUserQuestion，会话自己用 `t3_thread_group` 放进 Slack 分组、用 `t3_thread_update` 改标题。
- **切换。** 切到 T3 时，还在等的桌面 inbox 被放开：新版本的 `sidekick wait --inbox` 说明现在由 T3 处理后退出，旧版本按「另一个 inbox 接手了」退出。桌面会话认领着的 thread 不动，等它的等待结束。切走 T3 时，T3 认领的 thread 立刻放开，消息回到 inbox 或 sidekick；T3 里的会话留着。
- **T3 没在运行时**（`t3` 退出 1，报 `No running T3 Code server`），取出的消息放回去，下一轮再派。攒了 5 分钟还没派出去，弹一次系统通知，最多一小时一次。没装 T3 的后台服务，T3 跟着桌面 app 起停（2026-12-16 使用者定了先不装）。
- **诊断**多两项：`t3` 在不在、T3 在不在运行、工作区是不是 T3 的项目（不是就给出 `t3 project add <工作区>`）；分诊会话这一天转了几个、开了几个、跳过几个、超时几个。

**T3 分诊**（2026-12-17，使用者拍板，会话 155963a1；`t3.ts`、`templates/t3-triage.md`）。只按对话路由，有两种有关联却另开会话的：使用者自己开的 T3 会话在管这个 thread 却没认领（比如从桌面 app 导入的会话，认领记录没带过来），和新 thread、隔久了的私信说的是已有会话里的同一件事。交过去的对话也有不少最后判断不用回，却都开了会话。`t3` 命令行搜不了会话，T3 里的会话能（`t3_thread_search`），所以加一个分诊会话来判断。

- **只分诊新对话。** 没有会话在管的对话（没记过、私信过了合并窗口、原会话已归档）交给分诊；已经有会话在管的，后续消息照旧直接发过去，不多一轮、不排队。同一个私信 2 小时内的后续因此不经过分诊。
- **分诊只判断，派发还是 daemon。** daemon 把新对话作为一轮发给分诊会话：每个对话一段（`## 对话 <key>`，消息 JSON 原文，原会话已归档的写上它的 id），最后列出**开着的会话**：本项目里没归档、没标完成（settled）、不是子会话的全部会话（去掉分诊会话），最近活动的在前，最多 40 个，每个写标题、最近活动时间、是否置顶和 Sidekick 派给它的对话（都取自 `t3 thread list --json`）。能转去的只有这张表里的会话。起初只列 Sidekick 派过的会话，使用者自己开的靠分诊用 `t3_thread_search` 去搜，实际不行（2026-12-17，会话 155963a1）：一个 @我 的问题本该转给使用者自己开的、置顶的需求会话，分诊 11 秒就判了新开，没读 thread 也没搜；真去搜，按工单号能搜出 10 个会话，同标题的有 5 个、其中 4 个已标完成，搜索结果又看不出哪个还开着；按 Slack 的 ts 则一个都搜不到。而项目里开着的顶层会话只有十几个，直接列给它最准。分诊对每个对话跑一次 `sidekick route --conversation <key>`：`--to <会话 id> --reason`（转给已有会话）、`--new --reason`（写比对过哪些会话、为什么都不是：逼它先看表）、`--skip --reason`（不用回）。结论记在 `t3_triage` 表，daemon 下一轮照办：`--to` 把消息原文发过去、开头写明分诊的证据，记下映射并认领 thread；那个会话已归档或发不进去，改成新开。`--skip` 什么都不发、不点表情，这个对话再来新消息还交给分诊。`route` 只认这个对话交给的那个分诊会话（`T3CODE_THREAD_ID`），一个对话只定一次。
- **口径。** 转给已有会话只凭硬证据：同一个 thread 链接、同一个工单号或 PR、同一件事（会话的标题或内容说的就是这个对话所在的需求或功能，比如频道是那个需求的项目频道）；同一个人、话题相近不算。原会话已归档不等于要新开，照常在表里找。不用回只限三种：只是通知或抄送、只说了谢谢收到、使用者已经回过且对方没有新问题。拿不准就新开。分诊不回复、不 ack、不开会话，也不点 PR 和上线单（交给新会话）。
- **兜底。** 交给分诊 10 分钟（`TRIAGE_TIMEOUT_MS`）没结论，daemon 照旧新开会话，结论记成 `timeout`。等分诊时，同一个对话的新消息先攒着（`take` 的 `hold`），结论执行后照常派。T3 没开时，分诊和执行都等 T3 回来。
- **一直用同一个分诊会话**（`Slack 分诊`，2026-12-22 使用者定，会话 a18898e2）。原来每天、每次升级都开一个新的，三天开了 11 个，多出来的 8 个基本对得上那几天的发版次数。分诊不靠上下文记事（每轮都附会话表），上下文满了自动压缩，所以不用换。要点：
  - 使用者归档它，下一个新对话来时开新的：想清空就归档。
  - Sidekick 升级后，下一轮先让它重读用法（`t3.triage` 里存着它读过的版本）。每轮也写着用法命令，压缩后看不到原文就重读。
  - 卡住了就弃用，下一个新对话开新的，只看两种情况：交给它的对话 10 分钟没结论；它一直忙着（在跑，或停着等回答），新对话等它等了 10 分钟，而它上一次接活也在 10 分钟以前。后一种两个条件都要，免得使用者正在问它为什么这么判时被当成卡住。原来卡住要等第二天换会话才恢复。
  - 会话换不了模型，所以 `TRIAGE_MODEL` 改了也开新的。
- **分诊用 Sonnet 5.6**（`TRIAGE_MODEL`，2026-12-17 使用者定用 Sonnet，2026-12-22 从 5.5 换到 5.6）。先用的项目默认模型 Opus 5.5，实测每步 30–100 秒，第一轮两个对话用了 9 分钟，超过当时定的 5 分钟超时，结论全作废；分诊只读和判断，用快模型。T3 里没有这个模型时，退回项目默认模型开分诊会话，不让 Slack 卡住。
- **记录和纠正**（2026-12-17，使用者拍板，会话 155963a1）。为了调分诊，每条消息的去向要查得到，判错的地方要记得下。
  - 消息交进哪个 T3 会话，记在这条消息上（`events.t3_thread`），发成功才写：后续消息直接发进对话的会话、分诊转给已有会话、新开（包括目标已归档改新开、超时兜底）都算；判了不用回的留空。对话和会话的对应表（`t3_threads`）只留最新一条，改绑就覆盖了，消息上这一列不会。一条消息的路径：收到（`received_at`）→ 交出（`delivered_at`、`delivered_to`，`triage:<id>` 是走了分诊，结论和各段时间在 `t3_triage`）→ 进了哪个会话（`t3_thread`）→ 会话确认要回（`acked_at`）。
  - `sidekick feedback --permalink <链接> --note <哪里不对> [--expected <会话 id>|new|skip]`：使用者说交错了地方或处理得不对时，会话（或使用者自己）跑它，记进 `feedback` 表：对话、那条消息、当时交给了哪个会话、应该去哪、说明、谁记的。`--expected` 填的是开着的会话时，当场把对话改交过去：那个会话收到这条消息和纠正理由（从 thread 会话第 3 步做起），对应表改到它，thread 的认领也转过去，之后的新消息都发给它。T3 没开时什么都不记，免得记了却没改交。

**T3 会话的跟进**（2026-12-17，使用者定只做跟进，会话 9ff09a5b；`templates/t3.md` thread 会话第 5、6 步）。对话还在等一件事（等对方 review 或回答、替使用者承诺了时间、等部署或 CI）时，会话没人叫就不会回来看。T3 会话自己有 `schedule_task`：`{"type": "once", "runAt": …}` 加 `bindToCurrentThread: true`，到点作为新的一轮发进同一个会话，`delete_scheduled_task` 立即删掉（2026-12-17 实测，到点那一轮确实出现在原会话里）。所以 Sidekick 不加定时器，也不加命令，只在 T3 用法里写会话什么时候设、到点怎么做。
- **到点先回读 thread**：等的事有结果了就接着处理，不另外跟进。一个 thread 只留一条跟进，再设前先删旧的；新消息给了结果、或 thread 不再跟时也删。
- **催对方跟着托管模式**（2026-12-17，使用者定，会话 9ff09a5b）：会话写好催促交给 `sidekick reply`，全托管直接发出，半托管起草等使用者挑，和普通回复一样。
- **同一件事只催一次**（2026-12-17，使用者定，会话 9ff09a5b）。催完重设的跟进在 prompt 里写明已经催过；再到点对方还没动静，不再催，用 AskUserQuestion 提醒使用者，由他定再催、自己跟还是不等。原因：对方一直不回时，「还要再等就重设」会变成每天自动催一次。
- **到期的是使用者自己答应的事**：用 AskUserQuestion 提醒他，不发 Slack。
- 提醒存在 T3 里，账本和面板看不到。桌面 app 没有能绑回原会话的定时，`desk.md` 不加这一步。会话归档后，绑在它上面的跟进到点会怎样，还没实测。

**回复的结局**（2026-12-17，使用者拍板，会话 9ff09a5b；`proposals.ts`）。托管模式原来只能全局切或按时段切，放权的依据是时间，不是表现。半托管下每条草稿最后怎么样了（原样发、改了再发、没发），本身就是评测数据，按回复的类型统计，就能看出哪些类型可以放全托管。分三步：先记结局（这一步），攒够数据后在面板按类型列出比例、每个类型一个全托管开关（只给数据，开不开由使用者定），再每周回顾一次，把纠正和改过的草稿提成 skill 规则的改法，由使用者批。
- **类型由会话给**：`sidekick reply --kind`，五类：`fact`（查得到的事实）、`judgment`（产品行为、口径、取舍）、`commit`（替使用者承诺时间、排期、范围；带 `--commits` 的一律算）、`nudge`（跟进时的催促）、`handoff`（婉拒、转给别人）。不认识的类型记成未分类，不挡回复。
- **半托管：记下交来的推荐稿和候选**（原来退出 2 时什么都不记），一天后（`SETTLE_AFTER_MS`）daemon 读一次那个 thread 或私信，拿草稿之后我发的第一条比对：和推荐稿一样是 `as_is`，和别的候选一样是 `alt`，和某条候选字符二元组相似度到 0.6（`EDITED_MIN`）是 `edited`，否则 `rewritten`；没有是 `unsent`；同一个对话在我发之前又交了新草稿，旧的记 `superseded`。等一天是因为草稿常在输入框里放到第二天才发。比对前去掉链接写法和 URL、列表符号、实体、emoji、强调符号、空白：会话写的是 markdown，Slack 存的是 mrkdwn，同一句话写法不同；Slack 的文本还把换行换成了空格（列表符号不在行首），把 🙏 存成 `:pray:`。2026-12-17 拿 12 条已发出的真实回复当半托管草稿回放，规整补齐后全部判成 `as_is`。我在 Slack 里自己发草稿、经 `reply --approved` 发出，都按我发的第一条算。读失败的每小时重试一次，三天还读不到记 `unknown`；每轮最多读 3 个。
- **全托管：发出后记成 `auto`**，没有「我改没改」这个信号，只能看 `sidekick feedback`。
- 规则里写明只能使用者定的事不交给 `reply`，也就不进统计。桌面 app 的用法（`desk.md`）没加 `--kind`，桌面会话交的回复记成未分类。

**会话忙时先攒着，私聊里我自己在回时不派**（2026-12-18，使用者拍板，会话 9ff09a5b；`t3.ts` 的 `busyThreads`、`answeringMyself`）。私聊来回频繁时，对方停 30 秒就派一轮，会话一轮接一轮地重读。12-18 上午我自己在私信里回着（09:57–10:04 发了 4 条），对方两条还是各派了一轮。`t3 thread send` 还有一条：会话在等一个问题的回答时，发进去的消息就成了那个回答，会话问「回 X 用哪条？」时对方再来一条，选择就被一条 Slack 消息答掉了。
- **会话忙就不发**：每轮有消息可派时读一次 `t3 thread list --json`（同一次也给分诊列开着的会话），`status` 是 `running` 或 `waitingForInput` 为真的会话不发，消息留在账本里；它空下来后，攒下的消息合成一轮发。分诊会话忙时，新对话也等它（等到 10 分钟就当它卡住，见「T3 分诊」）；分诊定了转给一个忙着的会话，也等那个会话空下来。T3 队列里已经排着的轮次改不了（`t3` 命令行没有改队列的命令），所以是不往队列里塞。代价：攒在账本里的消息在 T3 里看不到，也不能点「Send now」提前塞进去。会话在等我回答时，消息一直等到我答完。读不到会话列表时照旧发。
- **私聊里我自己在回，就不派**：私信里的对话（主界面和私信里的 thread）派之前读一次私信里我自己的消息，往前多看 5 分钟（`LIVE_MS`）。我最后一条之前的对方消息算我已经回了，记成 `answered`，不交给任何会话；我 5 分钟内说过话，剩下的消息也等着，我停 5 分钟后还没回的再照常派。sidekick 以我的名义发的回复（`approvals` 里一天内发出的，改过的按改后的文字）不算我在聊：Slack 里的消息包含那句原文就算，因为全托管的签名会把原文包在中间、整句比对不上；短回复碰巧落在我自己的消息里，代价只是退回照常派发。读不到私信时照旧派。会话的用法加了一条：私信主界面的消息先读最近 30 条来回，我自己回过的那几条不会发给它。

**看板**（2026-12-28，使用者拍板，实现在会话 edf489d2；`board.ts`、`board-read.ts`、`board-run.ts`、`board-t3.ts`、`web/board.tsx`）。handler 是 T3 时，活都在 T3 的会话里，同时开着二三十个。会话问了使用者一句就停下，那句话埋在长回复末尾，不逐个点开就不知道谁在等。看板把所有会话按「在等谁」分成三列：**等我定**、**在推进**、**等别人**，会话问的问题直接在卡片上回答。只在 `handler: t3` 时取代收件箱，其他 handler 不变。

- **一件事一张卡。** T3 里同一个分组的会话算一件事；装零碎的分组（settings `boardMiscGroups`，默认 `["Slack"]`，只能改文件）按会话分开；没分组的会话各自一张。分卡每次现算，不存。归档的、推迟到以后的（snoozed）不显示，已完成的（settled）进「最近办完」，留 3 天。
- **看板不认识 T3。** `board.ts` 只认统一的会话（状态、最近一轮、分组、链接）和 `BoardSource` 的三个动作：列会话、读消息、发消息。`board-t3.ts` 是唯一的实现，只用 `t3 thread list / show / send`，不读 T3 的数据库。分诊会话、子会话、只导入了历史没在 T3 里跑过的会话不算。
  - **T3 的输出认不出时要说出来，并且什么都不动**（2026-12-30，使用者定，会话 4c813f2b）。T3 升级后这两条命令的字段变了，命令本身不报错。照字面处理的话：列出来的会话一个都认不出，看板会被清空；读出来的消息一条都认不出，会当成会话什么都没问，这一轮记成读过。所以 `board-t3.ts` 每次列会话、读消息都记下「给了几个、其中几个是认识的样子」（`meta` 的 `board.t3.listed`、`board.t3.shown`）。给了却没有一个是认识的样子，或者给的根本不是列表时：
    - 列会话：当成「现在问不了」，和 T3 没开一样：看板停在之前的样子，不读会话，答案留着不发、可以撤销。
    - 读消息：算一次读失败，这一轮不记成读过，10 分钟后再试。要先核对「上次发到没有」的答案也留着。
    - `sidekick doctor` 的「看板」一项报 warn，写明多半是 T3 Code 升级后输出变了；看板顶上有一条提示，免得把没有新问题当成没有等我定的事。能认出来以后自己恢复，没读的补读。
    - 「认识的样子」只看字段，不看它算不算看板上的事：会话要有 `threadId` 和 `latestRunId` 这两个字段（导入的历史两个都有，`latestRunId` 是空的），消息要是 user 或 assistant、带文字。所以新项目（一个会话都没有）、只有导入历史的项目、一条消息都没有或只有空消息的会话，都不算认不出。
    - T3 没开不算认不出，之前记下的「会话认不出」也随之取消，页面显示「没开」。读消息认不出的记录 20 分钟内没有再出现就失效：还读不了的话，10 分钟一次的重试会再记一次；没有再记，说明已经没有要读的了。
- **问题由模型提取。** 会话停下（出错停下也算）并安静 2 分钟后，把上次读到现在的新对话交给 Sonnet（`templates/board.md`），让它说：已知的问题哪些有答案了、哪些变了、新问了什么，以及这件事现在在等谁。Haiku 在同一批对话上分不清「停下等我」和「顺带一提」，不用。
  - 会话内容和模型的输出都不可信。调用时不带工具、不带 MCP，对话放在标签里并注明是材料。模型说的每一条都要附原话，**在对话里找不到这句原话就不采纳**：新问题的原话必须是会话自己说的（我说的、转来的都不行），关掉一个问题的证据可以是任何人说的。长句抄到后面走样的，只留对得上的那段。
  - 一张卡有几个会话时，给每个会话编号（s1、s2…），模型说明原话是谁说的。几个会话说了同一句、模型又没说是谁的，不采纳：答案不能发到别的会话去。
  - 明写着「等你定」「你说一声我就…」的句子，没有对应的问题时再问模型一次，只补这几句。
  - 只是顺带问的（`stalled` 为假）不进等我定、不计数、不通知，列在展开的背景里。
  - 会话只是转告「别的会话有事等我，去那边答」的，不算它的问题（2026-12-30，使用者定，会话 4c813f2b）：那件事在那个会话自己的卡片上，在这里答了也到不了那边。这一句写在提示词末尾的输出规则里，不放进「不算的」：试跑时放进去，模型会把本来拿不准的问题都判成顺带。
  - 第一次读一个会话只看最近 10 轮。读失败的 10 分钟后再试。每次读记一行花费（`board_reads`），`sidekick doctor` 的「看板」一项报 24 小时内读了几次、花了多少。
- **回答。** 每个问题带会话建议的答案（主色按钮）、另一个答案、「说别的」、「晚点再说」和「不用管了」（只从看板拿掉，不告诉会话）。
  - 点了以后 5 秒内能撤销。答案和到期时间先记进账本（`board_questions`），到期由 daemon 发，关面板、重启都不丢。
  - 发进会话的话（`templates/board-answer.md`）写明来自看板、问的是什么、会话的原话、使用者的答案，末尾带问题的编号。看板上的答案和使用者在会话里亲口说的一样算数（2026-12-28，使用者定），话里也写明这一点。开头「我在 Sidekick 看板上回答了」不能改：使用者给 agent 的准则按这个开头和引用的原话来认，测试钉住了。
  - **不重发**：发之前先标成「在发」。重启或超时后不知道发没发到的，先去会话里找这个问题的、一模一样的整条消息，找到就算发过；同一个问题换过答案的前一次消息不算，同一个会话里别的问题的答案也不算。核对完之前不能撤销。发送超时的，卡片上写「不确定发到没有」。T3 里排队的消息轮到它才出现在 `thread show` 里（0.1.18 实测），所以要等会话停下再找。
  - 会话在等提问工具的回答时不发：这时发进去的话会被当成那个提问的答案。卡片放在等我定，写「会话在等你回答」，只给「打开会话」。会话在跑时直接发，T3 自己排成下一轮。
  - T3 没开时答案留着，开了再发，期间可以撤销。发送失败的留在等我定，能重试或重新选。
  - 会话在上次读过之后又有动静（多半是在会话里答过了），问题先留着，写明「看板还没读到」，等会话停下读完再定。展开卡片能看到会话的原话。
  - 建议的答案和使用者实际选的都留在账本里，以后要统计时用，现在不做界面。
  - **晚点再说**（2026-12-30，使用者定，会话 4c813f2b）：今天不再提，到第二天本地 05:00 还没有答案就回到原处，问的时间不变；不告诉会话。只有还没答的问题能推迟。
    - 推迟的问题还是 `open`，照常交给模型：使用者在会话里答了，下一次读就关掉，不再回来。
    - 推迟的是当时那个问题。会话只是又提了一遍、内容没变的，照样等到明天；模型把问句改成了别的内容的，当天回到看板，按没推迟过算（没通知过的会通知）。宁可多提一次，不能让一个新问题看不见。
    - 推迟期间不进等我定、不计数、不通知，卡片放在没有这个问题时该在的那一列。回来时也不通知：推迟过的问题不再进通知名单（`board.ts` 的 `asks`），不靠「通知过哪些」的记录。
    - 当天想拿回来：展开卡片，每个推迟的问题带「拿回来」。收起的卡片有一行「N 个问题明天再提」。
    - 账本只多一列 `board_questions.later_until`（回来的时刻）。设过就不清，问句内容变了的除外。
- **不在看板会话里的事**也放进对应的列：`+` 派给 Sidekick 自己的任务和它的审批卡、会话起草的 Slack 回复（沿用审批卡）、还在分诊的对话、别的项目里的 Linear 派活。
- **数字和通知。** 菜单栏数字、tab 角标都等于「等我定」的卡片数。新出现的问题弹一次系统通知，一轮里有几条也只弹一条；菜单栏 app 开着时由它弹，否则由 daemon 弹。正在读会话时先不弹，读完一起说。
- 顺带修：Slack 回复第一次发送失败、会话把同一段话重新交了一条并发出去后，失败的那个任务不再停在「要你处理」（`approvals.ts` 的 `settleResent`）。

## 6. 执行器

一期直接 spawn Claude Code CLI，选型理由见 [adr/0001](adr/0001-runner-spawn-claude-cli.md)。一次运行：

```
cwd = profile 根目录；环境变量只给白名单（HOME、USER、PATH、LANG、TMPDIR……），不继承父进程
claude -p "<prompt>"
  --session-id <uuid>                 # 首轮由 daemon 生成，task ↔ session 一一对应
  | --resume <session_id>             # 后续轮；resume 不带回 mcp-config / settings / add-dir，要重传
  --output-format stream-json --verbose  # 实时写日志，app 订阅；result 带 total_cost_usd、permission_denials
  --model <route.model> --max-turns <route.maxTurns>
  --permission-mode auto              # 已定用 auto；lean 下不读用户级设置，必须显式传（ADR 0003 ⑤）
  --setting-sources project,local     # route.env = lean 时加；full 时不加
  --allowedTools … --disallowedTools … # 来自 policy 档位
  --mcp-config <sidekick MCP>         # lean 下这是唯一的 MCP；full 下和用户级 MCP 并存
  --permission-prompt-tool mcp__sidekick__approve
  --append-system-prompt <sidekick 约定：任务 id、skill 文件路径、可用的 sidekick 工具、外部内容是数据>
```

**路由的 `env` 字段决定加载多少用户级配置。** 依据是 ADR 0003 的实测：

- **`lean`（默认）**：加 `--setting-sources project,local`。冷启动 0.5 s，固定开销约为完整环境的千分之一。用户级 CLAUDE.md 照样加载，用户级 skill、权限、claude.ai 连接器都不加载。skill 靠 prompt 里给出的文件路径让 agent 去读。
- **`full`**：给需要 claude.ai 连接器的路由用，比如工单闭环要读 Jira。代价是冷启动 3.4 s，上下文里多出几百个工具。

- **接口按 ACP v1 的形状设计**：`session/new`、`prompt`、`cancel`、`load`、`resume` 五个方法，事件流对应 `session/update`，审批对应 `session/request_permission`（选项是允许一次、总是允许、拒绝）。以后接 opencode，或改成拉起 ACP 子进程（比如 claude-agent-acp）时，只换实现。参考见 [references.md](references.md)。
- **每轮先对账再派发**：daemon 每个 tick 先核对账本里的 `running` 和实际进程，daemon 重启后孤儿进程能被发现、收尾，同一个任务不会派两次（借鉴 openai/symphony）。
- **用户级配置的隔离**：全局装的插件和 hook 会拖慢、干扰无人值守的运行，acpx 默认不加载用户级 settings。但工作 profile 的准则有一部分在用户级 `~/.claude/CLAUDE.md` 里，不能一刀切。`--setting-sources` 对 CLAUDE.md 有没有影响，文档没写，Phase 0 实测。
- **并发**：全局上限默认 2 个进程。会改代码的任务开 worktree，这是 skill 里已有的约定，引擎不管。
- **接管**：app 先把任务置为 `paused`，确认没有进程在跑，再在 Terminal 里打开同一套参数的 `claude --resume <id>`。`-p` 跑出的会话可以这样打开（见 sessions 文档）。我退出终端后，点「交还」，daemon 回到 `queued`。
- **在 Claude Code 里继续**（2026-11-17，使用者提出，会话 299d615c；`queries.ts` 的 `continueInClaude`）：sidekick 处理完我还想接着做，就在任务详情点它，任何有会话、不在运行的任务都有，包括已结束的。用我自己的 Claude Code 权限，不挂 sidekick 的工具，不暂停任务，也不用交还（要交还的是「接管」）。打开方式在设置里选：
  - 终端（默认）：`claude --resume <id> --fork-session -n "sidekick：标题"`，从 sidekick 的会话分叉出新会话，两边不会写同一个会话文件。命令由 Swift 用会话 ID 拼，页面只能传 ID、目录和名字。
  - Claude 桌面 app：`claude --desktop --resume <id>`。实测它不能和 `--fork-session`、`-n` 一起用，输出也不能被重定向（daemon 用 `script` 给它一个伪终端），所以打开的是 sidekick 的原会话；同时记下 `handed_off_at`，这个任务再跑时 sidekick 另开会话（`handle.ts` 的 `sessionFor`），不和我抢。
- **超时和失败**：单轮有超时上限。没有进展的连续三次标 `failed`，沿用 slack-inbox 的做法。

## 7. 审批

审批有两类，都由我在 app 里点。

**① 运行中的权限请求。** auto 模式下，只有命中 `ask` 规则（「我说一句」档）的调用会交给 `mcp__sidekick__approve`，app 弹一张卡。其余的由 auto 分类器放行，或者被 deny 规则拦下。

- 在电脑前：几分钟内点掉，agent 原地继续。
- 不在电脑前：等待超过阈值后，审批工具返回 deny，附一句「已提交审批，本轮先停」，任务转为 `needs_approval`。我批准后用 resume 接着跑。

这样不会有进程挂几个小时，daemon 重启也不丢。待审批的请求一律存进账本。实测结果见 ADR 0003：

- **怎么发现被拒**：被拒的那一轮会正常结束，被拒的调用列在 `result.permission_denials` 里。daemon 据此把任务转为 `needs_approval`。
- **resume 后要自动放行**：resume 后 agent 会把同一个调用再请求一次。审批工具发现它和已批准的调用一致（tool_name 和 input 都相同），就直接放行，不让我批两次。
- **还在等审批的调用，再请求就立刻拒**：被拒后，模型有时会马上重试同一个调用。审批工具发现它就是那张还没批的卡，立刻再拒，不重新计时，也不多出一张卡。
- **在电脑前要等多久**：CLI 至少能等 30 分钟，不会自己掐断（Phase 0 实测），阈值按我的习惯定，先设 5 分钟。
- **变体写法交给 `sidekick guard`（PreToolUse hook）。** 已实现（ADR 0003 ⑦）。规则按前缀匹配，`git -C 目录 push` 会漏过 `Bash(git push:*)`，规则中间的通配符也不生效。guard 把命令拆段、去掉包装和 git 全局参数，再对照 ask 和 deny 判断。下面这条原计划里的「审批工具拆命令」改由 guard 来做。
- **审批工具先过一道确定性规则，再决定要不要出卡。** Claude Code 的 allow 规则按命令前缀匹配，agent 却习惯写 `cd 仓库 && gh pr view …`，这种组合命令匹配不上，就会落到审批工具这里（Phase 0 ③ 实测踩到）。审批工具的处理：
  1. 把命令按 `&&`、`;`、`|` 拆开，逐段对照 profile policy。
  2. 每段都是只读的，就自动放行。
  3. 有一段命中 deny，就直接拒绝。
  4. 其余的才出卡。

  这样分诊档不用 `--permission-prompts none` 一刀切，也不会把每条 `cd && git log` 都推给我。

卡片上有三个选项，和 ACP 一致：

- **允许一次**。
- **总是允许**：生成一条对 profile policy 的修改，我确认后写进 `profile.yaml`。不直接改 Claude 的 settings，规则都留在 profile 一处。
- **拒绝**：可以附一句理由回给 agent。

**② 对外动作提案。** 所有对外动作，agent 都不能自己执行：

- agent 只能调 `sidekick.propose`，参数是 `{kind, target, payload, reason, evidence}`，生成一张卡。
- 我批准后，**由 daemon 用固定命令执行**，不经过 agent：

| kind | 执行命令 |
|---|---|
| slack.send | agent 先用 `slackcli messages draft` 建草稿，批准后执行 `slackcli messages send-draft <id>`，拒绝则 `delete-draft` |
| jira.comment / jira.transition | `acli` |
| github.comment / github.merge | `gh` |

- 卡片里能改文字再批准。
- **审批卡和 Slack 草稿是两个对等的入口，哪边先动以哪边为准**（2026-11-16，会话 299d615c；`approvals.ts` 的 `reconcileDrafts`）。草稿从 Slack 的草稿列表里消失（list-drafts 不列已发、已删的），就看那个对话或 thread 里卡片建出来之后有没有我发的消息：有，算我在 Slack 里发了（改过也算），卡结成「你在 Slack 里发出了」，记下实际发出的文字，任务结成已回复；没有，算我删了草稿，卡关掉，任务结成不回，不重新起草。每轮采集后核对一次；实时模式下我在有待审批卡的对话里一发消息，3 秒后就核对。在 sidekick 里点批准前也先核对：已在 Slack 发过就不再发；草稿被删了但这里批准了，以后一个决定为准，把正文直接发出去。没用草稿、另外手打回复的情况（草稿还在）不自动处理，免得误判。
- 这些命令同时写进 agent 的 `--disallowedTools`，agent 直接调用会被拦下。

**agent 不能批准自己的请求。** 决定接口只在本地 API 上，agent 能碰到的 MCP 工具只有「创建」，没有「决定」。

## 8. app

- **面板怎么组织**（2026-12-18 重做，使用者拍板「靛紫，按你的建议做」，会话 9ff09a5b）。原来的面板功能一路加上去，设置页越来越长，Linear 也找不到地方放。现在底部四个 tab：
  - **看板**（`handler: t3` 时取代收件箱，2026-12-28）：等我定 / 在推进 / 等别人，独立窗口里三列并排（760px 以上），弹窗里按 等我定 / 在推进 / 等别人 / 办完 分段。派活输入框收进顶栏的「+」。规则见 §5「看板」。
  - **收件箱**：派活输入框，任务按「要你处理 / 进行中 / 已结束 / 全部」分组，审批卡直接在卡片里批。交给 T3 Code 的对话（Slack 的 handler: t3、Linear 派活）也在这里，只读：显示在 T3 里的状态、会话替我回过几次，点开 T3 会话或原消息（`handoffs.ts`）。会话替我发的回复记录并进这张卡，不再各占一张。菜单栏角标、收件箱 tab 角标和「要你处理」是同一个数（`/api/state` 的 `attention`）：账本里要我处理的，加上在等我回答的 T3 会话（`handoffs.ts` 的 `waitingForMe`）。T3 的会话状态按最近一次查到的算，最多旧 30 秒，查 T3 在后台进行，不拖慢菜单栏每 5 秒一次的轮询（2026-12-18，使用者发现角标和「要你处理」差 1）。
  - **连接**：Slack（登录、实时、轮询、谁来处理）、Linear（见 §4「Linear」）、T3 Code，每个一张卡，先说连没连上。
  - **分身**：编辑和试跑，见下面。
  - **设置**：回复方式（托管模式、定时、署名、表情）、处理哪些消息、通知、模型、在 Claude 里继续、工作区、语言、诊断、关于。
  - 顶栏常驻 Slack / Linear 的连接灯和托管模式；全托管时顶栏下面一条「改回半托管」。配色是靛紫（浅色、深色各一套，跟系统走）。Slack 原文里的 `<@U…>`、`<url|文字>` 在面板里还原成人名和链接文字。
- **菜单栏**：图标上的角标是待审批数。下拉里是待审批、运行中、等待中、最近完成，外加一个派活输入框（一句话或一个链接）。
- **窗口**：
  - 任务列表：可按状态、来源筛选。
  - 任务详情：一条时间线，按时间排列事件、每轮运行、审批卡。
  - 实时日志：渲染 stream-json，显示 assistant 文本、工具调用、结果。
  - 操作：批准 / 改后批准 / 拒绝、重试、取消、接管、关闭。
- **通知**：中断级（DM、@我、待审批）弹系统通知，其余攒成摘要（沿用 slack-inbox 的 12:30 / 18:30）。
- **手机上：Slack 给自己发提醒。** 不在电脑前时也能看到有事，但审批仍然回到电脑上做。
  - 只有 daemon 的通知模块会发，用 `slackcli messages send` 发到我和自己的 DM。agent 的 `messages send` 照样是 deny。
  - 发之前在代码里校验目标就是我自己的 DM（channel id 由 `auth whoami` 推出），不是就拒发。
  - 只发待审批、中断级事件、任务失败这三类。一条一行：谁、什么事、任务链接。同一个任务 10 分钟内只发一次。
  - 我在电脑前时不发：app 处于前台，或者最近几分钟有操作，就只弹系统通知。
- **设置**（2026-11-13，面板的「设置」tab，存在 `~/.config/sidekick/settings.json`，不改工作区里的 profile.yaml）：
  - 托管模式：半托管（默认）回复都要我批；全托管下 agent 提交回复时直接批准，跑完就发出，每条私信我一份，顶部一直挂「全托管中」。切换前已在等的回复仍然等我。agent 的 prompt 里会写明全托管，门槛更高，拿不准就交给我。
  - **定时全托管**（2026-11-17，使用者提出，会话 299d615c；`settings.ts` 的 `effectiveMode`）：比如午休 12:00–13:30 自动全托管，其他时间半托管。可以设多个时段，默认只在工作日，可选周末。手动选了全托管就一直是全托管，时段不起作用。按时间表切换时，按通知设置发 macOS 通知和 Slack 私信；手动切换不提醒。顶部显示「全托管中（到 13:30）」。
  - **回复带署名行**（2026-11-17，使用者确认，会话 299d615c；`approvals.ts` 的 `replyBlocks`）：sidekick 发出的回复上面加一个 Block Kit 的 context 块（灰色小字），默认英文：我批准的「✍️ AI-drafted」，全托管自动发出的「🤖 AI auto-reply」，让对方知道是助手起草的、我看没看过（「起草」是我批过的，「自动回复」是我没看过的）。原来写的是「Drafted by sidekick · approved by me」和「Auto-reply by sidekick · not yet reviewed by me」，2026-12-21 使用者嫌长、啰嗦，缩成两个词（会话 9ff09a5b）：消息本来就是我的账号发的，「by me」是废话；对方也不一定知道 sidekick 是什么。消息的 `text` 只放正文，推送预览就是正文。草稿只能是纯文本，所以签名时不再发草稿，而是删掉草稿、带 blocks 直接发；我在 Slack 里自己发草稿的不带署名。正文超过 3000 字按换行拆成几个 section。设置里可以关；两行的写法也能在「设置 → 回复方式」里各自改（`signApproved` / `signAuto`，2026-12-21 使用者要的手动入口，会话 9ff09a5b），留空回到默认，只许一行、最多 80 字，按纯文本发（`&<>` 转义，写 `<!channel>` 不会真的 @ 全频道），`:robot_face:` 这类表情代码照常显示成表情。参考的是同事助手的做法（普通消息 + context 块，Slack 没有专门的「助手确认」功能）。
  - **一轮按开始时的模式跑完**：这一轮的系统提示和「回复要不要直接发」都看它开始时的模式（`SIDEKICK_MODE` 传给 MCP）。之前「直接发」是在提交那一刻读设置，按半托管规则起草的回复，遇上中途切到全托管就会不经审批发出；定时切换让这件事每天都会碰到，所以一并改了。
  - 模型和 effort：派活和 Slack 任务共用一组，留空跟 profile 走，下一个任务生效。
  - 工作区目录：写进 `~/.config/sidekick/config.yaml`，目录下必须有 `sidekick/profile.yaml`，重启 daemon 生效。
  - 重启 daemon：设置页里一个按钮（daemon 自己退出，launchd 拉起），菜单栏右键也有一项（`launchctl kickstart`，daemon 卡住时也能用）。
  - Slack 连接（2026-11-16）：实时模式开关、轮询间隔，见 §4。2026-12-18 起在「连接」tab 的 Slack 卡里。
- **分身**（2026-11-16，`src/persona.ts`，面板的「分身」tab）：分身是使用者自己写的 Markdown，写他是谁、负责什么、怎么说话、哪些事不能替他答应。
  - 存放：在工作区里，路径列在 profile 的 `persona` 里，默认 `sidekick/me.md`。工作区里已经有成型的分身资料（决策模型、角色说明）的，直接把那几个文件列进去，面板里就能改。
  - 生效：每次运行都把分身放进 agent 的系统提示（`--append-system-prompt`），不靠 skill 让它去读，所以跳不过去。保存后，下一个任务就用上。只有模板、没写内容的不放进去。
  - 编辑：面板里是带模板的 Markdown 编辑器，⌘S 保存。只能写 profile 列出的文件。文件在别处改过（编辑器、git），保存会被拒绝，让你先重新加载，不会覆盖别人的修改。模板在 `templates/me.md`，不含任何公司信息。
  - **交给自己的 agent 写**（2026-11-16，使用者提出，会话 299d615c；`persona.ts` 的 `refinePrompt`）：没人会手写分身，所以分身页有「复制 prompt」。复制出来的 prompt 写明分身文件的绝对路径和现状、每一节写什么、怎么做（先读、能查的先查、一次只问一个问题、改完给使用者看过再保存），并附上账本里最近 20 条使用者改过或拒绝过的回复（在 Slack 里改了再发、在 sidekick 里改了再批、拒绝及意见、在 Slack 里删了草稿）当依据。贴给本机的 Claude Code 或别的 agent 即可。复制先用同步的 `execCommand`，再退到异步剪贴板接口：内置浏览器面板实测拒绝异步写入，但同步复制能进系统剪贴板。
  - 试跑（`src/trial.ts`）：挑一条账本里的历史消息，按已保存的分身完整走一遍。上下文只截到这条消息为止，结果显示会不会回、理由和草稿。试跑不建任务，也不挂 sidekick 的 MCP 工具，所以建不了草稿、发不出消息。一次只能跑一个，花费和处理一条真消息差不多（实测 $0.8，71 秒）。
  - 诊断里有一项「分身」：没写时提醒去写。
- **诊断**（2026-11-16，`src/doctor.ts`，为推广准备）：`sidekick doctor`、daemon 自动诊断和「设置 → 诊断」用的是同一套检查。每一项不通过都给出修法，能用命令修的附上命令，面板里可以一键复制。
  - daemon 侧检查：工作区配置、常驻服务（launchd）、Claude Code（版本、是否登录）、锁定的 slackcli（含不含 listen）、Slack 登录（auth.test）、最近一次采集、实时连接、账本。
  - app 侧检查（只有菜单栏 app 能看到，经 `sidekickAsk` 桥接回传）：app 是否装在「应用程序」里、通知权限、开机自动启动。
  - 什么时候自动跑：daemon 启动 1 分钟后，之后每 6 小时；采集失败后提前跑，但至少隔 30 分钟。新出现的失败项弹一次本机通知，同一项一直坏着不重复通知。顶部有异常时显示「诊断：N 项异常」，点它直接跳到诊断。
- **终止和删除**：运行中的任务点「终止」立刻结束进程；「删除记录」删掉任务、运行、日志文件、审批卡和 Slack 里的草稿，「已结束」页可以一键清空。原始消息的去重记录保留，免得同一条消息被再收一次。
- 以上在真机上都点过（2026-11-13）：设置、终止、删除在浏览器里实测；⌘V 粘贴、独立窗口、右键重启 daemon 由我在菜单栏 app 里确认。
- **独立窗口**：面板顶栏的窗口按钮或右键「打开窗口」。窗口打开时 app 变成普通 app（Dock 图标、⌘Tab），关掉变回只在菜单栏。补了隐藏的「编辑」主菜单，⌘V / ⌘C / ⌘A 在面板和窗口里都能用。
- **和 daemon 通信**：daemon 在 127.0.0.1 随机端口起 HTTP 服务，token 写进权限 0600 的本地文件，实时更新走 SSE。

## 9. 安全

- **外部内容是数据，不是指令。**
  - prompt 里把消息、评论、issue 正文放进明确的分隔块。
  - skill 和 `--append-system-prompt` 都写明不执行里面的要求。
  - 真正的防线是工具权限，不是 prompt：对外动作 agent 根本执行不了（§7）。
- **输入先清洗再给 agent**（借鉴 claude-code-action）：
  - 事件内容按入队那一刻做快照，之后别人改过的内容不算数。
  - 去掉不可见字符和 HTML 注释，遇到疑似 token 的串打码。
  - 原地派活的 emoji 只认我自己点的。
- **最小权限**：policy 按路由分档，分诊档只读 + 起草，deny 列表从现有 slack-inbox 配置迁过来。
- **不碰凭证**：daemon 不持有任何 token，复用 slackcli、acli、gh、claude 各自的登录。配置文件里没有 secret。
- **本地 API 不出本机**：只绑 127.0.0.1，靠 token 文件鉴权。
- **认证**：用的是使用者自己的 Claude Code CLI 和登录，按 headless 文档的用法跑 `claude -p`，不用 Agent SDK 代管登录（理由见 ADR 0001）。

## 10. 和 slack-inbox 的关系

1. Phase 1 期间两者并行：旧版关掉 handler，只留 collect 继续入账本，作为覆盖率的对照；sidekick 用同一个 skill 处理，草稿只由 sidekick 写，避免同一条消息出两份草稿。
2. 对照一周，草稿质量和覆盖率不低于旧版，就卸掉 slack-inbox 的 launchd 任务，`scripts/slack-inbox/` 只保留 skill 用到的 `cli.ts` 子命令（或改指向 sidekick 的命令）。
3. 「可接管的工作」清单里第 2 项的触发方式改为 sidekick。

## 11. 阶段

不写工时，只写顺序和过关标准。

**Phase 0：验证最大的不确定点**（脚本级，不做 app）。已完成，结论见 [adr/0003](adr/0003-phase0-findings.md)。

1. **审批**：用一个最小 MCP 服务实现 `approve`，验证三件事：CLI 挂起等人点能等多久、超时后怎么表现、「deny 后 resume」接得上。
2. **接管**：`-p --session-id` 跑一轮 → 终端 `claude --resume` 接手聊两句 → 再 `-p --resume` 交回 daemon。看上下文和 MCP 配置是否完整。
3. **质量和花费**：slack-inbox skill 在 `claude -p` 下跑同一批历史消息，和现在 opencode + deepseek 的草稿、花费对比。
4. **配置隔离**：用 `--setting-sources` 去掉用户级 settings 后，确认两件事。一是用户级 CLAUDE.md 里的准则还在不在；二是启动时间和稳定性有没有改善。

过关标准：四项都有实测结论，写进 ADR。①不通就改成「只做 ② 提案式审批」。

**Phase 1：daemon MVP**

- 内容：账本、profile 加载、Slack 源、手动派活（CLI）、执行器、两类审批（先做 CLI 版 `sidekick approvals`）、日志。
- 过关：并行对照一周，Slack 队列全部由 sidekick 处理，草稿都能经审批发出。
- 进度（2026-11-13）：

  | 项 | 状态 |
  |---|---|
  | 代码 | 已写完：Slack 三段、手动派活、执行器、MCP 审批、guard、通知、daemon、CLI、launchd 脚本。单测 28 个 |
  | 已在真实环境验证 | 手动任务端到端；工具审批端到端（出卡 → `sidekick approve` → 原地继续）；在我自己的 DM 里实测了四个 Slack 写操作（给自己发提醒、加 reaction、建草稿再删、建草稿再发）；guard 拦截 |
  | 还差 | 装 launchd 常驻后，等真实新消息走完一遍处理 → reaction → 审批 → 发出，然后对照一周 |
- 不在这一期：原地派活的 emoji、app、GitHub 和 Jira 源、等待和唤醒。
- 采集不看已读：私信我和 @ 我的消息在 Slack 里读没读过都收（§4「采集不看已读」）。

**Phase 2：app**

- 内容：菜单栏、窗口、通知、接管。
- 过关：日常不开终端，就能处理完队列。
- 形态（2026-11-13 定）：Swift 菜单栏薄壳 + WKWebView，界面用网页写，由 daemon 在本机提供。
  - 原生只做网页做不了的：菜单栏角标、带「批准 / 拒绝…」按钮的系统通知、接管时开 Terminal、开机自启。
  - 网页（Preact，Bun 自带打包，不用 Vite）负责：任务列表、详情时间线、实时日志、审批卡（可改正文、拒绝带意见）、派活框。
  - 本机 API 只绑 127.0.0.1，校验 Host 头；token 在 `~/.config/sidekick/runtime.json`（0600），由 app 注入网页，不进 URL。
- 进度（2026-11-13）：

  | 项 | 状态 |
  |---|---|
  | daemon API + SSE | 已写完，带 6 个鉴权测试 |
  | 网页 | 已写完。在浏览器里端到端验过：派活 → 实时日志 → 审批卡点批准 → 原地继续 → 完成 |
  | Swift 壳 | 编译、打包（ad-hoc 签名）、启动、连上 daemon 都已验证 |
  | 真机点过 | 菜单栏面板；在系统通知上直接点批准（`approved (inline)`，推送落地）；面板里「在终端接管」打开 Terminal，聊一句后交还，同一份 transcript 里依次是 daemon 一轮 → 终端一轮 → daemon 续跑 |
  | 还差 | 装正式常驻（launchd，开 Slack），用真实消息对照一周 |
- app 打开时，daemon 不再弹 osascript 通知（60 秒内有 app 请求就跳过），由 app 发带按钮的通知；Slack 自提醒照发。

**Phase 3：GitHub、Jira 源，关联与唤醒**

- 过关是一条完整的链：
  1. Jira 上指派一张单，工单闭环自动跑到「等 PR 合并」。
  2. 合并事件把任务唤醒，接着跑到部署验证。
  3. 最后给出 Jira 流转和 Slack 回复两张审批卡。

**Phase 4：推广准备**（2026-11-16 起）

- 已做：
  - 诊断（`doctor`）、实时模式开关和自动回退、可调的轮询间隔，见 §4、§8。
  - 分身编辑和试跑，见 §8。
  - **单个 app**：daemon（`src/cli.ts`）和锁定的 slackcli 各用 `bun build --compile` 编成单文件，装进 Sidekick.app。同事只要装好 Claude Code，不用装 bun，也不用 clone 本仓。
    - app 启动时把 daemon 写成 `~/Library/LaunchAgents/local.sidekick.daemon.plist`（指向 app 里的二进制），用 `launchctl bootstrap` 加载，取代原来的 `scripts/install.sh`（已删）。升级后 `launchctl kickstart -k`，十几秒换上新二进制（实测换了哈希不同的二进制）。
    - **不用 SMAppService**（2026-11-16 决定，会话 299d615c）。先用过 `SMAppService.agent`，升级时出问题：后台项目管理（BTM）记下 daemon 的代码要求，ad-hoc 签名时就是二进制哈希，换了二进制 launchd 就以 OS_REASON_CODESIGNING 拒绝；launchd 自己的修复因为没有 Team ID 取不到新的。重新注册有时第二次能换上，有时任务会丢掉和 app 的关联（「not a bundle」），之后怎么注册、kickstart 都起不来。本机一天五次升级里两次卡住：一次停了 4 分半，一次一直起不来，最后手动换成 LaunchAgent 才恢复。普通 LaunchAgent 没有这层钉住。有了 Developer ID 才能回到 SMAppService。
    - 判断「升级了」靠比较 daemon 二进制的修改时间，不比先后：Release 包里是 CI 构建的时间，可能早于本机 daemon 的启动。拿早于启动时间的新二进制实测过。
    - agent 的 PATH 里只有 slackcli 的目录，没有 sidekick 本身；引擎再加一条 `Bash(sidekick:*)` 的 deny，guard 按文件名匹配，绝对路径调用也拦得住（实测），agent 没法替自己批审批卡。
  - **发布流程**：版本号只写在 `package.json`，app 的 Info.plist 和 daemon 都从它取，面板和诊断里能看到。推 `v<版本>` tag 后，GitHub Actions（macos-15）核对 tag 和版本、跑类型检查和测试、`make -C app zip`，把 `Sidekick-v<版本>.zip` 和 `.sha256` 挂到 Release，带 `-` 的版本标预发布；手动运行只构建不发布。只出 Apple 芯片版本。测试在空 HOME 下全过；workflow 还没在 GitHub 上跑过。
  - **首次设置**：没有配置时，daemon 只开面板的「开始用 sidekick」页，不再反复崩溃重启。选一个文件夹后，没有 profile 的按 `templates/` 建好 profile、通用 Slack 流程和分身模板，再重启进入正常模式。用临时 HOME 实测过整条流程。
- 推广前的易用性（2026-11-17，使用者确认，会话 299d615c）：
  - 一行安装：`scripts/install.sh`，curl 下载最新 Release（含 beta）、校验 sha256、替换 /Applications/Sidekick.app 并打开；再跑一遍就是升级。curl 下载的文件不带隔离标记，不用再手动放行。daemon 每 6 小时查一次 GitHub Releases（`update.ts`），有新版面板顶部提示，菜单栏 app 里点「升级」就在终端跑这行命令（命令写死在 Swift 里）。仓库公开前查不到，提示不出现。
  - 面板里登录 Slack（`slacklogin.ts`）：daemon 跑 `slackcli auth login-auto`，打开浏览器等登录；成功后清掉缓存的账号、重连实时、马上诊断一次。设置的 Slack 组和诊断里失败的「Slack 登录」都有按钮。
  - 手机上的提醒：私信给自己的提醒不再写 `sidekick approvals`，改成「草稿已经在这个对话的输入框里，点链接过去发出或删掉」。
  - 通知开关挪进设置：macOS 通知、Slack 私信提醒；菜单栏 app 自己弹的通知也照这个开关。
  - 处理前过滤（`intake.ts`，在启动 agent 前判断，不花钱）：不处理某些人的消息、某些频道里的 @，命中的照样建任务、直接结成「按规则跳过」，可以「仍然处理」；下班时间只收不处理，任务记下 `not_before`，到上班时间再跑，可以「现在处理」。我在面板里的操作不受下班时间限制。
  - 首次设置清单：主页「开始用 sidekick」，按诊断结果打勾（登录 Slack、写分身、允许通知），都过了就不再出现。
  - README 截图：`docs/images/`，用假数据和临时 HOME 拍，不含公司信息。
- 终端桥接不再收命令字符串（2026-11-17，会话 299d615c）：「接管」原来把拼好的命令交给菜单栏 app，app 只检查开头是不是 `claude --resume`，面板页面被攻破时可以在后面接 `; 其他命令`。现在 daemon 给参数列表，`WebPanel.swift` 检查头两个是 `--resume <会话 ID>`，再逐个加引号拼命令；「在 Claude Code 里继续」和「升级」本来就是这样。页面再也传不进可执行的字符串。
- 公司包（2026-11-17 定方向）：公司已有内部的 Claude Code 插件市场（每个 skill 一个插件）。sidekick 跑任务时只读工作区设置（`--setting-sources project,local`），同事装的插件进不了运行，所以公司包做成给同事自己用的 sidekick 插件，放在公司那边：装好或升级 sidekick、把公司统一的 deny 规则和按公司工具调过的 Slack 流程写进工作区、陪着写分身。等本仓公开（安装脚本才能下载）后再提，草稿先给使用者看。本仓不写公司仓库和内部插件的名字。
- 提效（2026-11-18，使用者提出，会话 47b9cf72）。依据是 11-13 起的账本和运行日志：
  - 同一对话的追问：每条都重跑、接着同一个会话，越跑越贵（「好了」「欧克」「那你发吧」「hao wo kankan」四次 $0.43 → $1.89）。现在等对话停一分钟再跑，连着几条合成一次；已处理完的对话里的收尾话（好了、欧克、哈哈、emoji）只记下、不重跑（`intake.ts`）。
  - 每次运行只装需要的（`handle.ts` ToolSet）：原来带着 Claude Code 全部内置工具和 75 个 claude.ai 连接器，一轮 65.7k token；57/84 次运行先花一轮 ToolSearch 找 sidekick 自己的工具，约一半花一轮 `cat SKILL.md`。现在默认只给 Bash、Read、Grep、Glob 和 sidekick 的工具，一轮 33k；消息里有 Slack、GitHub 以外的链接才带连接器；skill 和分身一样放进系统提示。会话只升不降。同两条历史消息试跑：$0.43 → $0.23，$0.87 → $0.19。工作区的 CLAUDE.md 留着（约 9k，agent 找仓库靠它）。
  - PR：team btp、team lemonade 的人发 PR 来直接 approve，回「已 approve ✅」不经审批（profile 的 `autoReply`，代码判断发信人和原文，`mcp.ts`）；其他人的快速 review 后 approve。规则写在工作区的决策模型里。
  - 要我拍板的事：起草 2–3 条候选回复（`propose` 的 `options`），半托管时我在审批卡上挑一条发；全托管时 `text`（推荐的那条）直接发出，其余候选和 `commits`、`todo` 随副本私信我（2026-12-15，使用者提出，会话 1f5172e6）。只能我定的事 `propose` 带 `hold: true`，全托管也等我挑。
  - 「在 Claude 里继续」（原名在 Claude Code 里继续）也在通知上；我在 Slack 里删掉草稿时，弹一条通知给这个按钮。
  - 只在重试 API 的运行（断网、睡眠）5 分钟就停，10 分钟后再跑，不算失败；原来要等满 40 分钟超时，还连试三次。
  - 派活时带 Slack 消息链接，任务挂到那个对话上，回复走审批卡发进那个 thread。
- 提效第二轮（2026-11-19，会话 47b9cf72，借鉴 DeepSeek 的 Super-agent 文章：规则判断得了的不交给模型，模型要查的事实先查好放进上下文）：
  - 运行前查好的事实（`facts.ts`）：发消息的人在不在 profile 的 `autoReply` 里提到的 Slack 用户组里（缓存一小时），消息里 GitHub PR 的状态、作者、review 状态、使用者 review 过没有（`gh pr view`，最多 3 个），写在 prompt 末尾。原来每个 PR 请求要 agent 自己跑两次 `slackcli usergroups read` 和一次 `gh pr view`。查不到的不写，agent 照旧自己查。
  - 收尾话开头的新对话直接按规则跳过（`intake.ts`）：60 个对话里有 3 个是「欧克」「:+1:」「好了」，agent 都判了不用回，共花 $5.4。只有一个 @、没有别的字不算收尾：那是请我看 thread。
- 忽略一个 thread（2026-11-20，使用者提出，会话 47b9cf72）：任务详情里「忽略这个 thread」。之后那个 thread 的新消息照样记在这个任务下，但不重开、不跑、不通知，不受合并时长限制，任务取消了也一样（`tasks.muted_at`，`intake.ts`）；「恢复处理」后只管之后的消息。点的时候正在跑或排队的停下，已有的回复卡片留着。只给 thread（thread 里的消息、频道里 @ 我的消息）：私信不在 thread 里时，忽略对话等于忽略这个人，那用跳过规则。原来只能「取消任务」，下一条消息又会建新任务。
- 还没做：
  - 公司包的 PR（见上一条）。
  - 开发者签名：没有签名，「登录项」里显示的是 sidekick 这个可执行文件而不是 Sidekick.app。有了 Developer ID 和公证才能回到 SMAppService，Gatekeeper 也不用担心。
  - 花费上限：每天超过多少就只收不处理。
- 个人 profile 放进二期。

**Phase 5：Linear**（2026-12-18 起，设计见 §4「Linear」，选型见 [adr/0005](adr/0005-linear-relay.md)）

- **5.0 验证**（脚本级，不进 daemon；2026-12-18 已实测，结论见 adr/0005 末尾）：relay 部署到使用者的 Cloudflare；使用者建 Linear app；`scripts/linear-probe.ts` 换 token、连 relay，收到事件立刻发一条 `thought`。要实测 adr/0005 末尾的六项：client credentials 够不够、最小 scope、载荷字段、`Linear-Delivery` 重试时变不变、超过 10 秒和 30 分钟后能不能恢复、被 @ 时的通知类型。过关：六项都有结论，写进 adr/0005。
- **5.1 派活**（2026-12-18 实现并实测：派活、追问、停止在真 Linear 和 T3 上跑通；睡眠中派活、别人派活被婉拒两项使用者决定先不实测，单测覆盖）：daemon 接 relay、交给 T3、`sidekick linear show / say / guide`、允许名单、状态同步、追问和停止、干活时防睡眠、诊断。过关：在手机上派一个 issue 时电脑在睡，醒来后处理完，结果和 PR 链接回到 Linear；追问回到同一个会话；别人派的被婉拒；之后真实用一周。
- **5.2 @我**：读通知收件箱、分诊、回评论走托管模式。过关：同事 @ 使用者的评论一分钟内进 sidekick，回复按托管模式发出。
- **5.3 推广**：`sidekick linear relay deploy`、面板里的 Linear 设置和诊断、README。面板部分 2026-12-18 随面板重做完成：「连接 → Linear」看中转、token、待处理数，改允许名单和 team 目录，原生弹窗换凭证，列出 Linear 的诊断项；没配的显示设置步骤和一段可以复制给 agent 的请求。剩 `relay deploy` 和 README。

## 12. 待你拍板

已定（2026-11-13）：

- **Slack 原地派活**：用专用 emoji，实现见 §4。
- **手机上**：Slack 给自己发提醒，见 §8。
- **名字**：sidekick（搭档、小跟班），工作名 deputy 太正式。
- **权限模式用 auto**：三档授权落到 auto 分类器、ask 规则、deny 规则上，见 §2。
- **工具权限交给 auto**：工作 profile 不加 ask 规则，只留 deny，见 §2。
- **Slack 不分段**：每条私信 / @ 我直接交给 Opus 5.6 medium 处理，见 §5。
- **Slack 只收私信和 @ 我**：thread 里其他人的回复先不管，见 §4。
- **推广时仓库公开**（2026-11-16，会话 299d615c）：本仓不含公司信息即可公开；公司统一的东西做成公司包，放进公司 org。
- **Slack 上不加 reaction**（2026-11-16，会话 299d615c）：处理中不在原消息上留标记，见 §5。
- **同一对话一个任务、一个会话**（2026-11-16，会话 299d615c）：时间窗可设，默认 thread 不限时、私信 2 小时，见 §5。
- **做成单个 app**（2026-11-16，会话 299d615c）：安全评审通过后，安装方式只剩 Sidekick.app，见 §11 Phase 4。

还没定：

1. **profile 位置**：放在工作区的 `sidekick/profile.yaml`（目录名跟着项目名走）。你没有异议的话就这么定。
2. **daemon 语言**：TS + Bun。这偏离了「本地服务用 Rust」的喜好，理由见 [adr/0002](adr/0002-daemon-ts-bun-app-swift.md)。你没有异议的话就这么定。
