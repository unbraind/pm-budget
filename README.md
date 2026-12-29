# pm-budget

pm-budget tells an agent whether it may start a piece of work, and what that work has cost so far. It records quota readings for a meter (a weekly model quota, for example), keeps a ledger of spend per pm item, caps items or epics, and projects the meter to its next reset. The result is one extra line in ordinary `pm context`, so an orchestrator can see the budget without opening another tool.

- **Before a launch**, `pm budget gate <item> --meter <meter> --estimate <n>` answers with exit code 0 (go ahead) or 4 (over a cap or the forecast).
- **During work**, `pm budget spend <item> --meter <meter> --amount <n> --op <ref>` records measured or estimated cost. Reusing the same `--op` ref is safe when a retry repeats the write.
- **Any time**, `pm budget status`, `pm budget report` and `pm budget forecast` sum spend over an epic and its children and project the current quota window.

## Two-minute start

Requirements: Node 22.19 or later, pm CLI 2026.12.11 or later.

Install into a project (any one of these routes works):

```sh
pm package install pm-budget --project
npm install pm-budget @unbrained/pm-cli
npx --no-install pm package install pm-budget --project
bun add pm-budget @unbrained/pm-cli
bunx --no-install pm package install pm-budget --project
```

Then, in that project, define a meter, record a reading, and gate a launch:

```sh
# A weekly quota meter that resets Mondays at 09:00 UTC.
pm budget meter add team-weekly --unit percent --period week --reset 2026-03-02T09:00:00Z

# Record how much of the quota is used right now (manual reading or an import).
pm budget sample team-weekly --used 28 --capacity 100 --op reading-1
pm budget import --from codexbar quota.txt

# Ask whether an item may launch, then record what it cost.
pm create --id task-1 --type Task --title "Summarise weekly notes"
pm budget gate task-1 --meter team-weekly --estimate 2 --json
pm budget spend task-1 --meter team-weekly --amount 2 --op run-1
```

The `gate` output is a small JSON document. `"admit": true` means go ahead; otherwise the `code` field names the reason (`budget_exceeded`, `window_over_forecast` or `forecast_unsampled`) and the exit code is 4 or 2.

For a local build, run `npm pack` and pass the resulting archive to `pm package install ./pm-budget-<version>.tgz`. The same archive works with `npm install` or `bun add`. The first public release waits for the maintainer's release approval.

## Example AGENTS.md instruction

> Before launching work, run `pm budget gate "$ITEM" --meter team-weekly --estimate "$ESTIMATE"`. Launch only on exit 0. Record measured or estimated spend on that item with a stable `--op` ref. Reuse that ref when retrying the same write.

## Commands

Each command renders TOON by default and accepts `--json`. `pm budget <command> --help` lists flags; `pm contracts --json` exposes the same grammar to hosts.

| Command | Example |
|---|---|
| `meter add` | `pm budget meter add team-weekly --unit percent --period week --reset 2026-03-02T09:00:00Z` |
| `meter list` | `pm budget meter list --limit 10` |
| `meter show` | `pm budget meter show team-weekly` |
| `sample` | `pm budget sample team-weekly --used 28 --capacity 100 --op reading-1` |
| `spend` | `pm budget spend task-1 --meter team-weekly --amount 2 --run run-1 --op cost-1` |
| `set` | `pm budget set task-1 --meter team-weekly --limit 12 --policy hold` |
| `clear` | `pm budget clear task-1 --meter team-weekly` |
| `status` | `pm budget status --epic epic-1` |
| `forecast` | `pm budget forecast team-weekly --sessions 2` |
| `gate` | `pm budget gate task-1 --meter team-weekly --estimate 2 --json` |
| `import` | `pm budget import --from codexbar quota.txt` |
| `report` | `pm budget report --since 2026-03-01T00:00:00Z --by item --limit 10` |

Notes on the commands:

- `spend` accepts a negative amount for a correction. The original entry and its correction each get their own `--op` ref. `--at` sets the observation time.
- `import` reads `codexbar`, `claude-statusline` or `gh-actions-usage` output from a file or stdin. Pass `--at` on retries so the reading keeps its identity.
- `status` takes an item, `--epic` or `--tag`. Reports group by `item`, `epic`, `tag`, `author` or `meter`, with optional `--since`, `--meter`, `--tag` and `--spend-author` filters. Values keep their meter and unit.
- Caps on an item also apply to its descendants. A `warn` cap reports an overrun but still admits the launch; a `hold` cap refuses it. Raising a hold, turning it into a warn, or clearing it needs a reviewer approval; see [hold approvals](ARCHITECTURE.md#hold-approvals).

| Exit | Meaning |
|---:|---|
| 0 | Launch admitted, or command succeeded |
| 1 | Certified tracker data was unavailable |
| 2 | Invalid input, privacy refusal, missing approval, or no usable forecast |
| 3 | Item or meter not found |
| 4 | `budget_exceeded`, `window_over_forecast`, or an optimistic revision conflict |

A ready-made wrapper is in [docs/examples/launch-gate.sh](docs/examples/launch-gate.sh).

## The gate example

Suppose the weekly quota is 100 units and 28 are used. A reading was taken 2 days into the 7-day window, so about 29% of the window has elapsed. With the default 4% margin, the budget line is `100 × (0.29 + 0.04) = 33`. An estimate of 2 brings use to 30, under the line, so the launch is admitted while `used + estimate` stays at or under the line **and** the projected use at reset stays under capacity.

The projection is deliberately simple: it takes the latest reading in the current window, measures how fast use grew since the previous reading, and carries that rate forward to reset. Idle readings (no growth) project no further use. An hour of heavy use projects a full window, so the gate answers `window_over_forecast` until the next reading shows the burst is over. `--sessions N` asks whether N parallel launches, each drawing what the last burst drew, still fit.

## SDK and MCP

`createBudgetHost(pmRoot, author)` binds the directory SDK. Use `addMeter`, `listMeters`, `showMeter`, `recordSample`, `addSpend`, `setBudget`, `clearBudget`, `statusOf`, `forecastStored`, `gateStored`, `importReadings` and `reportStored` for typed operations. `lineFor` returns the derived budget line. `budgetCommandSchema` produces strict JSON Schema for bridges, and `executeBudgetCommand` shares validation with the CLI.

```ts
import { createBudgetHost, addSpend } from 'pm-budget';

const host = createBudgetHost('.agents/pm', 'ci-agent');
await addSpend(host, { item: 'task-1', meter: 'team-weekly', amount: 2, op: 'cost-1' });
```

MCP clients can call the host's `pm_run` tool, for example `{"action":"budget-meter-show","options":{"args":["team-weekly"]}}`. The same dispatcher handles success, unknown ids and input refusals.

## Evidence

The test suite works on a synthetic corpus. A small seeded generator builds three reset-aligned weeks with idle days, missing days and bursts, one week that runs over the forecast, and a set of launches mapped to synthetic items. The tests compute the expected verdicts, gate boundaries, rollups and context lines by brute force from the documented rules, independently of the package code, and a packed install repeats the same flow through the public CLI under npm and Bun.

The forecast was also checked locally against real usage. Nothing derived from that usage is published: no reading, date, item count or measured figure.

## Limits

- The forecast uses only the latest two readings in the current window; older readings do not smooth it.
- Reset-based meters need at least one reading in the current window; without one, `forecast` reports `unsampled` and `gate` refuses.
- Hold caps rely on a reviewer approval recorded in item history; see [hold approvals](ARCHITECTURE.md#hold-approvals).
- Reports and status compute exact totals over the whole tracker, capped at 10,000 items and 10,000 ledger entries per read. Embedded callers can lower both ceilings.
- The context line shows an item's own spend and caps in at most 120 bytes; hierarchical totals come from `pm budget status`.
- Meters are stored as `BudgetMeter` items in the tracker, so they appear in listings and `pm context` rows.
- Everything works in a directory tracker without Git. Git is only needed to distribute tracker changes as branch commits.

See [ARCHITECTURE.md](ARCHITECTURE.md) for storage, merging and the full forecast calculation.
