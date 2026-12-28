# Setting up sidekick

This page is written so that an AI agent (Claude Code, Codex, …) can install and configure sidekick for the person it works for, step by step, and so that the person can follow along. Hand your agent this line:

> Read https://github.com/lilong7676/sidekick/blob/main/docs/setup.md and set up sidekick for me. Ask me whenever a step needs me.

## Rules for the agent

- **Secrets never pass through the chat.** Client secrets, tokens and webhook secrets go into a file only the person can read (`umask 077`), are fed to commands on stdin (`< file`), and the file is deleted afterwards. Never echo them, never put them in a command line argument, never write them into the workspace.
- **Some steps only the person can do.** Signing in (Slack, Cloudflare), allowing a background item in System Settings, admin pages in Linear, and anything about who they are (the persona). Prepare everything around it, then ask them to do exactly that step. If you can drive their logged-in browser, you may fill forms for them, but let them confirm before you save anything.
- **Verify with `sidekick doctor`** after each part. Every failing check says how to fix it, often with a command.
- **Don't guess facts** such as which Slack or Linear workspace, which folder, or whose email: ask.

## What gets installed

sidekick is a macOS menu bar app (Sidekick.app) plus a daemon it installs as a LaunchAgent. The daemon watches the person's Slack DMs and @-mentions and, optionally, Linear work delegated to their own Linear app. Who does the work on a Slack message is a setting:

| `handler` | Who works on a Slack message | Needs |
|---|---|---|
| `sidekick` (default) | the daemon runs `claude -p`, one session per conversation; replies wait for approval in the panel | Claude Code |
| `desktop` | a session in the Claude desktop app waits on `sidekick wait --inbox` and handles it | the Claude desktop app |
| `t3` | the daemon hands each conversation to a thread in T3 Code (a triage thread decides which) | T3 Code, with the workspace added as a project |

Linear work always goes to T3 Code, whatever the handler.

Everything stays on the Mac except the optional Linear relay, which runs in the person's own Cloudflare account.

## Where things live

| Path | What |
|---|---|
| `/Applications/Sidekick.app` | the app; the CLI is `/Applications/Sidekick.app/Contents/Resources/bin/sidekick` (called `sidekick` below) |
| `/Applications/Sidekick.app/Contents/Resources/slackcli/slackcli` | the pinned slackcli the daemon uses for Slack |
| `~/Library/LaunchAgents/local.sidekick.daemon.plist` | the daemon's LaunchAgent, written by the app |
| `~/.config/sidekick/config.yaml` | which folder is the workspace |
| `~/.config/sidekick/settings.json` | what the panel's Settings change (mode, handler, polling, skip rules, …) |
| `~/.config/sidekick/runtime.json` | the running daemon's local port and API token (0600) |
| `~/.config/sidekick/linear.json` | Linear: credentials, the relay's address, who may hand work over, team folders (0600) |
| `<workspace>/sidekick/profile.yaml` | the workspace profile: model, permission rules, persona files |
| `<workspace>/sidekick/me.md` | the persona: who the person is, what they own, how they talk, what never to promise |
| `<workspace>/.state/sidekick/` | the ledger (`sidekick.db`) and daily logs (`logs/`) |
| `~/Library/Logs/sidekick/` | the app's log, and the daemon's before a workspace is set |

## 1. Install

Requirements: a Mac with Apple silicon on macOS 13 or later; [Claude Code](https://code.claude.com) installed and signed in at `~/.local/bin/claude` (check with `~/.local/bin/claude --version`); Google Chrome, Edge or Brave for signing in to Slack.

```bash
curl -fsSL https://raw.githubusercontent.com/lilong7676/sidekick/main/scripts/install.sh | bash
```

This downloads the latest release, checks its checksum, puts Sidekick.app in `/Applications` and opens it. The app installs the daemon. macOS says a background item was added; if `sidekick doctor` then says the daemon does not answer, ask the person to open System Settings → General → Login Items, turn sidekick on under "Allow in the Background", and reopen Sidekick.

Upgrading is the same command (or "Upgrade" in the panel). It restarts the daemon, which requeues running tasks; wait until `sidekick tasks` shows nothing running if that matters.

## 2. Workspace

The workspace is a folder the agent runs in and can read code from: the parent folder of the person's repositories is a good choice. Ask which folder.

```bash
sidekick setup ~/code        # or the folder they chose
launchctl kickstart -k gui/$(id -u)/local.sidekick.daemon
```

A folder without `sidekick/profile.yaml` gets one from the templates, with `sidekick/slack.md` (the generic Slack workflow), `sidekick/me.md` (the persona template) and `.claude/skills/slack-desk/SKILL.md` (for desktop and T3 sessions). A folder that already has a profile is left alone. Picking the folder in the panel (click ✨) does the same.

## 3. Slack

Signing in opens a separate Chrome window (not the person's everyday profile, which sidekick cannot read). The person signs in there once; the window keeps the session, so a later sign-in is one click.

```bash
/Applications/Sidekick.app/Contents/Resources/slackcli/slackcli auth login-auto
```

Or the "Sign in to Slack" button in the panel (Connections → Slack). Then:

- **Realtime** (optional): Connections → Slack → Realtime mode, or `"realtime": true` in `settings.json`. New messages are handled within seconds instead of every 5 minutes.
- **Skip rules and working hours**: Settings → Which messages, or `skipUsers` / `skipChannels` (Slack ids) and `workHours` in `settings.json`. Each message that is worked on costs a Claude Code session on the person's own plan, so skip busy bots and channels early.

## 4. Persona

`<workspace>/sidekick/me.md` is put into every run's system prompt. Write it with the person, never from guesses: interview them (their role, what they own, who they work with, how they write, what must never be promised for them), show them the draft, and save it only once they agree. The panel's Persona tab has a ready prompt for this interview. More persona files can be listed under `persona:` in the profile.

## 5. Who handles Slack

Leave `handler` at `sidekick` unless the person asks otherwise. To change it: Connections → Slack → Handled by, or `"handler": "desktop"` / `"t3"` in `settings.json` (the daemon reads it on its next tick).

- **desktop**: the person opens a Claude desktop app session in the workspace and says 「开 Slack inbox」 (or "start the Slack inbox"); the skill `slack-desk` takes it from there.
- **t3**: install [T3 Code](https://t3.codes), open it once (it installs `~/.t3/bin/t3`), and add the workspace as a project: `~/.t3/bin/t3 project add <workspace>`. T3 Code must be running for messages to go out; they wait until it is.
  The panel's inbox becomes a board of the workspace's threads: waiting for you, under way, waiting for others. Threads in one T3 group are one card. For a group that only collects unrelated threads, add its name to `boardMiscGroups` in `settings.json` (default `["Slack"]`), so each of its threads gets a card. The board reads threads with Sonnet on the person's own plan; `sidekick doctor` shows how often and what it cost.

## 6. Check

```bash
sidekick doctor
```

All checks should pass. Then ask the person to pick a past message in the panel and run a "Dry run": it shows what sidekick would have done, without sending or creating anything.

## 7. Linear (optional)

Two things, from a release that includes Linear:

- **Delegation**: the person delegates an issue to their own Linear app, or @-mentions it in a comment, and a thread in T3 Code works on it. Progress and the result appear in Linear's agent session. Only people on the allow list can hand work over; anyone else is turned down politely.
- **@me** (the person's own mentions on Linear): not available yet.

How it fits together: Linear sends webhooks to a small relay (a Cloudflare Worker with a Durable Object, in `relay/` of this repository) in the person's own Cloudflare account. The relay keeps only ids, never issue text and never Linear credentials, until the daemon picks them up over a WebSocket, so nothing is lost while the Mac sleeps. The daemon then reads the issue back from Linear and answers there. Design and the reasons: [plan.md](plan.md) §4「Linear」 and [adr/0005](adr/0005-linear-relay.md).

Needs: an admin of the Linear workspace (to create the app), a Cloudflare account (the free plan is enough), [Bun](https://bun.sh), a clone of this repository (for `relay/`), and T3 Code set up as in step 5.

### 7.1 Deploy the relay

```bash
git clone https://github.com/lilong7676/sidekick && cd sidekick/relay
bun install
bunx wrangler login          # the person signs in to Cloudflare in the browser
bunx wrangler deploy         # prints https://sidekick-relay.<their subdomain>.workers.dev
```

If the shell has `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` or `CF_API_TOKEN` set for some other account, wrangler uses those instead of the login: run it under `env -u CLOUDFLARE_API_TOKEN -u CLOUDFLARE_ACCOUNT_ID -u CF_API_TOKEN …`. A Cloudflare account without a workers.dev subdomain is asked to pick one on the first deploy.

Make the relay token, give it to the relay and to sidekick, and save the relay's address:

```bash
umask 077; f=$(mktemp)
openssl rand -hex 32 | tr -d '\n' > "$f"
bunx wrangler secret put RELAY_TOKEN < "$f"
sidekick linear set relayToken < "$f"
rm -f "$f"
echo "https://sidekick-relay.<their subdomain>.workers.dev" | sidekick linear set relayUrl
```

Until the Linear secrets are in (7.3), the webhook answers 503. That is expected.

### 7.2 Create the Linear app

In Linear: Settings → API → Applications → New (`https://linear.app/<workspace>/settings/api/applications/new`). This needs a workspace admin.

| Field | Value |
|---|---|
| Name | something people will recognize as the person's, e.g. "Ann's Sidekick" (this is what others see in Linear) |
| Developer name / URL | the person's name and any page of theirs |
| Description | e.g. "Ann's personal assistant. Delegate an issue to it or @-mention it; it is handled by sidekick on Ann's computer, and only takes work Ann hands it." |
| Callback URLs | `http://localhost:8790/callback` (required by the form; client credentials never use it) |
| Client credentials | on |
| Webhooks | on; URL `https://sidekick-relay.<their subdomain>.workers.dev/linear/webhook`; events: **Agent session events** only |
| Public | off |

Save. Linear shows a client id, a client secret and a webhook signing secret. Put each in its own private file (copy from the page into the file, not into the chat), then:

```bash
sidekick linear set clientId < client-id-file
sidekick linear set clientSecret < client-secret-file
(cd sidekick/relay && bunx wrangler secret put LINEAR_WEBHOOK_SECRET < webhook-secret-file)
rm -f client-id-file client-secret-file webhook-secret-file
```

No install step is needed: with client credentials, the app can be delegated to and @-mentioned as soon as sidekick has its token.

### 7.3 Connect them

```bash
sidekick linear whoami                     # gets the app's token; prints the app and the workspace
sidekick linear whoami --org-id | (cd sidekick/relay && bunx wrangler secret put LINEAR_ORGANIZATION_ID)
```

The token lasts 30 days; sidekick gets a new one a week before it runs out.

Then say who may hand work over (Linear emails or user ids; anyone else is turned down), and, optionally, which T3 project each team's issues start in (default: the workspace):

```bash
sidekick linear allow ann@example.com      # replaces the list; no names prints it
sidekick linear team ENG ~/code/backend    # without a folder, removes the team
```

The person can do the same in the panel: Connections → Linear, under "Who can hand work to sidekick" and "Which project a team's issues run in". Both take effect at once. Every team folder must be a T3 Code project too. Then restart the daemon, so that it connects to the relay, and check:

```bash
launchctl kickstart -k gui/$(id -u)/local.sidekick.daemon
sidekick doctor        # "Linear app" and "Linear mailbox (relay)" should pass
```

The same page shows the relay, the token and the credentials. "Change" next to a credential asks for it in a native macOS dialog, so a credential can be replaced there without a terminal; the panel itself never shows or receives the value. A new relay address or relay token takes effect after a daemon restart, which the page offers.

Only one sidekick may connect to a relay at a time: a second connection replaces the first. Each person deploys their own.

### 7.4 Try it

Ask the person to create a test issue whose description says what to do (for example "say hi and repeat this issue's title"), and delegate it to their app. Within seconds Linear shows 「收到，开始处理。」, the issue moves to the team's first started state, and a thread titled `Linear：<issue> <title>` starts in T3 Code; its reply comes back as a response in Linear. A reply in the session reaches the same thread, and Stop is answered with 「已停止。」.

## Troubleshooting

- `sidekick doctor` first; every failing check says what to do.
- Logs: `<workspace>/.state/sidekick/logs/<date>.log` (the daemon), `~/Library/Logs/sidekick/app.log` (the menu bar app).
- Restart the daemon: `launchctl kickstart -k gui/$(id -u)/local.sidekick.daemon`, or right-click ✨ → restart.
- The panel also opens at `http://127.0.0.1:47321`; the first time it asks for the `token` in `~/.config/sidekick/runtime.json`.

## Uninstall

```bash
launchctl bootout gui/$(id -u)/local.sidekick.daemon
rm -f ~/Library/LaunchAgents/local.sidekick.daemon.plist
rm -rf /Applications/Sidekick.app
```

`~/.config/sidekick/` and the workspace's `sidekick/` and `.state/sidekick/` hold the settings, the persona and the ledger; delete them too for a clean slate. A deployed relay is removed with `bunx wrangler delete` in `relay/`, and the Linear app in Linear's settings.
