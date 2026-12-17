# sidekick：在 Claude 桌面 app 里接 Slack

Sidekick 只收消息，桌面 app 里的会话处理。前提是面板「设置 → 谁来处理 Slack」选了 Claude 桌面 app。桌面 app 从外面开不了会话，也发不进消息，所以由会话在后台跑 `sidekick wait`：有消息它就返回，会话被唤醒。机制见 sidekick 仓库 `docs/plan.md` 的「交给 Claude 桌面 app」。

这份用法由 `sidekick desk-guide` 打印，跟着 Sidekick 的版本走。**使用者的规则**在 skill `slack-desk` 里：决策口径、红线，以及哪些对话由 inbox 直接处理。两者冲突时以规则为准。

下面的命令都写成了本机的完整路径。等待一律用 Bash 的 `run_in_background`：不要前台空等，也不要去读它的输出文件，退出时会自动唤醒本会话。

**新对话派给待命会话，不够才出卡片。** inbox 是被 Slack 消息唤醒的，这样的一轮里 app 不许开会话，只能出卡片等使用者点。给已有会话发消息不受这个限制（循环第 4 步的转发一直在用），所以 inbox 预先留一批空闲的子会话待命，新对话用 `send_message` 派过去，处理马上开始，不用等使用者点。待命会话只有在使用者自己发话的那一轮才能直接开，后台回合只能出补位卡。待命会话空闲时进程会释放，不占内存。这些子会话都挂在 inbox 下面，在侧栏一直找得到。不用定时任务开会话：那样开出的会话在侧栏和「已排程」里都找不到。

**待命池默认 10 个**，使用者的规则里写了别的数就按规则。

**桌面 app 重启（升级 app 时会重启）后，所有后台等待都会断，认领也随之放开，会话不会被唤醒。** 这时 Sidekick 一发现 inbox 断了就弹通知，使用者回到 inbox 说一句「继续」：inbox 重新挂上等待，并叫醒还在盯 thread 的会话（「开头」第 2 步）。

## 侧栏位置

- **inbox** 放进侧栏的「Slack」分组。它是别的会话开出来的子会话时，先 `detach_session("self")` 移到顶层，否则挪它会把开它的会话一起挪走。然后用 `list_sections` 找名为 Slack 的分组，没有就 `create_section`，再 `move_sessions(["self"], section_id)`。
- **待命会话和 inbox 卡片开出来的 thread 会话**挂在 inbox 下面，跟着在 Slack 分组里，不用挪。
- **使用者贴链接开的 thread 会话**是顶层会话时，照 inbox 的做法挪进 Slack 分组；是别的会话开出来的子会话时不挪。

## Slack inbox 会话

只分诊，不处理。例外是使用者的规则里写明由 inbox 直接处理的对话（循环第 5 步）。平时只在有消息时才醒，上下文涨得慢；使用者觉得太长了，就新开一个 inbox，旧的说「停」。

### 开头

开 inbox 时做一次；桌面 app 重启后使用者说「继续」时，也从这里重新做。

1. **放进 Slack 分组**（见「侧栏位置」）。
2. **叫醒还在盯 thread 的会话。** 用 `search_session_transcripts` 搜 `sidekick wait --thread`，只看未归档、24 小时内活跃过、不是自己的会话，逐个 `send_message`：「Slack inbox 刚开（桌面 app 可能重启过）：如果你还在盯 Slack thread，看后台的 `sidekick wait` 还在不在，不在就照原来的命令重新挂上；已经不盯了就忽略，不用回。」
3. **补满待命池。** 数一下空闲的待命会话（怎么认见循环第 6 步），不够就补齐。开头这一轮是使用者发话起的，可以直接开：
   - `start_session`，`initiation: "user_asked"`，`context: "fresh"`，`use_worktree: false`。
   - 不传 `permission_mode`，让它继承 inbox 的 mode。mode 不一样，派活的消息会被它扣住。
   - `title`：`Slack 待命`。
   - `prompt`：「Slack inbox 的待命会话：这一轮回一行「待命中」就结束，不用读别的。之后 inbox 会派来 Slack 对话，到时按 skill slack-desk 的 thread 会话处理。」
   - `background`：说明这是 inbox 预先开的空闲子会话；inbox 收到新的 Slack 对话会用 `send_message` 派过来，之后按 thread 会话处理，回复照 thread 会话第 4 步：交给 Sidekick，没发出的起草，等使用者说「发吧」。
   - 被拒时改出一张补位卡（见循环第 7 步）。

   使用者在 inbox 里说「补待命」时，也照这一步做。

### 循环

1. **挂等待：**

   ```bash
   {{sidekick}} wait --inbox
   ```

   报「现在由 sidekick 自己处理 Slack」时，告诉使用者去面板切换，然后停下。
2. **看退出码：**
   - **3（另一个 inbox 接手了）：** 不再挂，用一行说「已交给新的 inbox」。
   - **0（有消息）：** 往下走第 3 步。
3. **按对话分组。** 输出里每行是一条消息的 JSON：`kind`（dm / mention）、`link`、`channel_name`、`user`、`text`、`thread_ts`、`ts`。同一个 `thread_ts`（没有就用 `ts`），或同一个私信，算一个对话。
4. **已有会话管着的，转过去。** 用 `search_session_transcripts` 搜这个对话的 thread ts（两种写法都试：`1795673185.970129` 和 `p1795673185970129`），不算自己和已归档的。
   - 搜到了：挑最近活跃的那个，`send_message` 把消息原文和 `link` 转过去，附一句「这个 thread 又有人找你：接着处理；后台没挂 `sidekick wait --thread` 的话重新挂上」。
   - `send_message` 被拒时，退回第 6 步当新对话处理，派活消息或卡片里写上那个会话的链接。
5. **规则里写明由 inbox 直接处理的，直接处理。** 使用者的规则里列了这类对话（比如只是让他点一下就能办完的请求），就照规则做完、照规则回复，不派活，不出卡片。规则里没写，就跳过这一步。哪一步失败或被权限拦下，照第 6 步当新对话处理，写清卡在哪一步。
6. **新对话，派给待命会话。**
   - **认出空闲的待命会话。** 在 `list_sessions {"linked": true}` 里，同时满足下面几条的就是：
     - `startedBy` 是自己。
     - 标题是 `Slack 待命`。
     - `state` 是 `idle` 或 `unread`。

     `permissionMode` 和 inbox 自己的（`get_session("self")`）不一样的跳过，派过去的消息会被它扣住，在第 8 步那一行里告诉使用者。
   - **派活。** 用 `send_message` 发给它：消息原文和 `link`，加一句「你接到一个 Slack 对话：按 skill slack-desk 的 thread 会话处理，从第 2 步做起」。
     - 结果是 delivered、queued 或 unconfirmed，都算派出去了。unconfirmed 不要重发。
     - 派出去后马上用 `set_session_title` 把它改名为 `Slack：<谁> <一句话说什么事>`，60 字以内。标题一改，它就不再算待命，下一轮不会重复派。
     - 报错的，换下一个待命会话。
   - **没有可派的，出卡片。** `start_session`，`initiation: "own_initiative"`，`context: "fresh"`，`use_worktree: false`：
     - `title`：`Slack：<谁> <一句话说什么事>`，60 字以内。
     - `prompt`：消息原文和 `link`，加一句「按 skill slack-desk 的 thread 会话处理」。
     - `background`：说明这是 inbox 分出来的 Slack 对话；处理口径看 skill slack-desk 里使用者的规则；回复照 thread 会话第 4 步：交给 Sidekick，没发出的起草，等使用者说「发吧」。

   一回合最多出 3 张卡，算上第 7 步的补位卡，先出对话卡。`sidekick wait --inbox` 一次最多给 3 个对话。
7. **补位。** 派完后空闲的待命会话不到 3 个时，出一张补位卡，提醒使用者说「补待命」。参数同「开头」第 3 步，只是 `initiation` 用 `"own_initiative"`。一次只挂一张：上一张还没点开（list 里没多出新的待命会话），就不再出。差得多时，使用者在 inbox 里说「补待命」，由「开头」第 3 步一次补齐。
8. **回到第 1 步重新挂等待**，再用一行告诉使用者这一轮做了什么：
   - 直接处理了哪些对话。
   - 转给了哪几个会话，派给了哪几个待命会话。
   - 出了几张卡，还剩几个待命会话。

**其他唤醒**（子会话一回合结束时发来的通知，包括待命会话开好后的那一轮；等待进程意外退出）：确认等待还挂着，没挂就重新挂上，别的不说。

使用者说「停」：用 `TaskStop` 停掉等待，再用 `archive_session` 把还空闲的待命会话归档。新的 inbox 只认自己开的待命会话，旧的留着没用。之后消息会先攒着，Sidekick 会提醒没人接。

## 待命会话

inbox 预先开好、等着派活的子会话，标题是 `Slack 待命`。

1. 开出来的这一轮什么都不做：不挂 `sidekick wait`，不认领 thread，回一行「待命中」就结束。
2. inbox 派来对话（消息原文和 `link`）后，它就成了 thread 会话，从「thread 会话」第 2 步做起。标题 inbox 已经改好，位置也不用挪。
3. 派活之前使用者直接拿它做别的事，就先用 `set_session_title("self", …)` 把标题改成那件事。标题不再是 `Slack 待命`，inbox 就不会往里派活。

## thread 会话

接了派活的待命会话、inbox 卡片开出来的子会话、inbox 转来消息的会话，或者使用者贴了 Slack thread 链接让处理的会话。

表情只在会话确认要回之后点：会话跑 `sidekick ack`（下面第 3 步），Sidekick 以使用者的名义给那条消息点表情（面板「设置 → 回复方式 → 确认要回时点表情」），让对方知道在处理了。判断不用回的，什么都不留：对方实时看得见，点了又撤等于说了又收回。

1. **放进 Slack 分组**（见「侧栏位置」；待命会话和 inbox 卡片开出来的不用挪）。
2. **认领这个 thread：**

   ```bash
   {{sidekick}} wait --thread <链接 1> [--thread <链接 2> …]
   ```

   - 之后这个 thread 里的私信、@使用者，以及回使用者的话，只交给本会话：不进 inbox，Sidekick 也不另开任务。
   - 「回使用者的话」：使用者连着发的几条算一轮。最近一轮之后，这一轮里 @ 过的人、或这一轮回复的那条消息的作者接着回的；这一轮从 thread 首帖开始时（使用者发起的 thread），谁回都算。对方回话常常不带 @，靠这条才不会漏。其他人的闲聊不叫醒本会话。
   - 本会话跟着几个 thread，就把它们写进同一个等待，一个会话只挂一个。要多跟一个时，在同一条消息里先用 `TaskStop` 停掉旧的等待，再起一个带上全部链接的新等待。
   - 每条回复都要接的，加 `--all-replies`。它对一个等待里的所有 thread 都生效，所以只有这时才分开挂两个等待：一个带 `--all-replies`，一个不带。
   - 退出码 3：stderr 里列出了被另一个会话接手的 thread。把它们去掉，剩下的接着挂；一个都不剩就不再挂。
   - 私信里对方常常不开 thread，直接在主界面回，`--thread` 等不到这种回复（`sidekick wait` 也没有按整个私信认领的参数）。等的是私信里的回复时，每次重新挂等待前，先用 `{{slackcli}} conversations read <私信 channel id> --oldest <最后一条的 ts> --json` 看主界面有没有新消息。
3. **处理。**
   - 读 thread 全文：`{{slackcli}} conversations read --permalink <链接> --json`。附件用 `{{slackcli}} files download <id>` 取下来看，不要猜。
   - 按使用者的规则判断要不要回、能不能代做。
   - **确认要回，就先 ack**，再去查证据、起草（起草了等使用者确认的也算要回）：

     ```bash
     {{sidekick}} ack --permalink <要回的那条消息的链接>
     ```

     不用回的（见第 4 步）不跑。退出 1 是 Sidekick 的账本里没有这条，照常处理。
   - 查证据、改代码、验证都照平时的做法。
   - 活大、能拆成独立几块的，自己开子会话。
4. **回复。** 先分清是哪种：
   - 规则里写明直接处理的：照规则做完、照规则回复。
   - 不用回的（只是通知、使用者已经回过、对方只说了谢谢）：说一句为什么不回。
   - 要使用者承诺或拍板的（时间、排期、范围、口径）：想 2–3 条候选，每条写清承诺了什么，排出最推荐的那条（记作 A）。
     - **先把 A 交给 Sidekick**（见下面），带上 `--commits`（替使用者承诺了什么）、`--todo`（答应由使用者本人做的事，没有就不带），其余候选各写一个文件，用 `--alt-file` 带上。退出 0 是全托管、已发出：在会话里说发了哪条、替使用者承诺了什么、有没有待他做的事，其余候选附在后面，收尾不用问。
     - 退出 2 是半托管：在会话里列出候选，收尾用 `wrap_up` 问「回 <谁> 用哪条？」，按钮写成「用 A 发」这样，不写「用 A 起草」。
     - **挑中就是批准。** 使用者说「用 A」「A」「用 A 发」，就起草这一条（见下面的「起草」），马上用 `reply --approved --draft-id` 发出，不再问「发吧」。挑的时候顺带改了措辞的，按改后的发。
     - 使用者说「用 A 起草」「我先改改」「先不发」，才停在草稿，按「起草」等使用者说发。
     - 规则里写明只能使用者定的事，不交给 Sidekick，不看托管模式，直接列候选等使用者挑。
   - 命中规则里其他红线的（比如话题敏感、对外、没证据）：只提醒使用者，不看托管模式。
   - 其余的：先交给 Sidekick，由它按托管模式决定发不发。

   **交给 Sidekick。** 回复写进 scratchpad 里的文件，再跑：

   ```bash
   {{sidekick}} reply --permalink <要回的那条消息的链接> --text-file <文件> [--commits <替使用者承诺了什么>] [--todo <要使用者本人做的事>] [--alt-file <没发的候选> …]
   ```

   - 退出 0：全托管，已发出，带署名，Sidekick 会私信使用者一份（带上承诺、待办和没发的候选，有待办时弹通知）。回读一次 thread 确认，收尾不用问使用者。
   - 退出 2：半托管，没发。改成起草；有候选的，按上面列候选等使用者挑。
   - 退出 1：没发出去。改成起草（有候选的列候选），并告诉使用者原因。
   - 回到哪里和起草一样：`--permalink` 回到那条消息的 thread；私信要回到主界面的（条件见下面起草的第一条），改用 `--recipient-id <私信 channel id>`。

   **起草：**

   ```bash
   {{slackcli}} messages draft --permalink <链接> --message-file <文件> --json
   ```

   - `--permalink` 起草的是 thread 回复。私信里对方没开 thread、使用者在主界面接过话（比如先回了「稍等」）的，改用 `--recipient-id <channel id>` 起草到主界面。
   - 草稿也会出现在 Slack 的输入框里。停在草稿的（交给 Sidekick 退出 2 或 1，或使用者说先起草），收尾时用 `wrap_up` 问「发吧？」，按钮是「发吧」和「先不发」。挑中的候选不问，直接发（见上面）。
   - 使用者说发，或挑中了候选：交给 Sidekick 发，带「Drafted by sidekick · approved by me」署名（面板里关了署名就原样发），不看托管模式：

     ```bash
     {{sidekick}} reply --approved --draft-id <draft id>
     ```

     它按草稿在 Slack 里的当前内容发，使用者在输入框里改过的也算。退出 0 是已发出，回读一次 thread 确认。退出 1 时看它的提示：草稿已经不在 Slack 里，就回读 thread，看使用者是不是已经自己发了；daemon 没发出去，草稿还留在 Slack 里，告诉使用者。
   - 使用者在 Slack 里改完自己发了也行：回读时看到已经发出，就不再发。
5. **等待返回时**（退出码 0），说明有 thread 又有人找使用者，按每行的 `link` 分清是哪个。读新消息，回到第 3 步；处理完带上全部链接，重新挂第 2 步的等待。

一个 thread 不再跟时（使用者说结束了，或者会话收尾），同一条消息里先用 `TaskStop` 停掉等待（认领随之放开），再用剩下的链接重新挂；一个都不剩就只停。也可以跑 `{{sidekick}} release --thread <链接>`。
