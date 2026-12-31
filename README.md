# AI-first OS

Talk to one calm operating system from your phone or desktop. It clarifies your idea, routes each stage to the right terminal agent and model effort, coordinates agents over a local file-backed bus, cross-checks every build with a second model, fails over automatically when any subscription hits a quota wall, and delivers one Total Output card.

Zero runtime dependencies. Requires Node.js 22+ (uses native `node:sqlite`).

## Quick Start

```bash
node bin/aios.cjs desktop
```

Or run headless as a background daemon (ideal over Tailscale/SSH):

```bash
node bin/aios.cjs daemon
```

## Architecture

- **Single Source of Truth (`~/.aios/os.db`)**: Local SQLite WAL database tracks tasks, chat threads, terminal agent bus exchanges, persisted provider quota reset clocks, discovered models, and digest-bound approvals.
- **External Private Profile (`~/.aios/profile.json`)**: Your project roots, repo stakes (`critical`, `standard`, `sandbox`), Obsidian vault path, Tailscale address, and connector toggles live outside any repository.
- **Unified Terminal Agent Runtime**: Orchestrates your 4 terminal CLI harnesses (`claude`, `codex`, `antigravity`, `opencode`) over isolated git worktrees (`aios/<taskId>`) with per-project concurrency locks, live step streaming, and real git diffs.
- **Stakes-Aware Auto-Routing & Failover**:
  - `critical`: Flagship workhorse planner -> workhorse builder -> mandatory **distinct** cross-model auditor -> 1-tap merge approval.
  - `standard`: Workhorse planner -> balanced builder executing `plan.md` -> distinct workhorse auditor (escalates if fixes stall).
  - `sandbox`: Fast planner -> fast/cheap/free builder -> auto-merge on green tests + clean audit.
  - Automatic failover across subscriptions when usage resets or auth expires, with real clock-based cooldown persistence.
  - Live model discovery with read-only canary checks and 1-tap promotion cards.
- **Terminal Agent Bus**: Agents collaborate through structured JSON artifacts (`brief.md`, `plan.md`, `build-result.json`, `audit-result.json`, `bus/*.json`) inside `~/.aios/runs/<taskId>/` — including builder-to-planner clarification and auditor-to-builder fix loops.
- **Unified 1-Link Sign-In Broker**: When any CLI or external service (GitHub, Vercel, Stripe, Supabase, etc.) needs authentication, the OS pauses the task, sends a single secure sign-in card to desktop and phone, stores credentials in the OS keyring, and resumes automatically.
- **Bidirectional Connectors**: OpenAPI 3.1 intake for Muse, local GrokBot detection, SSH `.wake` queue watching, and optional Google Sheet status sync.
- **One Responsive UI**: One clean chat-first surface served directly by the local daemon for both desktop and mobile (over Tailscale or LAN), with collapsible Terminal Agent Bus and Git Diff drawers.

## CLI Commands

```bash
aios desktop                 # Start unified daemon and open app window
aios daemon                  # Run unified daemon headless
aios chat "<text>"           # Submit a request or reply to a task
aios wake <text|taskId>      # Enqueue a task or resume an existing one
aios status [--json]         # Queue status, active tasks, CLIs, and quotas
aios logs <taskId>           # Thread, agent bus messages, and Total Output
aios pause | resume          # Pause or resume automatic execution
aios models [--refresh]      # List models or run live canary discovery
aios phone                   # Show direct phone pairing URL
aios doctor                  # Verify Node 22+, SQLite, git, CLIs, and hygiene
aios init [options]          # Initialize or update ~/.aios/profile.json
aios autostart on|off|status # Manage sign-in autostart
```

## Desktop Board

**Board** uses the authenticated Agent Tasks spreadsheet set in the private profile at
`connectors.sheetsSync.boardId`. Reading it does not require turning on outbound Sheets sync.
It shows Open, In progress, and Waiting on Dom rows.
Tasks are grouped by known project names and aliases. Older layouts on the Codex MCP path can also supply a Sheet project.
Optional `connectors.sheetsSync.projectLabels` entries with `name` and `aliases` can give the Board clearer labels.

Board reads prefer the Google Sheets API when local credentials are available. The daemon accepts an existing
`authorized_user` Application Default Credentials JSON file or a Google service account JSON key file. At startup
it checks `connectors.sheetsSync.credentialsFile` in the private profile, `GOOGLE_APPLICATION_CREDENTIALS`, then
the standard gcloud ADC location. An explicit path takes precedence. Keep credential files outside the repo.
The credential's Google Cloud project needs the Sheets API enabled, and the credential identity needs at least
Viewer access to the configured spreadsheet. A user OAuth grant needs the `https://www.googleapis.com/auth/spreadsheets.readonly`
scope. The daemon requests that scope for service accounts. Missing or unavailable direct access uses the existing Codex MCP reader.

On Windows, set `transport.boardWake` in the same profile to the existing bridge's absolute
`queueDir`, `stateDir`, and `logPath`, and its Task Scheduler `taskName`. Set `watcherConfigPath` to
the matching watcher's configuration file to show its model and effort settings. The queue panel
displays actual bridge files. **Resume** runs that task and waits for it to come up and, if
the queue was full, free a slot. SSH and the app use the same file format.

The installed Windows bridge routes wakes for Claude and Codex using the current sheet
assignment. **Start** and **Continue** recheck that assignment before queuing. The picker
shows when a different owner or a bridge without a Gemini or Juno lane prevents a wake.

On Windows, `models.preferCodexDesktop` selects the registered Codex desktop package for app work and fallback Board reads.
It locates the current installed package after updates. This app setting and the wake watcher model policy apply to
different execution paths.

## Always-on Board Dispatcher

When the v2 daemon has a board ID, it polls the Tasks tab at startup and every minute. The
default is shadow mode. Use `aios dispatcher status` to see the latest decisions, the
`lastPoll.backlog` listing, and any previously saved jobs and receipts. Shadow mode simulates
up to 6 starts in board order without probing models, contacting recipients, or writing the
board. `dispatcher.mode: "off"` disables polling.

For dispatcher-only projects, create `dispatcher-projects.json` beside the private
`profile.json` and restart the daemon. Use a JSON array of objects with `name`, an
absolute `path`, and optional `aliases` and `repo` fields. The dispatcher combines
these entries with the saved project list in memory and keeps the saved profile intact.

To enable live pickup, add the following to the private profile and restart the daemon.
The legacy bridge and any other automated board consumers must be out of service before
live pickup. The dispatcher claims jobs in the profile's local SQLite database and reads one
paged snapshot per poll. Direct dispatch reads require a Tasks grid with exactly columns A–J
and these headers: ID, Task, To, Status, Latest note, Order, From, Updated, Created, and Spec file.
Codex MCP reads the full legacy layout when the grid has a different width so the dispatcher can
check any extra columns for holds and project exclusions. Put holds and standing instructions
in the task text, status, or Latest note on the ten-column layout.

For a dispatchable handoff, put one supported agent in `To`. Identify one configured
project by name, alias, repo, or exact path. When the Project column is empty, the
dispatcher reads a `Project: Name.` prefix or a `[Project: Name]` marker in Task.
The leading marker may include extra words after a configured name or alias when the
prefix identifies exactly one project. If both markers are present, they must identify
the same project. With no project label, a configured alias that exactly matches the
task ID may identify the project. The mapped path must be an existing directory. Provide a `Spec file`
path or labeled `Spec` text. A spec file must be a nonempty local file inside the mapped
project. When the handoff includes `Spec` text and its local file is missing, the poll
records `spec_file_unavailable` under `validationWarnings` and uses the supplied text.
The task description or spec can supply the acceptance criteria. The result recipient
defaults to `From`. Use dedicated columns where available or put explicit handoff
labels on separate lines in Latest note. `Spec` and `Acceptance criteria` can span lines.

An invalid handoff appears as `bad_handoff` with `validationErrors` in the latest poll.
Live dispatch records worker failures locally. It leaves Done, Completed, and Canceled
rows in Tasks and lists them in `lastPoll.terminalRows`. Google Sheets cannot make a
positional write conditional on row identity, so the dispatcher leaves row notes and
automatic archiving disabled. Task lookups still read completion details in Done columns K-N.
Trial, reference, and standing rows appear in the backlog. Mark a trial with `Trial` in the Type column or prefix the task with
`Trial:` on the ten-column layout.

```json
{
  "dispatcher": {
    "mode": "live",
    "models": {
      "antigravity": { "modelId": "<exact installed model ID>" }
    },
    "junoEnabled": true
  }
}
```

Add exact `claude` or `codex` models under `models` to dispatch their rows as well. Each
local CLI must pass the existing version, sign-in, and model preflight before the dispatcher
reserves a slot. Local workers return read-only results. The dispatcher shares one limit
of 6 automatic starts per America/Chicago calendar day across all lanes. It skips held
rows and excluded project rows. Pending jobs have no
expiry and need a fresh eligible board row before they can start. The dispatcher discovers local candidates
in one poll and runs their preflight before loading the next poll's snapshot, so it can check for board changes
made during preflight. Preflight also checks that the selected CLI supports the dispatcher's isolation options.

Juno uses the authenticated Muse connector. The Muse OpenAPI exposes
`getJunoDispatchQueue`, `acceptJunoDispatch`, and `finishJunoDispatch` when the Juno route
is enabled. Juno calls the queue operation when available, reuses a generated UUID when
retrying acceptance, and begins after receiving a start receipt. The same UUID records
the result and recovers an accepted assignment from the queue after a disconnect.
Without a Muse client checking this queue, Juno's rows remain queued.

On Windows, `aios autostart on` registers the existing per-user sign-in launcher for
the daemon supervisor. `aios autostart off` removes that registration. The supervisor
restarts the daemon after a crash. A detached local worker records a 2-minute lease and renews
it every 30 seconds. The dispatcher checks that the worker and its harness have stopped before
reclaiming an expired active run. A confirmed transient failure, timeout, or startup watchdog
failure can retry the saved checkpoint twice. Each start counts toward the daily cap and goes
through fresh preflight. The startup watchdog allows 2 minutes for the first output. Active
`xhigh` planning gets a 10-minute window since the latest output, capped at 20 minutes total.
The dispatcher holds unconfirmed external actions for review and records the failure in
`aios dispatcher status`. Juno's accepted work stays available for result delivery after a restart.

## Development & Verification

```bash
npm test                     # Run the full automated test suite
npm run build:installer      # Build self-contained OS installers into dist/
```

See [AGENTS.md](AGENTS.md) for the repository file map and engineering rules.

## License

MIT — see [LICENSE](LICENSE).
