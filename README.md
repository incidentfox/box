<div align="center">

# 📦 Box

**Coding agents that keep working after you close your laptop.**

Box is a self-hosted phone UI for **real Claude Code and Codex sessions running on a
machine you control**: a cheap VPS, a home server, or any always-on computer. SSH into it
from your laptop when a terminal is easy; open Box from your phone when SSH is painful.
New chats start in your normal workspace and can move across your filesystem, not inside a
managed one-repo sandbox.

<br>

<img src="docs/demo.gif" alt="Box on a phone — open the task board, delegate a Linear ticket to an agent, watch it work, and file a follow-up ticket" width="280">

<br>

<table>
<tr>
<td><img src="docs/sessions.png" alt="Session list" width="280"></td>
<td><img src="docs/chat.png" alt="Chat with tool chips" width="280"></td>
</tr>
</table>

</div>

---

## Why this exists

Laptop-hosted agents are great until the laptop goes to sleep. Official mobile remote
control is useful, but if the bridge lives on your laptop, closing the lid ends the work.
Managed cloud agents solve the uptime problem by giving you a new environment to set up,
usually starting from "pick a repo." That is not how a lot of real work happens.

Box takes the simpler route: rent or run a server, install the coding CLIs there, keep the
filesystem there, and put a good phone UI on top.

- **The box stays awake.** Long Claude Code and Codex runs can keep working overnight while
  your laptop is closed. A keeper process, `dtach`, and an optional Cloudflare tunnel keep
  the app reachable without opening ports.
- **It is your machine.** You can SSH in, install tools, keep local credentials in the usual
  places, run background jobs, inspect logs, and fix things directly. There is no hidden
  hosted sandbox between you and the agent.
- **No repo picker.** New chats start in `CC_WORKSPACE` (or your home directory) and can look
  across multiple repos, old projects, scratch folders, generated files, and local notes.
  If a task spans three codebases, the agent can just `cd`, `rg`, and read the filesystem.
- **Real session history.** Claude sessions live in `~/.claude`; Codex sessions live in the
  Box state store and Codex history. Box reads those histories instead of treating each chat
  as disposable, so you can search, resume, fork, copy, or reopen work later.
- **The phone UI is for long prompts.** The composer stays above the keyboard, supports
  image/file attach, has a copy button for the current prompt, and can use bilingual voice
  input through Deepgram or ElevenLabs. If you dictate a huge messy prompt, it is not trapped
  in a fragile mobile textbox.
- **Claude and Codex side by side.** Claude Code runs through `claude --remote-control`;
  Codex runs through `codex exec --json`. They appear in the same session list with the
  same phone-first controls.
- **Issues become the coordination layer.** Box gives you an in-app board, issue detail view,
  related session history, and delegation buttons so one agent can file a follow-up and another
  can pick it up with the right context. **No Linear account needed** — by default Box runs a
  built-in, local clone of Linear backed by a SQLite file; connect a real Linear later (and
  `node bin/linear-lite.mjs import` your history up) if you ever want to.
- **A second seat, honestly scoped.** Hand a teammate an invite code and they get the chats
  you share, the folders those chats live in, and the API keys you publish to the team —
  nothing else on the box. Sharing a chat is one tap and admits its folder, so you both work
  in the same place. It is a *trust* boundary, not a sandbox: their agents run as your unix
  user, so invite people you'd give a shell to. Details and the exact limits:
  [`docs/TEAM.md`](docs/TEAM.md).
- **Context can arrive while agents work.** The harness can surface "needs you" decisions,
  per-session status docs, recent meetings/emails from a brain folder, pipeline events, and
  other activity into the place you actually check: the Box app.

## The loop

Start a chat from your phone and say: "work this autonomously; I'll check back tomorrow."
The session keeps running on the server. When it finds a real follow-up, it can file a
ticket instead of burying the question in a 200-turn transcript. Later, open the board,
tap the issue, see which sessions touched it, and delegate it to a fresh Claude or Codex
session. Repeat until the board is clean.

This is the core opinion behind Box: a fleet of coding agents works better when it shares
a durable machine, a normal filesystem, local session logs, a ticket board, and a small
event stream.

## Set it up

Box runs on a machine that's on when you want to reach it. Pick your situation:

### 🅰 You already have a server (you can SSH into it)

SSH in, then either **let an agent do it** — clone, start an agent in the repo, say *"install this"*:

```bash
git clone https://github.com/incidentfox/box.git && cd box
claude          # or: codex
```
> **install this**

…or **run the installer yourself**:

```bash
git clone https://github.com/incidentfox/box.git && cd box && ./install.sh
```

Either way you get: prerequisites installed, an access token generated, the server started
behind a free Cloudflare tunnel, and your **phone URL** printed with private token-retrieval
instructions. One manual step
remains — run `claude` once to log in (Box drives your logged-in CLI; no API key needed on a
subscription).

Even shorter — turn a **fresh** server into a Box without cloning first:

```bash
curl -fsSL https://raw.githubusercontent.com/incidentfox/box/main/bootstrap.sh | bash
```

### 🅱 You're on your laptop and need a server

- **Easiest:** open a **computer-use agent** (Claude with computer use, or the ChatGPT / Codex
  desktop app) and paste [`concierge/00-install-this.md`](concierge/00-install-this.md). It
  rents a cheap VPS (with your OK), installs Box there, logs in, and hands you the link.
- **Have SSH to a box already?** Provision it from your laptop in one shot:
  ```bash
  ./provision.sh user@your-server
  ```
- **DIY:** rent any small Linux VPS (see [`concierge/10-provision-server.md`](concierge/10-provision-server.md)),
  then follow 🅰 on it.

The agent path reads [`INSTALL.md`](INSTALL.md) (and the auto-loaded `AGENTS.md` / `CLAUDE.md`),
asks the few things only you can decide (name, voice?, task board?), collects any API keys, and
sets everything up.

<details><summary><code>install.sh</code> flags</summary>

`--yes` (non-interactive), `--no-harness`, `--no-cron`, `--no-start`, `--port N`. Idempotent —
safe to re-run.

Google power-up flags: `--with-google` starts the Gmail/Calendar/Drive OAuth flow during
install, and `--google-client-json /path/client_secret.json` uses a downloaded Google
OAuth desktop-client JSON. Add `--google-account work` to save a named account as
`~/.config/box/google-work.env`.
</details>

## Requirements

- A machine that's on when you want to reach it (a small VPS is perfect — see
  [`concierge/10-provision-server.md`](concierge/10-provision-server.md)). Linux or macOS.
- **Node 18+**, **git**, **dtach** — the installer adds these if missing.
- The **`claude` CLI**, logged in (`npm i -g @anthropic-ai/claude-code`, then run `claude`
  once). Box drives your logged-in CLI; **it does not need an API key** if you're on a Claude
  subscription. `codex` is optional.
- **cloudflared** for the public tunnel — the installer adds it; without it, Box runs
  local-only.

## Configuration

Everything is optional except the access token (auto-generated). Edit `.env` (see
[`.env.example`](.env.example)) and use the [scoped restart procedure](#restarting-an-existing-installation)
for settings that need a restart:

| Key | What it does |
|---|---|
| `CC_AUTH_TOKEN` | The password you type to log in. Auto-generated if blank. |
| `PORT` | Server port (default `7321`). |
| `CC_WORKSPACE` | Install-time fallback for the default directory new chats open in. You can override this later in the app's Settings sheet. |
| `AUTO_DIRS` | Comma-separated project-directory substrings whose sessions go to the **Automated** tab instead of All. |
| `AUTO_PROMPT_PREFIXES` | Opening-prompt prefixes that also mark a session as automated, separated by `\|`, each optionally `bucket=prefix`, e.g. `nightly=NIGHTLY JOB`. A private overlay can export `autoPrompts: [{ prefix, subcat }]` instead. |
| `OWNER_NAME` | Your name, used in the per-session morning brief. |
| `TUNNEL_MODE` | `quick` (free random URL, default), `named` (your domain), or `none`. |
| `EXPLABS_API_KEY` / `EXPLABS_API_KEY_FILE` | Enable owner-only Experiential chats with GPT-6 Astra. The file option points at a private env file containing `EXPLABS_API_KEY`. Requires the Codex CLI. |
| `BOX_SESSIONGREP_MCP` | Set to `on` only to opt Box Codex turns into the global sessiongrep MCP; Box disables it by default because its built-in search is bounded and avoids one helper per turn. |
| `ELEVENLABS_API_KEY` / `DEEPGRAM_API_KEY` | Enable voice input (optional). Set either or both; `STT_ENGINE` picks which leads. |
| `STT_ENGINE` | `eleven` (default — best accuracy, the only one that transcribes Mandarin) or `deepgram` (~3x faster, English only in practice). |
| `LINEAR_TEAM_KEY` + `NEEDS_LABEL` | Name the local Board's tickets + the "needs you" label. The Board works with no Linear account (local SQLite clone) by default. |
| `LINEAR_API_KEY` + `LINEAR_TEAM_ID` | Drive a REAL Linear workspace instead of the local clone (optional). `LINEAR_LOCAL=off` disables the Board entirely. |
| `OPENAI_API_KEY` + `OPENAI_ENDPOINT` | Enable cheap per-session attention/status summaries (optional). |
| `BRAIN_DIR` | Surface recent meetings, emails/signals, and durable notes from a local brain folder (optional). |
| `SLACK_USER_TOKEN` / `SLACK_BOT_TOKEN` / `SLACK_TOKEN` | Enable read-only Slack context for agents and the voice assistant. `SLACK_USER_TOKEN` is needed for Slack search; bot tokens can read channels/DMs they can access. |
| `SLACK_COOKIE` / `SLACK_COOKIE_D` | Optional Slack web-session `d` cookie for an extracted `xoxc-...` `SLACK_USER_TOKEN`. Prefer a real OAuth user token when available; this fallback expires with the browser session. |
| `SLACK_CHANNELS` | Optional comma-separated Slack channel names/ids to scope recent-message context, e.g. `#ops,C1234567890`. |
| `DREAM_LOG` | Surface decisions from an external scheduled-agent / issue-filing loop (optional). |

To use Experiential, configure its key, restart Box, then choose **+ → Experiential**.
These chats use GPT-6 Astra with Low, Medium, High (default), or Max reasoning, and retain
their own conversation history. Each launch configures the Experiential Responses provider
without changing your global Codex configuration. Provider quota or account activation
errors appear in the chat; resolve them on Experiential's Credits page before retrying.

When an integration isn't configured, its UI hides itself — Box stays a clean chat app.
Runtime defaults that are safe to change live, including default workspace, default agent,
and Codex permission mode, are also available from the in-app Settings sheet.
The same Settings sheet includes **Prompts & hooks** for viewing/editing the built-in
dispatch/review/fork/status prompts and the known Box hook scripts. Prompt overrides live in
`~/.cc-mobile/prompt-overrides.json`; hook edits are written to `~/.claude/hooks/`.

### Personal reply previews

By default, reply alerts hide chat titles and text. To allow lock-screen previews on one trusted subscription, store its `previewId(device)` (from `server/reply-push.mjs`, using the matching device in `~/.cc-mobile/reply-push.json`) in `~/.cc-mobile/reply-preview-device` and restart Box. The file contains only a fingerprint. A different endpoint or encryption key disables previews. Clear the fingerprint and restart to turn them off, or disable notifications in **Install & notifications**.

## Giving an agent a password or key

Never paste one into a chat: it stays in the transcript. An agent asks for it with
`bin/box-secret`, and Box shows a card in the reply. What you enter goes straight to an AWS
Secrets Manager secret or a private file (`~/.config/box/secrets/NAME`, mode 0600), not to the
transcript, logs or any API response. Requests are single use, owner only, and expire after a day.

```bash
bin/box-secret request "Example API token" --file example-token     # prints the link to put in a reply
bin/box-secret request "Example API token" --aws app/example --region us-west-2 --length 32
bin/box-secret wait ID                                              # returns once it is saved
```

This keeps values out of chats and logs. It does not hide them from agents that run as your user
and can already read those files or that AWS account.

## Restarting an existing installation

For server code changes, identify the current Box server PID and confirm its command is
`node server/index.mjs` and its working directory is the intended checkout. On systemd hosts,
inspect the current server unit named in `~/.cc-mobile/server-unit`; it may be separate from
`box-app.service`, whose main PID is the keeper. On portable installs, inspect the keeper's
process tree and each candidate's working directory. Send `TERM` only to the verified server
PID; the keeper starts a replacement within about 30 seconds. Preserve the keeper and unrelated
session bridges, and never use a broad process-name kill. The transient server unit uses
`KillMode=control-group`, so its Box-owned descendants are reaped on restart; inspect unit
membership and preserve queue/recovery state before a cutover. Confirm the replacement PID, local page,
authenticated sessions endpoint, and public URL before declaring recovery complete.

Configuration changes need a keeper reload: `scripts/keeper.sh` sources `.env` once at startup
and holds a singleton lock. Starting a second keeper while the old one runs does nothing.
First identify this installation's keeper, server, and tunnel PIDs by command, working
directory, and parent/unit membership. Inspect supervisor kill scope and preserve queue/recovery
state. A keeper reload alone leaves an existing server or tunnel running with old settings.

For the default cron/portable installation, use a shell on the host. Set `box_dir` to the
verified absolute checkout path and `keeper_pid` to its verified keeper PID, then:

```bash
kill -TERM "$keeper_pid"
# Wait for this keeper to exit and release its singleton lock before proceeding.
while kill -0 "$keeper_pid" 2>/dev/null; do sleep 1; done
```

While the keeper is stopped, send `kill -TERM "$server_pid"` to the verified server if its
port or environment changed. Send `kill -TERM "$tunnel_pid"` to this installation's verified
old tunnel if the port or tunnel configuration changed (including switching to `none`).
Wait for each targeted process to exit; never substitute process-name kills. Then launch:

```bash
nohup bash "$box_dir/scripts/keeper.sh" >> "$HOME/.cc-mobile/keeper.log" 2>&1 &
```

For a systemd-managed keeper, identify its unit separately from the transient server unit.
Use `systemctl --user stop "$keeper_unit"`, verify its keeper PID exited, perform the affected
server/tunnel stops above, then `systemctl --user start "$keeper_unit"`. Inspect the keeper
unit's `KillMode` and cgroup before stopping it; don't assume only its main PID will stop.
Use the system manager instead of `--user` only when that is the verified installation.

Confirm one new keeper is running, the affected server/tunnel PIDs changed, and the local page,
authenticated sessions endpoint, and configured public URL work. A quick-tunnel URL may change;
verify the new URL rather than relying on an old `url.txt`. If another installation's tunnel
prevents this keeper's global tunnel-presence check from launching one, investigate ownership
rather than stopping unrelated tunnels. Do not print credential values during these checks.

## The harness (optional, recommended)

`install.sh` (unless `--no-harness`) sets up the bits that make autonomous work survivable:

- **Hooks** (`~/.claude/hooks/`): inject the current time into every turn, and surface your
  open *"needs you"* items at the start of each session.
- **`needs-me.mjs`**: a tiny Linear-backed inbox CLI for "only the human can decide this."
- **Per-session attention docs**: with `OPENAI_API_KEY`, Box keeps a small status doc for each
  long chat: what needs input, what is in progress, and what finished recently.
- **[`harness/CLAUDE.md`](harness/CLAUDE.md)**: the operating pattern — copy it into your
  code directory as `CLAUDE.md` so your agents work the right way: do the whole task, verify,
  report, keep durable state in tickets/memory, isolate code in git worktrees, escalate
  sparingly.
- **`cc-rc-supervisor.sh`** (optional cron): keeps remote-controlled sessions alive across
  reboots and reconnects dropped bridges.

## Power-ups (optional — make agents act on your behalf)

These turn Box from "a coding agent" into an assistant that can *do things*:

- **Google access** — the bundled **`google`** CLI lets agents read & send your **Gmail**,
  check your **Calendar**, and read your **Drive**. One-time setup:
  `./install.sh --with-google` or
  `./install.sh --google-client-json /path/client_secret.json`. If Box is already installed,
  run `node harness/google-auth.mjs --from /path/client_secret.json` and verify with
  `google status` (full walkthrough, incl. the Google Cloud part for a computer-use agent,
  in [`concierge/50-power-ups.md`](concierge/50-power-ups.md)).
- **Email yourself** — once Google access is on, a long autonomous run can `google gmail send
  you@example.com "done" "..."` to ping you when it finishes.
- **A "brain"** — point `BRAIN_DIR` at a notes/markdown folder; agents read it for context,
  append durable facts, and let Box surface recent meetings / email signals beside the chats.
- **Slack context** — set `SLACK_USER_TOKEN` (best: supports `search.messages`) or
  `SLACK_BOT_TOKEN`, optionally scope it with `SLACK_CHANNELS`, then verify with
  `node harness/slack.mjs recent 5`. If you use an extracted Slack web `xoxc-...`
  token, also set `SLACK_COOKIE` or `SLACK_COOKIE_D` to the matching `xoxd-...`/`d=...` browser
  cookie; this is a fallback and expires with the browser session. New agent
  sessions get bounded recent Slack context, the voice assistant gets
  `slack_recent` / `slack_search`, and `node harness/slack.mjs emit-recent` can
  feed Slack messages into the Activity stream from cron or the
  [`box-slack-events` systemd timer](docs/slack-events.md).
- **An activity feed** — scheduled jobs can write events, lock state, and issue-filing
  decisions into local files; Box surfaces them so parallel agents and the human can stay
  oriented without reading every transcript.
- **Laptop/server sync** — not required, but Box pairs well with Mutagen, Syncthing, rsync, or
  any Dropbox-style sync for workspaces and CLI history. The useful pattern is simple:
  laptop when you want local work, box when you want always-on work, same files underneath.

Agents are told about these in `harness/CLAUDE.md`, so they'll use them when it helps.

## Agent launch API (for other agents)

Agents running on the box can start a Box chat without speaking the WebSocket protocol:

```bash
node bin/box-enqueue.mjs --agent mac --title "Slack token setup" --text "Use the laptop browser..."
```

`--agent` accepts `claude`, `codex`, `gemini`, `agy`, or `mac` (Computer Use through the
paired laptop bridge). The helper reads `CC_AUTH_TOKEN` from the environment or `.env` and
POSTs to `POST /api/agent/enqueue`. Use `--dry-run` to validate routing without starting
a session.

## Voice mode (talk to your box like a phone call)

With an `OPENAI_API_KEY` set, a 🎙 button appears in the header: a **realtime,
hands-free voice assistant** built for situations where you can talk but not type —
a long drive, a walk, cooking. It is not dictation: it's a live call with an agent
that holds the box's controls.

- **Realtime**: browser ↔ OpenAI Realtime API over WebRTC (sub-second turnarounds,
  natural pauses, optional barge-in). The server never proxies audio — it mints a short-lived
  token whose instructions carry a live snapshot of your box (active agents, board,
  open decisions), and it executes every tool call the model makes.
- **It can actually do things**: list/check/steer sessions, start new Claude/Codex
  agents or Mac Computer Use sessions, delegate a Linear ticket to a fresh agent,
  create/update issues, quick web search and multi-minute **deep research** (Parallel
  API), search your brain and Slack, take notes, email you, read your calendar. Long
  tasks run in the background and the assistant **announces them when they finish** —
  mid-conversation.
- **Reads the whole conversation, not just the last reply**: ask "what did that agent
  and I decide earlier?" and it reads the session's **persisted transcript** directly
  (`read_session_history`, paginated) instead of messaging the agent to summarize itself.
  Secrets are auto-redacted before anything is spoken or emailed, long threads paginate,
  and every result carries a reliable `transcript_ref` (+ an email path for the complete
  conversation) ([`docs/voice-session-history.md`](docs/voice-session-history.md), INC-1134).
- **Built for bad cellular**: sessions auto-rotate before OpenAI's 60-minute cap and
  auto-reconnect after dead zones, folding the recent transcript into the new session
  so the conversation just continues.
- **Won't hear itself**: on a loud car speaker the mic can pick up the assistant's own
  TTS. Half-duplex mic gating mutes the outgoing mic while the assistant speaks (re-opening
  after playback), and a self-echo guard drops any "user" turn that matches what it just
  said — so it never cuts itself off or replies to its own voice
  ([`docs/voice-half-duplex.md`](docs/voice-half-duplex.md), INC-1088).
- Config: `VOICE_ASSISTANT_MODEL` / `VOICE_ASSISTANT_FALLBACK_MODEL` / `VOICE_ASSISTANT_VOICE` / `VOICE_ASSISTANT_VAD` /
  `VOICE_ASSISTANT_RESPONSE_STYLE` / `VOICE_ASSISTANT_INTERRUPT_RESPONSE` /
  `VOICE_ASSISTANT_HALF_DUPLEX` / `VOICE_ASSISTANT_ECHO_GUARD` in `.env`
  (see `.env.example`); optional `PARALLEL_API_KEY` for the research tools. Browser
  diagnostics for API events, WebRTC audio stats, playback stalls, and pipeline/tool
  injections are written under `~/.cc-mobile/voice-assistant/diagnostics/`.
- Tests: `npm run smoke:voice` (API + tools + a live realtime round-trip) and
  `npm run e2e:voice` (a real Chromium with a fake microphone that speaks a question
  and asserts the spoken answer) — both against an isolated test instance; see
  `CLAUDE.md` for the isolated-HOME pattern.

### GPT-Live voice (default) — Voice screen + voice mode inside any chat

`VOICE_ASSISTANT_MODE=live` (the default) runs voice on OpenAI's **GPT-Live**
(`gpt-live-1.1`), a full-duplex speech-to-speech model: it listens while it speaks, handles
interruptions itself, and hands real work to a backend ("delegation"). Sessions last up to
2 hours and cost $0.05/min plus backend tokens. The browser connects over WebRTC; the box
exchanges the SDP offer at `POST /api/voice/live/session`, so the API key stays server-side
(`server/live-voice.mjs`, client engine `public/live-voice.js`).

- **Voice inside a chat thread** — the waveform button in any chat's composer switches that
  thread to voice, like voice mode inside a ChatGPT chat: a full-screen view (thread title,
  orb, live captions, tool chips, mute / back-to-chat / end) that minimizes to a small bar
  above the composer while the chat keeps streaming behind it (tap the bar to re-expand).
  GPT-Live is seeded with the thread's recent history (secrets redacted) and uses the same
  Responses backend and box tools as the Voice screen, so quick lookups (email, calendar,
  brain, Linear, sessions) are answered directly. Real work in the thread goes through the
  client-handled `ask_thread_agent` tool: the request is sent **into the thread** as a normal
  message (shown with 🎙), the thread's own Claude/Codex agent does it, and its final reply is
  spoken back. Agent questions are voiced right away; typed messages during a call keep voice
  informed. Leaving the chat ends the call (`public/thread-voice.js`).
- **Voice screen** — GPT-Live with Responses delegation: OpenAI runs a backend model
  (`VOICE_LIVE_BACKEND_MODEL`, default `gpt-6-luna`) carrying the box voice tools plus hosted
  web search; each tool call runs here through `/api/voice/tool`.
- Config: `VOICE_LIVE_MODEL`, `VOICE_LIVE_VOICE` (falls back to `VOICE_ASSISTANT_VOICE`),
  `VOICE_LIVE_BACKEND_MODEL`, `VOICE_LIVE_BACKEND_REASONING`,
  `VOICE_LIVE_PARALLEL_TOOLS`.
- Tests: `node server/live-voice.test.mjs`, `node public/thread-voice.test.mjs`, and
  `LV_SCENARIO=thread|global node scripts/live-voice-e2e-browser.mjs` (a fake mic speaks to the
  real model, against an isolated test instance with `VOICE_TOOLS_DRYRUN=1`).

The sections below describe the older `realtime` and `adapter` modes, which remain available.

### Experimental CLI adapter mode

Set `VOICE_ASSISTANT_MODE=adapter` for this mode, or `VOICE_ASSISTANT_MODE=realtime` for the
original OpenAI Realtime path. `VOICE_ADAPTER_TRANSPORT=livekit` is the
new default adapter transport: a persistent LiveKit WebRTC room carries microphone and
speaker audio, **Deepgram nova-3** streams interim text, Silero VAD plus LiveKit's
hosted semantic turn detector finalizes the turn, and **Cartesia Sonic 3** speaks the
answer. A local LiveKit Agent worker posts only the final transcript to the existing
persistent Box **Codex** (or Claude Code) session; it does not get new tool authority.
Cartesia is primary and OpenAI `gpt-4o-mini-tts` is an automatic TTS-provider fallback.
`VOICE_ADAPTER_AGENT=codex|claude` chooses the engine; Codex is the default for the
lower-latency interactive path.

The adapter deliberately reuses the normal Box session runners, so session context,
tool visibility, Codex sandbox settings, Claude remote-control ownership, and existing
tool safeguards remain in force. It adds a voice-aware prompt: concise spoken answers,
read-only handling for status/explanation requests, and explicit confirmation before
destructive, external, privacy-sensitive, financial, deployment, or irreversible work.

This is a turn-based experiment, not a streaming duplex call. LiveKit begins the turn
detector after roughly 1.2 s of silence and caps waiting around 4.5 s; the remaining
latency is Codex/tool work and then TTS, so a simple Codex response still takes several
seconds and a tool-heavy turn can take much longer. One call has one in-flight turn;
after `VOICE_ADAPTER_MAX_TURN_MS` (default 180s), it speaks a pending status while the
same CLI session continues. Keep spoken answers under `VOICE_ADAPTER_MAX_RESPONSE_CHARS`
(default 1400) to avoid slow TTS and context bloat. The persistent CLI session still
accumulates its full provider context; the response cap limits what is spoken, not the
agent's context window. Start a new call when changing subjects after a long session, or
before switching `VOICE_ADAPTER_AGENT`.

The LiveKit adapter keeps one media connection open for the entire call: it never tears
down/recreates a browser audio graph between Codex turns. The microphone is disabled
only while Cartesia plays, then re-enabled on that same track. Interim transcripts are
rendered live. If the worker or LiveKit is unavailable, set
`VOICE_ADAPTER_TRANSPORT=legacy` to return to the previous authenticated browser PCM
relay (including its OpenAI HTTP TTS behavior).

Run `npm run test:voice-adapter`, `npm run test:voice-livekit`, and
`cd voice-runtime && uv run pytest` for the configuration and worker helpers. The existing
`smoke:voice` is Realtime-WebSocket specific; adapter integration should be exercised
against an isolated-HOME server with a real or fixture WAV, never the production state.

## Concierge (let a computer-use agent do the boring setup)

Don't want to hunt for API keys or rent a server yourself? The [`concierge/`](concierge/)
folder has ready-to-paste prompts for a **computer-use agent** (e.g. Claude with computer
use, or the Codex/ChatGPT desktop agent) to: provision a VPS, sign up for services and grab
API keys, create a Linear team, and set up a stable custom-domain tunnel. You bring back the
keys; Box does the rest.

## How it works

```
 Phone PWA ──HTTPS/WSS──► Cloudflare tunnel ──► your box: node server (:7321)
  chat / voice / files       (no open ports)        │  each turn spawns / resumes:
  board / events / brain                             │
                                                     ▼
                          claude --remote-control …   (persisted in dtach)
                          codex exec --json …
                          → streams text + tool chips back to the phone
```

The backend (`server/index.mjs`) lists your `~/.claude` sessions, drives Claude over a
remote-control bridge and Codex over `codex exec`, and serves the plain-JS frontend in
`public/` (no build step). `scripts/keeper.sh` supervises the server + tunnel.

## Security

- The app is gated by `CC_AUTH_TOKEN` — anyone with the URL **and** the token can run code as
  your user. Keep the token secret; treat the URL as semi-public.
- The harness defaults to `bypassPermissions` so agents act without prompts (the point of a
  hands-off box). Want more friction? Edit `~/.claude/settings.json`.
- Everything runs as you, on your machine. No third-party server sees your code or sessions —
  only the Cloudflare tunnel relays traffic to your box.

## License

[GPL-3.0-or-later](LICENSE). Built on top of [Claude Code](https://claude.com/claude-code).

### Model menus

Box discovers Codex models through its app-server catalog and Claude Code models through
its initialization catalog, without starting a model turn. It refreshes hourly and when
an expired catalog is requested. Menus show the latest three available generations
(per Claude family), including the reasoning levels each CLI advertises. An older
model already selected in a chat remains available for that chat. Models with an
unrecognized version format remain visible so new naming schemes are not hidden.

New chats use the default advertised by Codex, or the newest available Claude Opus.
A catalog refresh promotes that default only to an equal or newer numerical generation;
it never downgrades a saved default. Medium reasoning remains the default when supported,
otherwise Box uses an advertised supported effort. Opening a new chat waits for its own
box's catalog, so an already-open browser picks up refreshed defaults too. Existing
chats, forks with explicit settings, and manual selections keep their models.

The last successful catalog and default are stored privately in `~/.cc-mobile/model-catalog.json`;
temporary CLI or network failures preserve it. A bundled menu is available before
the first successful discovery. Update the installed CLIs to discover newly supported
models; CLI installation and scheduling remain host administration responsibilities.
