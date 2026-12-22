<p align="center">
  <strong>English</strong> ·
  <a href="README.ko.md">한국어</a>
</p>

# CC Menubar

The macOS menu-bar app and click-to-open usage panel for TeamClaude and TeamCodex.
It lives in this repository next to the proxy and the TUI; no separate desktop app is needed.
It is a native Swift/AppKit executable with no Electron, Tauri, React or npm runtime packages.

**Download (beta):** [CC Menubar 0.1.0-beta.5](https://github.com/sangrokjung/teamclaude/releases/tag/menubar-v0.1.0-beta.5), universal (Apple Silicon and Intel), macOS 13+. See [Install from a release](#install-from-a-release).

<p align="center">
  <img src="../docs/assets/menubar-panel-en.png" alt="CC Menubar overview tab" width="49%">
  <img src="../docs/assets/menubar-panel-en-claude.png" alt="CC Menubar Claude tab" width="49%">
</p>

## The panel

Clicking the menu-bar item opens a 520pt panel. The header shows the title, the time of the data, and how many accounts
need a person ("To fix N"). Below it are six tabs. The panel is as tall as the overview tab (at least 400pt of body, at most
the screen); a longer tab, such as the Claude tab with many accounts, scrolls inside the body. The height does not change while
the menu is open.

| Tab | Contents |
|---|---|
| Overview | Accounts routable now with per-state counts and the next return, four lanes (Claude Fable, Codex, Grok, agy), the Claude ledger (session bars for accounts taking requests, accounts coming back, excluded), accounts to fix, weekly burn outlook |
| Claude | Accounts grouped by state. Resets are stated once in the column heads. A small symbol next to each name shows the plan state, and a recorded cancellation adds a line such as "Cancel scheduled · ends 11/12 · 14d left". Click a row to expand the plan record (state, end date, evidence, when it was recorded), concurrency, request count, per-window resets and the re-auth, measure and plan actions |
| Codex | The TeamCodex pool (5-hour and 7-day bars with their own resets per account), the plan state at the right of each plan line (click to expand the plan record), recovery buttons, cancel-confirmed accounts grouped below the list, and Codex usage on this Mac |
| Burn | Subscription spend and per-service verdicts, what to do first, ccusage usage (cost) |
| CLI | Grok and agy per machine (see below), Higgsfield credits, and the words used for missing values |
| Models | Which models the agent system uses and how much (7d · 14d · all × calls · output tokens · all tokens): Claude calls, Codex demand as Pro 200 accounts per week (estimate, with range and lower-bound marks), five sources each in its own unit (Claude Code, Codex CLI, Codex adversarial review, Codex impl loop, Hermes), stacked daily bars, models compared with the previous period, pool weekly usage, Claude 5-hour cycles that ended exhausted, and Codex capacity facts. Days whose records were deleted are hatched |

Bars turn amber from the 98% routing threshold. The thin sky-blue tick on a bar is how much of that window has elapsed;
a fill ahead of the tick means the window will fill before it resets.
The footer has Refresh (R) and the action list (⌘K): measure accounts, import the Claude Code account, add Claude or Codex
OAuth accounts, restart the TeamClaude server, open at login (.app builds only), and quit. Number keys 1–6 switch tabs.
### Plan state

Each account shows one of five plan states: active (confirmed), unconfirmed, cancel scheduled (with an end date, which may be
unknown), end date passed, and cancel confirmed. You can act on them from the expanded row: record a cancellation (end date
unknown, the billing day, or a typed date; evidence from you, the billing page or a confirmation mail), confirm it ended now,
edit the end date, or clear the record (back to active). Confirming and clearing take a second click. After each action the
footer shows the result with Undo for six seconds.

- Claude accounts are recorded on this Mac only and merged with the record the proxy reports (the newer one wins).
- Codex accounts are recorded in the proxy config through `teamcodex codex subscription cancel|clear … --account-uuid`,
  only for rows whose identity is known. Confirming ended runs `cancel` without an end date (the proxy confirms it on the next
  auth failure) and also keeps a local record so the panel shows it at once. When the running proxy cannot reload the account,
  the result says it applies after a proxy restart; the app never restarts the proxy. If the command fails, the local record
  is left unchanged. When the local record and the proxy disagree, the expanded row shows both.
- In "To fix", an auth-error account with a recorded cancellation offers "Confirm ended" instead of re-auth, confirmed accounts
  drop out, and a cancelled Codex account is never offered "Re-enable".

The visual rules (colors, type, spacing) are in [DESIGN.md](DESIGN.md).

### Dashboard link

A button in the footer opens a page you choose (for example an AI cost dashboard) in the browser and closes the menu.
The same entries are in the action list (⌘K, app group). The address is not in this repository; the app reads
`~/.config/cc-menubar/links.json`:

```json
{"links": [{"title": "AI cost dashboard", "url": "http://100.x.y.z:8790/"}]}
```

Only `http` and `https` URLs with a host are used (up to five; titles longer than 24 characters are shortened). The footer shows
the first one. If the file is missing or broken, or no entry is valid, the button is hidden. The file is read every minute.

### Hub dashboard: tokens by tool and NAS storage

The CLI tab can show two more sections read from a hub dashboard (fleet-monitor): today's tokens for Claude Code, Codex,
Grok and Antigravity (`GET <base>/api/tokens?range=day`, field `tools[]`) and the office NAS (`GET <base>/api/nas`: RAID
rebuild progress, SSD temperature, volume use, SMART). The address is not in this repository; the app reads
`~/.config/cc-menubar/fleet-monitor.json`, or the env `CC_MENUBAR_FLEET_MONITOR_BASE` (which wins, and an invalid env value
hides the feature instead of falling back to the file):

```json
{"base": "http://100.x.y.z:8791"}
```

Only `http`/`https` with a host (and port) is accepted; a path, query, user info or fragment hides the sections, and so
does a missing file. The app asks every 60 seconds off the main thread, waits at most 5 seconds, reads at most 1 MiB per
response (cut while receiving) and does not follow redirects. Each tool row shows today's total, input / output / cache
read / cache write (and reasoning), last use and calls; a state other than `ok` is written next to it (No records, Collect
error, Stale). The NAS line reads like "RAID rebuild 6.2% · ~15h · SSD 43°C · 1.3/14.6TB" (sizes in 1024 units, as `df -h`);
press it for RAID, SSD, disk and volume details. "Dashboard not connected" with the reason (no answer, timed out, HTTP
error, bad response, no per-tool fields) is shown when a call fails; earlier values stay, dimmed, with "values from N
min ago".

### File import

The action list (⌘K, app group) can hand files to a command on this Mac, for example a script that imports bank or card
exports into your own ledger. Pick one or more files, or drop them on the menu-bar icon (the first entry takes drops).
The command and its paths are not in this repository; the app reads `~/.config/cc-menubar/importers.json`:

```json
{"importers": [{"title": "Import files", "command": ["/usr/bin/python3", "/path/to/import.py"],
                "extensions": ["csv"], "timeout_seconds": 900}]}
```

- `command[0]` must be an executable absolute path. It runs without a shell, with the fixed arguments followed by one
  argument per file. Files stay on this Mac; the app only passes their paths.
- The last line of standard output that is a JSON object with `added` and `duplicates` is the result:
  `{"added": 12, "duplicates": 3, "from": "2026-10-01", "to": "2026-11-27", "failed": 0, "message": "…"}`.
  A notification shows "12 added · 3 duplicates · 2026-10-01 ~ 2026-11-27", plus failures and the message.
- One import runs at a time. `timeout_seconds` is 10–3600 (default 900); on timeout the command is stopped.
- Up to three entries; `extensions` filters the file picker and drops (empty means any file). If the file is missing or
  broken, or no entry is valid, the action and the drop target are hidden. The file is read every minute.

### Grok and agy per machine (CLI tab)

The CLI tab shows Grok and agy as a table with one row per machine: Grok (state dot, usage % and bar, time to the weekly
reset), agy (state dot, weekly and 5-hour remaining, time to each reset), last used and today's count (Grok sessions / agy
conversations). Neither tool reports a limit number, so values are percentages ("Grok limit: weekly 100%").
States are written out as well as colored: OK, Caution (less than 20% left, Grok token expired, needs check, machine offline,
"Fetch lag N m" when the last successful read is older than 5 minutes or the latest read failed, so an old value is never shown as fresh),
Problem (not installed, login needed, collect failed, a machine's snapshot older than 5 minutes shown as "Stalled N m").

- Every Mac's menu bar writes its own snapshot every minute to `~/.cache/cc-menubar/cli-status.json` (temp file, then
  rename). It holds states, percentages, times and counts only, never tokens:
  `{"schema":1,"host","written_at","grok":{"installed","auth","usage_pct","period_end","last_used","sessions_today"},
  "agy":{"installed","auth","groups":[{"name","weekly_remaining_pct","weekly_reset","five_hour_remaining_pct","five_hour_reset"}],
  "last_used","conversations_today"}}`, plus per tool `last_ok_at`, `fetch_failed` and `sessions_today_partial` /
  `conversations_today_partial`. Last used and today's counts come from the modification times under
  `~/.grok/sessions/` and `~/.gemini/antigravity-cli/conversations/` (`.db-shm` files are ignored because every agy run,
  including the menu bar's own `/usage` call, touches all of them). A scan stops after 20,000 entries; a capped count is
  shown as a lower bound such as "40+".
- The menu bar's own agy `/usage` call never opens a browser. When agy cannot authenticate silently (no token, or the
  network is down so the token cannot be checked) its print mode runs `open <Google sign-in URL>` and waits 60 seconds,
  so a 60-second poll opened one tab per call (2026-12-12: 40 to 60 tabs per Mac during a one-hour outage). The call now
  runs with an `SSH_CONNECTION` marker (agy then only prints the URL), with a no-op `open` first on `PATH`
  (`~/.claude/cache/cc-menubar-agy-bin/open`), and is stopped as soon as the sign-in notice appears. The first
  notice keeps the last value and is checked again after 2 minutes (it may be a network blip); if it repeats, the agy
  card and the table show "login needed" and the next checks wait 10 minutes, 30 minutes, then one hour at most
  (`AGY-AUTH:` lines in `cc-menubar.log`). The refresh button checks at once. Sign in with `agy` in a terminal if the
  state stays after the network is back.
- On the hub, `python3 scripts/fleet-cli-collect.py --manifest <manifest.json> --once` reads every node's snapshot over
  `ssh -o BatchMode=yes` (8 at a time, 20 s per host, at most 256 KiB each) and writes `~/.claude/cache/fleet-cli.json` (a host with a wrongly typed field or more than 32 agy lanes is `parse`; a total over
  2 MiB is not written, and the menu bar refuses a file over 2 MiB):
  `{"collected_at", "hosts": [{"name", "ok", "error", "status"}]}`. The hub's own file is the `hub` row. A node with
  `"menubarOfflineOk": true` that cannot be reached is shown as Offline. Without `--once` it repeats every 60 seconds; nothing
  installs it as a LaunchAgent.
- The table draws up to 32 machines; the rest are counted on one line ("+N more · M problem") and in the section summary.
- Without `fleet-cli.json` (a worker Mac) the table shows only this Mac. If the collector file is older than 3 minutes the
  table head says "Collector stalled".

## QA hook

The hook is disabled by default. Enable it only for a local QA session:
The app accepts requests only while this user-owned directory is mode `0700` and contains the `ENABLED` file; otherwise it ignores the request file.

```sh
menubar/qa.sh enable
menubar/qa.sh run                  # or: menubar/qa.sh run steps.json
menubar/qa.sh disable
```

Results are written below `~/Library/Application Support/cc-menubar/qa/out/<id>/`. Captures are rendered from the live panel without AppleScript, accessibility permission, or screen-recording permission. Captured PNGs can contain account information; treat and share them carefully.

## Language

The UI is in Korean or English. If the first preferred language in System Settings is Korean, the panel is Korean;
otherwise it is English. All UI strings live in `Sources/L10n.swift`. For testing you can pin the language:

```sh
CC_MENUBAR_LANG=en menubar/.build/cc-menubar --dashboard-snapshot <status.json> /tmp/panel.png
```

## Development and install

Requires Apple Silicon macOS 13+, Xcode Command Line Tools (Swift) and Python 3.
Run from the repository root.

```sh
npm run menubar:test
npm run menubar:build
npm run menubar:install
# to install a build you already verified
npm run menubar:install -- --binary "$PWD/menubar/.build/cc-menubar"
```

`menubar:build` saves a candidate to `menubar/.build/cc-menubar` only after the tests and snapshots pass.
The snapshots cover the table render, an empty HOME with no tools (a not-installed notice in every tab), and language
(no Hangul in the English panel, the reference copy in the Korean panel).
It does not touch the running app. Install backs up and atomically replaces `~/Applications/cc-menubar/cc-menubar`
and registers the `com.qjc.cc-menubar` LaunchAgent. That path is independent of the development checkout, so building an
old branch does not change the running panel. Existing account config, keychain, usage cache and UserDefaults are kept.

The test runner pins `CC_MENUBAR_LANG=ko` because existing assertions check Korean copy.
On a busy host, run tests and builds through your organization's qgate or an isolated macOS worker.
Install the menu-bar app on the Mac with the logged-in GUI session. The proxy is never restarted.

To look at the panel, use the offscreen snapshot. It renders one image per tab and prints the drawn strings as
`TEXT <tab>=` lines.

```sh
python3 menubar/Tests/make_dash_fixture.py /tmp/fixture.json --codex
menubar/.build/cc-menubar --dashboard-snapshot /tmp/fixture.json /tmp/panel.png            # six tabs
menubar/.build/cc-menubar --dashboard-snapshot /tmp/fixture.json /tmp/panel.png --tab claude --expand acct-13
```

## Keeping several Macs on the same build

If you run one hub Mac and several worker Macs (each with the menu bar installed), the hub can push its build to the
others automatically. List the workers in a JSON manifest:

```json
{"menubar": "/Users/me/Applications/cc-menubar/cc-menubar",
 "nodes": [{"id": "worker1", "host": "worker1", "python": "/opt/homebrew/bin/python3"}]}
```

`host` is an ssh destination that works non-interactively (`ssh -o BatchMode=yes <host>`). Then, on the hub:

```sh
python3 menubar/fleet-propagate.py install --manifest ~/path/to/manifest.json
```

This copies the propagation kit next to the installed app (`~/Applications/cc-menubar/fleet/`) and registers the
`com.qjc.cc-menubar-fleet` LaunchAgent. It wakes when the hub binary is replaced, and every 10 minutes as a fallback.
A build is pushed only after the hub's own menu bar has been running it for 20 seconds and `--selftest` passes, so a
build that breaks on the hub never reaches the workers. Each worker is updated in place (the folder its LaunchAgent
already points at) through `install.py`, then checked by hash, running process and `--selftest`. Workers that are
offline are retried on the next round; failures are listed in `fleet/FAILED` and `fleet/last-ok` records the last clean
round. Set `"menubarAutoUpdate": false` on a node to leave it alone. Set `"menubarOfflineOk": true` on a node that may be powered off (e.g. a laptop): when the first ssh connection cannot reach it, the round skips it instead of failing (failures after connecting still fail). One manual round: `fleet-propagate.py run --manifest ...`.

## Install from a release

Download from GitHub Releases. macOS 13 or later, universal (Apple Silicon and Intel).
The app is not signed or notarized with an Apple developer ID, so you have to open it once by hand.

1. Download `CC-Menubar-<version>-macos-universal.zip` and the matching `.sha256` file.
   In that folder, `shasum -a 256 -c CC-Menubar-<version>-macos-universal.zip.sha256` should print `OK`.
2. Unzip and move `CC Menubar.app` to `/Applications`.
3. The first time, right-click the app in Finder → Open → Open.
   If macOS says the app "is damaged and can't be opened", clear the quarantine flag and open it again:

   ```sh
   xattr -dr com.apple.quarantine "/Applications/CC Menubar.app"
   ```

4. In the panel footer's "Actions ⌘K" list, choose "Open at login" to start it when you log in.
   That writes `~/Library/LaunchAgents/dev.teamclaude.cc-menubar.plist`; choosing it again removes the file.
   The item only appears in the `.app` build and is separate from the `npm run menubar:install` setup above.

### When a tool is missing

If a tab's tool (TeamClaude, TeamCodex, Codex CLI, Higgsfield, ccusage, Grok, Antigravity CLI) is not on the Mac,
its card shows a "Not installed" or "No data" notice instead of an error, and the menu-bar title leaves it out.
The plan collector is optional; without its state file the Burn tab shows "Collector not installed (optional)".
The machines line under the TeamClaude header reads `~/.claude/cache/fleet-usage.json` (written by an external collector every minute: `{"collected_at", "hosts": [{"name", "ok", "load1", "cores", "mem_free_pct", "disk_free_gb"}]}`) and shows each machine's load ÷ cores, "offline", or "collector stalled" after 3 minutes; without the file the line is hidden.
If ccusage is installed but a run fails (exit code, timeout, unreadable output), the Usage card shows "Usage Needs check"
with the cause instead of "No data". When earlier values exist they stay on screen, and the Usage card and its header get
a "refresh failed (cause) · previous values" note.
The Usage card runs `ccusage daily` once every 15 minutes; this week (Monday start), this month, all-time and the
per-model breakdown are summed from that one result, so `ccusage weekly` and `monthly` are never run.

The menu-bar app does not inherit your shell PATH, so it looks for executables itself, in this order:

1. Override `CC_MENUBAR_<TOOL>_BIN` (if the path is wrong it shows "Not installed" instead of trying elsewhere)
2. The existing candidate paths used by the internal install
3. Login shell `/bin/zsh -lc 'command -v <tool>'` (2-second limit, remembered while the app runs; the shell runs in its own
   process group, and the whole group is ended on timeout or when a child started by the shell config keeps the output open)
4. Homebrew (`/opt/homebrew/bin`, `/usr/local/bin`) → npm global prefix → fnm, nvm, Volta default aliases → `~/.local/bin`

If a tool is installed but shows as missing, set its path. The startup log has one `TOOL <name>=<path>` line per tool.

| Variable | For |
|---|---|
| `CC_MENUBAR_TEAMCLAUDE_BIN`, `CC_MENUBAR_TEAMCODEX_BIN` | teamclaude, teamcodex CLI |
| `CC_MENUBAR_NPX_BIN` | npx used to run ccusage |
| `CC_MENUBAR_HIGGSFIELD_BIN`, `CC_MENUBAR_GROK_BIN`, `CC_MENUBAR_AGY_BIN`, `CC_MENUBAR_CLAUDE_BIN` | each CLI |
| `CC_MENUBAR_TEAMCLAUDE_PORT`, `CC_MENUBAR_TEAMCODEX_PORT` | default port when the config has none (3456, 3457) |
| `CC_MENUBAR_TEAMCLAUDE_LABEL` | launchd label of the TeamClaude proxy (default `com.qjc.teamclaude`) |
| `CC_MENUBAR_LANG` | pin the UI language (`ko` or `en`, for testing) |

An app launched from Finder does not see shell variables. Set them with `launchctl setenv CC_MENUBAR_GROK_BIN /path/to/grok`
and reopen the app (cleared on reboot), or put them in the login item plist's `EnvironmentVariables`.
The launchd label can also be set with `defaults write dev.teamclaude.cc-menubar teamClaudeLaunchdLabel <label>`
(the environment variable wins). If the label is not registered with launchd, "Restart TeamClaude server" does not use
kickstart: when the server is down it starts `teamclaude server` in the background, and when it is running it leaves it alone.

### Building a release (maintainers)

```sh
bash menubar/package-app.sh 1.0.0
```

This compiles arm64 and x86_64 separately, joins them with `lipo`, and writes `menubar/.build/CC Menubar.app`,
`menubar/.build/dist/*.zip` and `*.sha256`. It only ad-hoc signs (`codesign -s -`). Pushing a `menubar-v<version>` tag runs
`.github/workflows/menubar-release.yml`, which tests, packages and creates a draft Release; a person publishes it.
Running the workflow by hand (workflow_dispatch) without a tag only uploads the artifacts and creates no Release.

## What lives here

- `Sources/`: menu bar, panel (overview, account pools, usage, subscriptions, burn outlook) and the string table
- `DESIGN.md`: the panel's visual rules
- `Tests/`, `run-tests.sh`: Swift/Python regression checks and snapshots
- `../scripts/subscription-monitor.py`, `subscription-monitor-browser.js`: the optional plan collector
- `../scripts/model-usage-collector.py`: the optional model usage collector for the Models tab
- `build.sh`, `install.sh`: standalone build and install
- `package-app.sh`: universal `CC Menubar.app` (zip and sha256) for public releases

Account data comes from `~/.config/teamclaude.json`, `~/.config/teamcodex.json` and the local server state.
External CLIs (Grok, Agy, Higgsfield, ccusage) are only used for their own cards.
The plan collector is optional, needs the existing browser tool and qgate, and is not started by the menu-bar install.
The Models tab reads only `~/.local/state/cc-menubar/model-usage.json`. `python3 scripts/model-usage-collector.py` writes it from
local logs (Claude Code and Codex session logs, review receipts, impl loop ledgers, Hermes `state.db`, the proxy status) using only
the Python standard library. It reads only lines added since the last run (offsets kept in `model-usage.sqlite` next to the JSON),
keeps daily totals after the source logs are deleted, and writes accounts as sequence labels (C01, X01) without e-mail, names,
tokens or conversation text. `--install` registers an hourly `com.qjc.cc-model-usage` LaunchAgent through qgate; nothing installs it
automatically. Without the JSON the tab shows "Model usage not collected yet".
If an existing collector LaunchAgent points at an old repository, move both the script path in its `ProgramArguments`
and its `WorkingDirectory` to this repository. Live mailbox checks are opt-in.

## Origin and known limits

Migrated from `menubar/` and the two plan-collector scripts at commit `ff70e27742208d4eea0900e98945abcc9810d9fa`
of `sangrokjung/cc-visualizer`. Original author: Sangrok Jung.
This repository is now the source of truth for the menu bar; the desktop app in the original repository is not built or
shipped by this project.

The runner reports two availability methods (a second-vs-day boundary check and an old local QA hash check) as
known-red. Mailbox checks are opt-in. The migration did not widen the exception list or loosen assertions.

The panel shortcuts (R, 1–6, ⌘K) are received by 1pt-tall menu items that carry key equivalents, because custom views
do not receive key events while a menu is tracking. Offscreen snapshots cannot exercise that path; check it in the real menu.
