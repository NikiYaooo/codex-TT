# codex-TT

**English** | [简体中文](README.md)

[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D6)](https://github.com/NikiYaooo/codex-TT/releases)
[![Version](https://img.shields.io/badge/version-v1.0.4-blue)](https://github.com/NikiYaooo/codex-TT/releases/tag/v1.0.4)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**codex-TT** is a small Windows companion that docks beside the Codex desktop app. It reads your account quota and main conversations, then sends a continuation message back to a selected conversation after the quota resets. If the Codex desktop app currently holds the thread's writer lock, codex-TT can hand the message to Codex's native queue and let the Codex client run it.

> This is an independent third-party project and is not affiliated with OpenAI or Codex. It does not bypass usage limits, modify Codex installation files, or edit Codex client code or databases.

## Screenshots

> These screenshots use sanitized demo data. Conversation titles, project names, and quota values are examples, not real account content. The application UI is currently in Chinese; English labels are provided throughout this guide.

### Main panel

![codex-TT main panel](docs/screenshots/main-panel.png)

The panel shows the current quota, the list of main conversations, and the “Resume now” button. The example includes the “occupied by Codex”, “in Codex queue”, and “running in Codex” states.

### Settings

![codex-TT settings, upper part](docs/screenshots/settings.png)

![codex-TT settings, lower part](docs/screenshots/settings-codex.png)

### Collapsed button

![codex-TT collapsed button](docs/screenshots/collapsed.png)

When collapsed, the panel becomes a 48×48 button with a task-count badge. Click it to expand again.

## Download and run (no development setup required)

1. Open [GitHub Releases](https://github.com/NikiYaooo/codex-TT/releases/latest).
2. Download **`codex-TT-v1.0.4-win32-x64.zip`**.
3. Extract the whole archive to any folder. Do not run it from inside a compressed-folder preview.
4. Open and sign in to the Codex desktop app, then double-click **`codex-TT.exe`** in the extracted folder.

The archive includes the Windows Electron runtime. **You do not need to install Node.js, pnpm, or any other dependency.** You need Windows 10/11 x64 and a computer where the Codex desktop app is already signed in.

- The build is currently unsigned, so Windows SmartScreen may show “Windows protected your PC” on first launch. After confirming where the file came from, choose “More info → Run anyway”.
- Default settings file: `%APPDATA%\codex-TT\state.json`
- Log directory: `%APPDATA%\codex-TT\logs\app.log`
- To remove the program, delete the extracted folder. To also delete its settings, remove `%APPDATA%\codex-TT`.

## Quick start

1. Start and sign in to the Codex desktop app. When `codex-TT.exe` starts, its panel docks to the right or left edge of the Codex window.
2. Choose the **main conversation** you want to resume under “额度中断” (quota interruptions) or “全部对话” (all conversations). Click a row to select or deselect it.
3. Keep “自动续跑/Auto resume” enabled. When the quota becomes available, codex-TT sends the continuation message automatically.
4. If quota is already available, selecting a conversation may start a resume immediately. Turn off “自动续跑/Auto resume” first if you do not want an immediate message.
5. Use “立即续跑/Resume now” at the bottom when you want to retry manually.

### Status labels

| Status | Meaning | What you can do |
|---|---|---|
| 等待额度 / Waiting for quota | Quota is not available yet, or the next check is pending | Wait, or deselect the conversation |
| 排队中 / Queued | Selected and waiting for its turn in the scheduler | Wait, or click the row to remove it |
| 启动续跑 / Starting | A tool-hosted resume session is starting | Click to cancel |
| 续跑中 / Resuming | The turn runs in codex-TT's private `codex app-server` | Click to stop and interrupt the turn |
| Codex 占用中 / Occupied by Codex | Codex holds the thread's writer lock, so the tool cannot take over yet; it retries every 30 seconds | Wait, or adjust “Use native Codex queue when occupied” in settings |
| Codex 队列中 / In Codex queue | The message is in Codex's native queue, waiting for Codex to take it | Click the row to withdraw the queued message |
| Codex 续跑中 / Running in Codex | The Codex client is running the turn itself | Stop it in Codex; codex-TT cannot interrupt it |
| 已停止 / Stopped | An error occurred, or a turn handed to Codex ended as `interrupted` | Check the conversation in Codex, or use “Resume now” to try again |

“Codex 接手续跑后被中断 / Interrupted after Codex took over” means the turn that Codex ran ended with the `interrupted` status. This usually happens when someone presses Stop in Codex, closes or switches conversations, or Codex cancels the queued turn. It does not mean the quota is exhausted or that the conversation is damaged. codex-TT stops automatic retries in this case to avoid sending repeated continuation messages. If the task really is unfinished, continue it in Codex or click “Resume now” again.

> “Resume now” and re-selecting a conversation both send a new continuation message. Check the current task state first.

## Settings

- **自动续跑 / Auto resume**: Global switch. Turning it off pauses automatic messages and tries to withdraw messages still in the Codex native queue.
- **允许使用 credits / Allow credits**: Off by default. Whether to consume credits when ordinary quota is unavailable.
- **续跑时跳过审批 / Skip approvals for resumed turns**: Starts a tool-hosted resumed turn with the `never` approval policy. Enable only for tasks you trust.
- **Codex 占用时改用原生队列 / Use native Codex queue when occupied**: On by default. When the Codex desktop app owns a conversation, hand the continuation to Codex's native queue. When off, codex-TT only waits for the lock and retries.
- **最多尝试次数 / 同时续跑数 / Max attempts / Max concurrent**: Limits automatic retries and concurrency.
- **续跑指令 / Continuation prompt**: Text sent back to the original conversation. By default it first asks Codex to check existing progress and avoid repeating completed work.
- **窗口 / Window**: Show only when Codex is foreground, dock side, outside/inside placement, prevent sleep, and launch at login.
- **网络访问 / Network**: Automatic, follow system proxy, or direct. Automatic tries the system proxy first and then direct if needed.
- **codex.exe 路径 / codex.exe path**: Discovered automatically; can be overridden manually.
- **诊断 / Diagnostics**: Current `codex.exe` version, protocol capabilities, discovered Codex window, and scan status.

## How it works

codex-TT does not take over the app-server owned by the Codex desktop app. It starts its own `codex app-server` child process and reads data from the same `CODEX_HOME` over JSON-RPC:

- Quota and conversations: `account/rateLimits/read`, `thread/list`, `thread/turns/list`, `thread/read`, `thread/goal/get`
- Tool-hosted resume: `thread/resume`, `turn/start`, `turn/interrupt`, `thread/goal/set`

Normal flow:

```text
Read quota and main conversations
  → continue only when the backend reports ordinaryUsageAllowed = true (or credits are explicitly allowed)
  → thread/resume
  → turn/start with the continuation message
  → watch turn/completed
      → completed: remove the arm
      → usage limit again: wait for the next reset
      → other failure or interruption: stop and notify
```

### When the Codex desktop app owns a conversation

The Codex desktop app keeps the writer lock for an open conversation even while it is idle. An external app-server's `thread/resume` then reports:

```text
thread <id> already has an active writer
```

This is not a permanent failure. With “Use native Codex queue when occupied” enabled, codex-TT does this:

```text
thread/resume fails (active writer)
  → official CLI: codex queue --thread <id> --message "<continuation>" (without --resume)
  → remember the queued item ID and the latest turn ID before submission
  → poll thread/queue/list and the conversation's latest turn
      → the item is still queued but a new turn appeared: delete the duplicate item and stop tracking
      → the item disappeared and a new turn started: Codex is running it
      → completed: remove the arm; usage limit again: wait; failed/interrupted: stop and notify
      → the item disappeared and no new turn appeared within 120 seconds: report an error
      → native fallback disabled: show “Occupied by Codex” and retry after 30 seconds
```

Queue reads and deletions use `thread/queue/list` and `thread/queue/delete`; submissions use the official `codex queue` CLI. codex-TT never writes the Codex queue database directly.

### Compatibility with Codex updates

- `codex.exe` is discovered from the Codex installation directory at every launch. No version number or hashed directory is hard-coded.
- Protocol capabilities are detected from the installed Codex's `codex app-server generate-json-schema`; missing methods appear in Diagnostics.
- If `thread/turns/list` is unavailable, the adapter falls back to `thread/read`.
- `thread/list` occasionally returns multiple snapshots for one thread ID. codex-TT deduplicates by ID and keeps the newest record.
- Protocol code is isolated under `src/main/codex/`. The app does not inspect or simulate the Codex window DOM.

These interfaces are still experimental. If a future Codex version changes method names or queue behavior, codex-TT enters an explicit error state instead of silently resending messages.

## Data and privacy

- **No server operated by this project and no telemetry.** Continuation messages go only through your local Codex installation to the conversation in your own account.
- Settings and arms are stored locally in `%APPDATA%\codex-TT\state.json`; logs are stored under `%APPDATA%\codex-TT\logs\`.
- codex-TT does not directly read or write Codex's `state_*.sqlite`, `thread_history_*.sqlite`, or `queue_*.sqlite` files.
- It does not modify the Codex installation directory or executables.
- Only main conversations of the current account are handled. Subagent threads and same-named subagents are filtered out.
- The repository and release archive contain no user settings, conversation content, account tokens, or logs.

## Known limitations

- Windows 10/11 x64 only. There is currently no macOS or Linux build.
- Codex's app-server and queue are experimental interfaces. codex-TT detects the capabilities of the installed CLI at runtime.
- codex-TT cannot stop a turn that the Codex client is running; stop it in Codex instead.
- Not every approval request can be answered automatically. Tool-hosted resumed turns may stop when they require manual approval or input. Codex-owned turns follow the Codex approval settings.
- The native-queue path is handled as one continuation message and one new turn. It does not provide complete unattended `/goal` multi-turn tracking.
- Codex can interrupt a turn that it owns. On seeing `interrupted`, codex-TT stops automatic retries.
- Exiting codex-TT interrupts tool-hosted turns. **A message already submitted to the Codex native queue, or a turn already running inside the Codex client, is not withdrawn or stopped when codex-TT exits.** Withdraw it or stop it in Codex before exiting if needed.
- Release builds are unsigned, so Windows SmartScreen may warn about an unknown publisher.
- There is no automatic update mechanism yet.

## Build from source

Requirements: Windows 10/11, Node.js 22+, pnpm, and a signed-in Codex desktop app.

```powershell
pnpm install
pnpm test
pnpm run pack
```

Output:

```text
dist\codex-TT-win32-x64\codex-TT.exe
```

The whole `codex-TT-win32-x64` folder is portable and must be distributed together. For development:

```powershell
pnpm start                 # start
pnpm show                  # force the panel to show
pnpm dev                   # enable DevTools
pnpm dev:show              # enable DevTools and force-show
pnpm test                  # 28 unit tests
```

If launching from a terminal that injects Electron environment variables produces an `app.setAppUserModelId` error, clear it first:

```powershell
Remove-Item Env:ELECTRON_RUN_AS_NODE
```

## Project layout

```text
src/main/          Electron main process, scheduler, Codex adapter, window docking
src/main/codex/    app-server JSON-RPC client, binary discovery, capability detection
src/renderer/      Panel HTML/CSS/JS
src/preload/       Safe preload API
src/helper/        PowerShell/C# window watcher
src/shared/        Quota, thread-state, and error classification
test/              Node built-in tests
scripts/           Icons, packaging, and development CDP helper
```

## Release notes

### v1.0.4

- Fixed duplicate conversations in the quota-interruption list caused by Codex `thread/list` occasionally returning multiple snapshots for the same thread ID.
- Thread rows are deduplicated by ID, keeping the newest snapshot; an active record wins when timestamps are equal.
- The release archive now includes the interface screenshots so the offline README displays them too.

### v1.0.3

- Renamed the project to **codex-TT** across the app, window, tray, data directory, and release filenames.
- Set the version to v1.0.3 and moved settings to `%APPDATA%\codex-TT`; settings from older versions are not migrated automatically.
- Added automatic fallback to the official `codex queue` native queue when the Codex desktop app holds a thread's writer lock, including queue monitoring, withdrawal, and duplicate prevention.
- Added the “Occupied by Codex / In Codex queue / Running in Codex” states and the native-queue fallback setting.
- Added Chinese and English documentation and a portable Windows x64 archive that works without a development setup.

## License

[MIT](LICENSE) © 2026 NikiYaooo

Codex is a product of OpenAI. This project is not affiliated with OpenAI.
