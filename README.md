# pm-budget

pm-budget records quota readings, tracks spend per pm item, and checks whether an estimate fits the budget before an agent starts work. Items with spend or caps show a budget line in `pm context`.

## Start with a synthetic reading

Use Node 22.19 or later and pm CLI 2026.12.29 for this walkthrough. pm-budget supports pm CLI 2026.12.11 or later.

Before the first npm release, run `npm pack` in the source checkout with its dependencies installed. Copy the resulting archive into your project. Use either npm or Bun and substitute your archive's filename if it differs.

```sh
npm install @unbrained/pm-cli@2026.12.29 ./pm-budget-2026.12.22.tgz
```

```sh
bun add @unbrained/pm-cli@2026.12.29 ./pm-budget-2026.12.22.tgz
```

Run the rest from that project. Skip `pm init` if it already has a tracker. A plain directory works.

```sh
export PATH="$PWD/node_modules/.bin:$PATH"
pm init budget-demo --defaults --agent-guidance skip
pm package install ./pm-budget-2026.12.22.tgz --project

pm create --id task-1 --type Task --title "Summarise weekly notes"
pm budget meter add team-weekly --unit percent --period week --reset 2026-03-02T09:00:00Z
pm budget sample team-weekly --used 28 --capacity 100 --at 2026-03-04T09:00:00Z --op reading-1
pm budget gate task-1 --meter team-weekly --estimate 2 --now 2026-03-04T09:00:00Z --json
pm budget spend task-1 --meter team-weekly --amount 2 --op run-1
pm budget status task-1
```

The example fixes the reading and evaluation times so the gate returns `"admit": true` whenever you run it. For live use, omit `--at` and `--now` and take a fresh reading. Use an ISO timestamp with `Z` or an explicit UTC offset when you supply a time. Use `--period none` for a meter that only tracks spend and caps.

## Daily use

- **Check a launch.** Launch on exit 0. Exit 4 means a cap, forecast or write conflict refused the launch. Exit 2 means the input or forecast needs attention, or the item is already terminal. Exit 3 means the item or meter is missing. Exit 1 means tracker data was unavailable.
- **Record spend.** Use the meter's unit and keep the same `--op` when you retry a write. Use a new ref and a negative amount for a correction. You can record final spend on a closed item. Deleting an item removes its spend from live totals.
- **Set a cap.** `pm budget set task-1 --meter team-weekly --limit 12 --policy warn` warns when an estimate exceeds the cap. A `hold` cap refuses it. Caps include descendants. `pm budget clear task-1 --meter team-weekly` clears the cap. Loosening or clearing a hold needs [reviewer approval](ARCHITECTURE.md#hold-approvals).
- **Check totals.** `pm budget status` accepts an item, `--epic` or `--tag`. `pm budget report --by item --limit 10` groups spend by item. Other groups are `epic`, `tag`, `author` and `meter`. Each amount keeps its meter and unit.
- **Project a window.** `pm budget forecast team-weekly --now 2026-03-04T09:00:00Z` shows the reading, budget line and projected use at reset. The projection uses the latest two readings in the current window. For non-percent meters, supply `--capacity` on a reading in that window. `--sessions N` tests N further draws the size of the last burst.
- **Import a saved reading.** `pm budget import` accepts `codexbar`, `claude-statusline` or `gh-actions-usage` through `--from`. Give it a file or `-` for stdin, and reuse the same `--at` on retries.

Run `pm budget --help` for commands and `pm budget gate --help` for flags. Budget commands accept `--json`. A launch script is in [docs/examples/launch-gate.sh](docs/examples/launch-gate.sh).

Use `--reserve` to hold headroom when agents launch in parallel. Retry with the same ref and inputs. The hold counts against the meter forecast and enclosing caps until spend with the same `--op`, `pm budget release` with that ref, or expiry. `--ttl` is in seconds and defaults to 900. `pm budget status` shows open holds. An ordinary gate checks headroom without reserving it.

```sh
pm budget meter add launch-minutes --unit minutes --period none
pm budget set task-1 --meter launch-minutes --limit 5 --policy hold
pm budget gate task-1 --meter launch-minutes --estimate 2 --reserve launch-1 --ttl 900
pm budget spend task-1 --meter launch-minutes --amount 1.5 --op launch-1
```

## SDK and MCP

With the package and tracker from the walkthrough, read the meter from JavaScript:

```js
import { createBudgetHost, showMeter } from 'pm-budget';

const host = createBudgetHost('.agents/pm', 'ci-agent');
console.log(await showMeter(host, 'team-weekly'));
```

With pm 2026.12.29 and the standard MCP profile, `tools/list` lists budget action names under `pm_run`. The host advertises a shared options object. For example, call `pm_run` with `{"action":"budget-meter-show","options":{"args":["team-weekly"]}}`. The JavaScript export `budgetCommandSchema` gives the strict input shape used by the package.

Reads support up to 10,000 items and 10,000 entries per ledger. Each input amount has a maximum magnitude of 9,007,199,254,740,991. Very large totals may round when shown as JSON numbers. See [ARCHITECTURE.md](ARCHITECTURE.md) for storage, forecast rules and test evidence.
