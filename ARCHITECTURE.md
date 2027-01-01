# pm-budget architecture

## Records and storage

A `BudgetMeter` item stores a name, unit, period, optional reset anchor, and forecast margin. Each meter owns an append-only stream of native `budget_sample` structured notes. Work items own native `budget_spend` notes and an optional `budget_caps` object containing per-meter limits and policies.

First use persists any missing budget field definitions through pm's schema
SDK. Each new field runs pm's compatibility scan against existing item
documents. In a copy of the public pm-cli tracker with 3,688 items, first-use
meter creation took 97.88 seconds with pm-budget 2027.1.1 on pm CLI 2027.1.1.
The repository's test dependency pins pm CLI 2026.12.29. The benchmark profile
attributes 46.6 sampled seconds to the host schema scans.

Meter lookup tries the deterministic ID first. When that ID is absent, a
certified catalog read checks whether a legacy meter already uses the name.
An identical replay of a meter at its deterministic ID performs neither
another schema write nor a catalog read.

Structured notes retain the source, amount, unit, observation timestamp, operation ref, and native write author. Spend can carry a portable run ref and public HTTPS evidence pointer. Raw adapter content is discarded after parsing. The SDK privacy scanner, portable identifier checks, and URL validation reject credential shapes, home paths, email addresses, and URL parameters. Control sequences are removed from accepted refs.

## Mutations and merging

The operation key is scoped to an owner and event type. A repeated key with identical normalized content returns a replay receipt. A repeated key with different content refuses. Supply `--op` before dispatch if a caller needs to retry after an interrupted receipt.

Package locks serialize cooperating writers. The SDK revision precondition binds each append and cap update to the preceding native read. Note collections and their tracker history use pm's existing merge semantics. Spend corrections append compensation. The context line is computed from current notes and caps, so it remains derivable after a merge or interruption. A payload conflict on a reused operation ref fails closed.

A tracker-wide budget lease serializes admission with other budget writes. The gate reads the hierarchy, caps, samples and open holds before appending one reservation note on the launch item. Ancestor caps include holds in their subtree and meter forecasts include every open hold on the meter. A matching spend or release ends a hold in the same item ledger. Expiry is evaluated at read time. This coordination applies to callers sharing one tracker and using the package's budget commands or SDK.

## Hold approvals

A maintainer registers a single native review policy scoped to a preview-only tag. The tag is supplied to the policy check and stays out of stored items. The reviewer must be a different workflow actor from the requester.

```sh
pm schema policy-put budget-hold-raise --definition '{"id":"budget-hold-raise","effect":"advise","subject":{"tags":["budget-hold-raise-preview"]},"rule":{"kind":"approval","fields":["budget_caps"],"authors":["budget-reviewer"]}}'
PM_AUTHOR=budget-reviewer pm schema policy-approve work-1 --policy budget-hold-raise --message 'Reviewed the current cap'
pm budget set work-1 --meter codex-weekly --limit 16 --policy hold
```

The host verifies the approval against sealed item history and current cap content. Each cap write advances a generation in the approved record, so returning to a previous limit still requires fresh approval. The reviewer approves the current cap for one change. The native policy surface lacks a package operation selector that cryptographically binds approval to the proposed replacement amount.

## Forecast

Session, day, week, and month mean 5 hours, 24 hours, 7 days, and 30 days. An observed reset takes precedence over a configured anchor. The selected interval includes its start and excludes its reset. Successive windows repeat at the same duration. A meter with period `none` uses cap checks only.

At evaluation time `t`, choose the latest sample at or before `t` from the selected interval. Capacity comes from the newest sample carrying it or from the percent-meter default of 100. At an identical sample timestamp, the greatest usage wins. Clip elapsed share to [0, 1].

- Budget line = capacity × (elapsed share + margin).
- Burst draw = positive change between the latest sample and the most recent earlier sample.
- Burst rate = burst draw ÷ sample separation.
- Projected use = observed use + launch estimate + burst rate × remaining time.
- Headroom for N sessions = capacity − projected use − N × burst draw.

A budget-line or capacity breach is `over`. A projection of at least 88% of capacity or use within 5% of the budget line is `tight`. Otherwise the result is `ok`. The 88%, 95%, and 98% bands are informational. A missing window, capacity, or applicable sample yields an `unsampled` receipt and refuses launch on a reset-based meter.

## Bounded reads and context

Reports certify an unfiltered native corpus before applying filters and aggregating. Per-meter rollups use SDK hierarchy semantics. Output has a row limit and omission receipt and uses pm's read-output controls. The package limits exact cross-item computations to 10,000 items and point ledger reads to 10,000 entries. Embedded callers can tighten both ceilings with `BudgetHost.readLimit`. The host's corpus API materializes the complete result before the package enforces its workspace limit.

CLI context reads add an inert line of at most 120 UTF-8 bytes to selected focus rows. The line shows direct spend and the item’s own caps. Hierarchical totals are available from `pm budget status`. The SDK exposes synchronous command-result replacement. An asynchronous before-command hook prepares the selected lines, then the override attaches only lines that fit within the estimated output budget. This performs an additional bounded focus selection for context. Explicit field and historical projections keep their requested shape.

In an initialized project with pm CLI 2026.12.29 and the standard MCP profile, `tools/list` includes `budget-gate` in the shared `pm_run` action enum. Its `options` schema is `{"type":"object","description":"Underlying pm command options using camelCase keys."}`, with no input properties for `meter` or `estimate`. `ExtensionApi.registerCommand(definition: CommandDefinition)` accepts positional and flag metadata. The host offers no registration field for an action-specific MCP input schema. pm-budget exports strict schemas from the CLI grammar and validates that shape at command dispatch. The runtime registers persisted fields through the native schema SDK so directory and packed CLI consumers both get `value_schema` validation.
