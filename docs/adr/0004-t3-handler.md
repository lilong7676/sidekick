# ADR 0004：交给 T3 Code

- 状态：已实测（2026-12-16，T3 Code 0.1.16）
- 设计见 [plan.md](../plan.md) §5「交给 T3 Code」。

## 背景

`handler: desktop` 绕了很多路：一个 inbox 会话、后台的 `sidekick wait`、一池待命会话、补位卡。原因只有一个：Claude 桌面 app 不让外面的程序开会话，也不让往会话里发消息。T3 Code 是另一个能跑 Claude Code、Codex 的宿主，使用者想拿它比一比，所以先看它能不能省掉这些绕路。

## 结论

能。T3 没有给第三方用的插件机制，但它自带的 `t3` 命令足够用，接 T3 只需要在 Sidekick 里加一个 handler，T3 那边什么都不用改。

1. **没有插件机制。** T3 里出现的 plugin 都是它代管的 Claude Code、Codex 插件。上游关于扩展系统的提案都已关闭，用户文档里也没有对应的页面；维护者说过不承诺稳定的公开 SDK。要改界面只能 fork 前端，每次升级都要 rebase，不考虑。
2. **`t3 thread start / send / show / list` 不用登录授权**，只要在跑 T3 的那台机器上。在 launchd 那样的最小环境里（只有 `HOME`、`USER` 和系统 `PATH`）也能用，所以 daemon 可以直接调。
3. **T3 没在运行时，命令立刻退出 1**，stderr 是 `No running T3 Code server uses <目录>. Start T3 Code, then retry.`，不会卡住。没装 T3 的后台服务时，T3 跟着桌面 app 起停。
4. **其他错误也是退出 1**：路径不是 T3 的项目时报 `No T3 Code project matches '<路径>'`，会话不存在时报 `The thread was not found.`。要看 stderr 才分得清。
5. **`send` 给忙着的会话会排成下一轮**，不打断：第一轮 `sleep 40` 时发进去的第二条，等第一轮回完才开始。
6. **`show <id> --json` 给出 `thread.archived`**，用它判断旧会话还能不能接着用。
7. **命令行开的会话，权限跟 T3 的「新会话默认权限」**（默认 Full access，项目可以单独设），模型跟 T3 的默认模型。`thread start` 没有设权限的参数，Sidekick 也不传。
8. **T3 给每个会话注入 `T3CODE_THREAD_ID`**（还有 `T3CODE_CLI_PATH`）。`sidekick desk-guide` 靠它判断自己在 T3 里，`sidekick claim` 靠它知道认领给哪个会话。
9. **会话里的 agent 能用 T3 的工具管自己**：`t3_thread_update` 改名、`t3_thread_group` 放进分组都成功；`sidekick`、`slackcli`、`gh` 在会话里都能跑，工作区的 skill 也看得到。
10. **AskUserQuestion 在命令行开的会话里能用**：`thread start --wait` 退出 2，`t3 thread list` 显示 `needs input`，在 T3 里点选或者 `t3 thread send` 都算回答。

## 取舍

- **不做 inbox 分诊。** 桌面 app 下，inbox 会话自己点掉「帮我点一下 PR」这类请求，不开会话。T3 下每个对话都开一个会话，skill 里本来就写了 thread 会话遇到这类请求也直接点完回 done，代价只是多一个会话。
- **认领复用 `waiters`，pid 填 0**，不加新列。这样读认领的 thread、判断「回我的话」、接手时点表情都和桌面会话共用一套代码。
- **只加选项，不动桌面 app 的路径。** 使用者可能还会回到 Claude 桌面 app，所以 `desktop` 相关的代码、用法和 skill 都不改，切回去只是换个设置。
