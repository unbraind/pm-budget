/**
 * Packed-consumer acceptance on the synthetic corpus.
 *
 * Installs the freshly packed extension into a scratch tracker and uses only
 * the public CLI: meter, samples, forecast, gate, spend, status and context.
 * Measured output sizes are printed for the reader and never persisted.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installPackedTracker } from './support/cli.ts';
import { SYNTHETIC_ANCHOR, SYNTHETIC_CAPACITY, SYNTHETIC_MARGIN, SYNTHETIC_WINDOWS, syntheticItemId, syntheticLaunches, syntheticQuota } from './support/synthetic-corpus.ts';
import { scratchTracker } from './support/tracker.ts';

test('a packed install forecasts, gates and rolls up the synthetic corpus through the CLI', async t => {
  const { root, pmRoot, host } = await scratchTracker(t);
  const meter = 'synthetic-weekly';
  const windows = syntheticQuota();
  await host.client.create({ type: 'Epic', id: 'synthetic-epic', title: 'Synthetic epic' });
  const ids = new Map<number, string>();
  for (const ordinal of [...new Set(syntheticLaunches().map(launch => launch.item))]) {
    ids.set(ordinal, (await host.client.create({ type: 'Task', title: syntheticItemId(ordinal), parent: 'synthetic-epic' })).item.id);
  }
  const pm = installPackedTracker(root, pmRoot);
  assert.equal(JSON.parse(pm(['budget', 'meter', 'add', meter, '--unit', 'percent', '--period', 'week', '--reset', SYNTHETIC_ANCHOR, '--margin', String(SYNTHETIC_MARGIN), '--json'])).name, meter);
  for (const window of windows) {
    for (const reading of window.readings) {
      assert.equal(JSON.parse(pm(['budget', 'sample', meter, '--used', String(reading.used), '--capacity', String(SYNTHETIC_CAPACITY), '--at', reading.at, '--op', `reading-${reading.at}`, '--json'])).meter, meter);
    }
  }
  const observed = new Set<string>();
  for (const window of windows) {
    for (const reading of window.readings) observed.add(JSON.parse(pm(['budget', 'forecast', meter, '--now', reading.at, '--json'])).verdict);
  }
  assert.deepEqual(observed, new Set(['ok', 'tight', 'over']));
  const last = windows.at(-1)!;
  const early = windows[0].readings[3].at;
  const late = last.readings.at(-2)!.at;
  const firstItem = ids.get(0)!;
  assert.equal(JSON.parse(pm(['budget', 'gate', firstItem, '--meter', meter, '--estimate', '1', '--now', early, '--json'])).admit, true);
  assert.equal(JSON.parse(pm(['budget', 'gate', firstItem, '--meter', meter, '--estimate', '1', '--now', late, '--json'], 4)).code, 'window_over_forecast');
  assert.match(pm(['budget', 'forecast', meter, '--now', late]), /verdict: "over"/u);
  assert.equal(JSON.parse(pm(['budget', 'meter', 'add', 'synthetic-minutes', '--unit', 'minutes', '--period', 'none', '--json'])).unit, 'minutes');
  const tally = new Map<string, number>();
  for (const [index, launch] of syntheticLaunches().entries()) {
    const item = ids.get(launch.item)!;
    const running = (tally.get(item) ?? 0) + launch.amount;
    assert.equal(JSON.parse(pm(['budget', 'spend', item, '--meter', 'synthetic-minutes', '--amount', String(launch.amount), '--at', launch.at, '--op', `synthetic-launch-${index}`, '--json'])).spent, running);
    tally.set(item, running);
  }
  const total = [...tally.values()].reduce((sum, value) => sum + value, 0);
  assert.match(pm(['budget', 'status', '--epic', 'synthetic-epic']), new RegExp(`synthetic-minutes,${total},0`, 'u'));
  const report = JSON.parse(pm(['budget', 'report', '--by', 'item', '--meter', 'synthetic-minutes', '--limit', '5', '--json'])) as { rows: { key: string; amount: number }[] };
  assert.deepEqual(report.rows.map(row => row.amount), [...tally.values()].sort((a, b) => b - a).slice(0, 5));
  const raw = pm(['context', '--limit', '10', '--json']);
  interface ContextRow { budget_line?: string }
  const context: Record<string, unknown> = JSON.parse(raw);
  const rows = (key: string): ContextRow[] => context[key] as ContextRow[];
  const lines = ['high_level', 'low_level'].flatMap(key => rows(key)).flatMap(row => typeof row.budget_line === 'string' ? [row.budget_line] : []);
  assert.equal(lines.length, 10);
  assert.ok(lines.every(line => Buffer.byteLength(line) <= 120));
  assert.ok(lines.every(line => line.startsWith('budget synthetic-minutes ')));
  const stripped = { ...context };
  for (const key of ['high_level', 'low_level']) stripped[key] = rows(key).map(row => { const copy = { ...row }; delete copy.budget_line; return copy; });
  const added = Buffer.byteLength(raw) - Buffer.byteLength(JSON.stringify(stripped, null, 2) + '\n');
  assert.ok(added > 0);
  console.log(JSON.stringify({ windows: SYNTHETIC_WINDOWS, checkpoints: windows.reduce((sum, window) => sum + window.readings.length, 0), verdicts: [...observed].sort(), context_rows: lines.length, largest_line_bytes: Math.max(...lines.map(line => Buffer.byteLength(line))), added_bytes: added }));
});
