<p align="center">
  <img src="app/Resources/AppIcon.svg" width="96" alt="sidekick icon">
</p>

<h1 align="center">sidekick</h1>

<p align="center">
  A macOS menu bar agent that drafts your Slack replies with Claude Code, and sends nothing without your approval.
</p>

<p align="center"><b>English</b> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <img src="docs/images/inbox.png" width="400" alt="Inbox: two replies waiting for approval right on their cards, each with the agent's conclusion, the draft and its reason">
  <img src="docs/images/approval.png" width="400" alt="A task: the agent's conclusion, the reply draft to edit or approve, its reason, and Continue in Claude">
</p>

sidekick watches your Slack DMs and the messages that @-mention you. For each one, an agent running on [Claude Code](https://code.claude.com) decides whether you need to reply, checks the facts (it can read your code), and drafts the reply. You approve it in the panel, or edit and send it from Slack yourself.

> The interface follows your Mac's language, English or Chinese; switch it in Settings → Language. What the agent writes for you (conclusions, reasons, summaries) is in Chinese for now, and its Slack replies follow the language of the conversation.

## How it works

```
a DM to you, or a message that @-mentions you (read in Slack or not)
  → the agent (Claude Code, one session per conversation): does this need a reply?
    if so, it checks the facts and drafts one → approval card; the draft also waits in Slack's message box
  → you approve it in the app, or edit and send it yourself in Slack → the card closes
```

- **Approvals first.** By default every reply waits for you. Full auto mode sends replies on its own, for when you're on leave or at lunch. It can switch on by schedule, and every auto-sent reply is copied to you.
- **Your persona.** Tell it who you are, what you own, how you talk, and what it must never promise for you. Don't want to write it by hand? Copy a prompt and let your own Claude Code interview you and write it from the replies you've corrected.
- **Signed replies.** A grey line above each reply it sends says an assistant drafted it, and whether you had approved it. You can reword it in settings.
- **One conversation, one task.** Follow-ups in a thread or a DM join the same task and resume the same Claude session, with a single approval card per conversation.
- **Rules before the agent runs, at no cost.** Skip certain people or channels; outside working hours, take messages in but work on them later.
- **Hand over to yourself.** Not happy with a draft? "Continue in Claude" opens the task's session, with everything it looked up, in the Claude desktop app or Claude Code in Terminal. It is on the task, on its notifications, and offered when you delete a draft in Slack.
- **Local.** The task ledger, your persona and your settings stay on your Mac.
- **Linear, optionally.** Delegate an issue to your own Linear app, or @-mention it, and a thread in [T3 Code](https://t3.codes) works on it, with progress and the result back in Linear. It takes a small relay in your own Cloudflare account; see [docs/setup.md](docs/setup.md#7-linear-optional).

## Install

**Let your agent do it.** [docs/setup.md](docs/setup.md) is written for an AI agent to follow, from install to Linear. Tell yours: "Read https://github.com/lilong7676/sidekick/blob/main/docs/setup.md and set up sidekick for me. Ask me whenever a step needs me."

Requirements: a Mac with Apple silicon (macOS 13 or later), [Claude Code](https://code.claude.com) installed and signed in (`~/.local/bin/claude`), and Google Chrome (or Edge, or Brave) for signing in to Slack. You need neither Bun nor this repository: the daemon and slackcli are compiled into Sidekick.app.

1. Run this in Terminal. It downloads the latest release, verifies it, puts Sidekick.app in Applications and opens it. Downloaded with curl, the app carries no quarantine flag, so macOS won't block it.

   ```bash
   curl -fsSL https://raw.githubusercontent.com/lilong7676/sidekick/main/scripts/install.sh | bash
   ```

2. On launch the app installs the daemon as a LaunchAgent (`~/Library/LaunchAgents/local.sidekick.daemon.plist`), and macOS will say a background item was added. If the panel can't reach the daemon, open System Settings → General → Login Items, turn on sidekick under "Allow in the Background", and reopen Sidekick.
3. Click ✨ in the menu bar and choose a folder as the workspace. The agent runs there and can read the code in it, so the parent folder of your repositories is a good choice. A folder without `sidekick/profile.yaml` gets a profile, a Slack workflow and a persona template.
4. "Get started" on the home page walks you through the rest:
   - Sign in to Slack once, in a separate Chrome window that the button opens. It is not your everyday browser: Chrome won't let sidekick read the sign-in from your own profile. The window keeps the session, so when it expires, one click signs you in again.
   - Write your persona.
   - Allow notifications.

   Then pick a past message and do a "Dry run" to see what it would have done.

If something is off, open Settings → Diagnostics. Every failing check says how to fix it.

### Upgrade

When a new version is out, the panel shows "New version x" at the top. Click it, then "Upgrade": Terminal reruns the install command, and the new version opens. Running tasks are queued again and resume within seconds. Rerunning the install command yourself does the same.

## Using it

Left-click ✨ for the panel; right-click for a separate window, restarting the daemon, and launch at login. Pending approvals show up as notifications you can approve or deny right there. The draft also waits in Slack's message box: send it from Slack, edited or not, or delete it, and the card in sidekick closes on its own.

A busy thread you are done with: open its task and click "Mute thread". New messages there are still recorded with the task but never handled, until you unmute it.

Slack is polled every 5 minutes. Realtime mode (Connections → Slack) handles new messages within seconds over Slack web's own websocket, and falls back to polling when that misbehaves.

### Connections and settings

<p align="center">
  <img src="docs/images/connections.png" width="400" alt="Connections: Slack with realtime mode, sign-in and who handles it; Linear and its relay">
  <img src="docs/images/settings.png" width="400" alt="Settings: replies, which messages, notifications, model, Continue in Claude, workspace, language, diagnostics">
</p>

When T3 Code handles Slack, the first tab is a **board** instead of the inbox (the screenshot above shows the inbox). It sorts the threads you have open in T3 Code into three columns: waiting for you, under way, and waiting for others. A question a thread asked you is answered right on its card, with one click or a line of your own; you can undo it for 5 seconds, then it goes back to that thread. Sonnet finds the questions by reading a thread once it has been quiet for two minutes, on your own Claude Code plan. Diagnostics shows how often that ran in a day and what it cost.

Connections has a card for each place work comes from or goes to: Slack (sign-in, realtime mode, polling, who handles it), Linear (who may hand work over, which project each team's issues run in, the relay and credentials) and T3 Code.

In Settings you can:

- switch the interface language: follow the system, 中文 or English (Language);
- turn full auto on a schedule, e.g. 12:00–13:30 on weekdays, or reword or turn off the signature line (Replies);
- set which messages to skip, the working hours, and how long a conversation keeps its task: a thread with no time limit and a DM for 2 hours by default (Which messages);
- set which notifications you get: macOS notifications, and a Slack DM to yourself that reaches your phone (Notifications);
- choose where "Continue in Claude" opens: the Claude desktop app or Terminal (Continue in Claude).

The panel also opens in a browser at `http://127.0.0.1:47321`. The first time, paste the `token` from `~/.config/sidekick/runtime.json`.

## Command line

With the app installed, the CLI is `/Applications/Sidekick.app/Contents/Resources/bin/sidekick`; from source, `bun src/cli.ts`:

```bash
sidekick tasks                  # open tasks
sidekick approvals              # waiting for approval
sidekick approve <id>           # approve; --text-file rewrites the reply
sidekick deny <id> --note "…"   # deny; with a note the agent tries again
sidekick add "something to do"  # give it a task by hand
sidekick takeover <task>        # pause a task and print the command to drive its session yourself
sidekick task <task>            # task details
sidekick doctor                 # the same checks as the panel's diagnostics
```

## Build from source

You need [Bun](https://bun.sh) and the Xcode command line tools.

```bash
cd app && make install && make run   # compile the daemon and slackcli, assemble Sidekick.app, install and open it
cd app && make zip                   # the same app/build/Sidekick-v<version>.zip a release ships
```

How it's put together: a Bun daemon (task ledger in SQLite, local HTTP API and the web panel), a Swift menu bar app that hosts the panel and keeps the daemon running as a LaunchAgent, and [slackcli](https://github.com/lilong7676/slackcli) for Slack. Pushing a `v*` tag builds a release with GitHub Actions. Design notes live in [docs/plan.md](docs/plan.md) and [docs/adr/](docs/adr/) (in Chinese).

## Privacy and disclaimer

- sidekick keeps no data off your Mac and collects nothing. Messages and code it reads go to Claude through your own Claude Code, as any Claude Code session does.
- Slack access goes through slackcli with a Slack web session, the one you sign in to in sidekick's own Chrome window, and in realtime mode Slack web's internal websocket. These are not official Slack APIs: they can break, and your workspace's policies may not allow them. Check before you use it at work. Provided for personal learning and research.
- Replies go out under your name. In the default mode they wait for your approval; in full auto mode they don't, and what is sent is your responsibility.

## License

[MIT](LICENSE)
