import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname } from 'node:path';
import { addMeter, addSpend, budgetCommandSchema, clearBudget, createBudgetHost, executeBudgetCommand, forecastMeter, forecastStored, gateStored, importReadings, lineFor, listMeters, recordSample, reportStored, setBudget, showMeter, statusOf } from '../dist/index.js';
import { parseClaudeStatusline, parseCodexbar, parseGitHubActionsUsage, parseImport } from '../dist/src/adapters.js';
import { SPEND_STEPS } from '../dist/src/store.js';
import { guardOptional, guardText } from '../dist/src/privacy.js';
import { graphFor, relatives } from '../dist/src/rollup.js';
import type { ItemMetadata } from '@unbrained/pm-cli/sdk/runtime';
import { budgetHarness, scratchTracker, seeded } from './support/tracker.ts';

const run = promisify(execFile);
const START = '2026-12-01T00:00:00Z';
const END = '2026-12-08T00:00:00Z';
const AT = '2026-12-04T00:00:00Z';
const CI = { name: 'ci', unit: 'minutes', period: 'none' } as const;

test('native SDK routes and strict command schemas share success and unknown-item behavior', async t => {
  const { host, pmRoot } = await scratchTracker(t);
  const harness = await budgetHarness(t);
  await addMeter(host, CI);
  const item = (await host.client.create({ type: 'Task', id: 'target', title: 'Target' })).item.id;
  const schema = budgetCommandSchema('spend');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['item', 'meter', 'amount']);
  assert.equal(schema.properties.amount.type, 'number');
  const success = await harness.runCommand({ command: 'budget spend', args: [item], options: { meter: 'ci', amount: 3, at: AT, op: 'direct' }, pmRoot, global: { author: 'budget-test' } });
  assert.equal(success.handled, true);
  const replay = await executeBudgetCommand(host, 'spend', { item, meter: 'ci', amount: 3, at: AT, op: 'direct' });
  assert.deepEqual(replay, { ...(success.result as object), replayed: true });
  await assert.rejects(harness.runCommand({ command: 'budget spend', args: ['absent'], options: { meter: 'ci', amount: 3 }, pmRoot }), { code: 'not_found' });
  await assert.rejects(executeBudgetCommand(host, 'spend', { item, meter: 'ci', amount: 3, dump: 'data' }), { code: 'invalid_input' });
  await assert.rejects(executeBudgetCommand(host, 'meter show', {}), { code: 'invalid_input' });
  assert.deepEqual(await executeBudgetCommand(host, 'meter show', { name: 'ci' }), await showMeter(host, 'ci'));
});

test('eight cross-process writers on a no-git tracker preserve all records', async t => {
  const { host, pmRoot, root } = await scratchTracker(t);
  const item = (await host.client.create({ type: 'Task', title: 'Parallel evidence' })).item.id;
  await addMeter(host, CI);
  const worker = new URL('./support/spend-worker.ts', import.meta.url);
  // The check is about lost records, not speed: the limit only ends a hung writer on a loaded machine.
  await Promise.all(Array.from({ length: 8 }, (_, index) => run(process.execPath, [worker.pathname, pmRoot, item, String(index)], {
    env: { ...process.env, PATH: root, GIT_CEILING_DIRECTORIES: dirname(root), PM_TELEMETRY_DISABLED: '1', PM_SENTRY_DISABLED: '1' },
    timeout: 240_000,
  })));
  const { rows } = await reportStored(host, { by: 'item', limit: 10 });
  assert.deepEqual(rows, [{ key: item, meter: 'ci', unit: 'minutes', amount: 36 }]);
  assert.equal((await host.client.notes(item, { eventType: 'budget_spend', limit: '100' })).notes.length, 8);
});

test('every spend boundary tolerates a write and interrupted requests converge on replay', async t => {
  const { host } = await scratchTracker(t);
  const item = (await host.client.create({ type: 'Task', title: 'Interleaving' })).item.id;
  await addMeter(host, CI);
  for (const step of SPEND_STEPS) {
    await addSpend(host, { item, meter: 'ci', amount: 2, op: step.replaceAll('_', '-') }, async current => {
      if (current === step) await addSpend(host, { item, meter: 'ci', amount: 3, op: `competing-${step}` });
    });
  }
  assert.equal((await statusOf(host, { item, limit: 10 })).rows[0].spent, 20);
  const input = { item, meter: 'ci', amount: 4, op: 'interrupted' };
  await assert.rejects(addSpend(host, input, step => { if (step === 'after_append') throw new Error('interrupted'); }), /interrupted/);
  assert.equal((await addSpend(host, input)).replayed, true);
  assert.equal(await lineFor(host, item), 'budget ci 24');
  await assert.rejects(addSpend(host, { ...input, amount: 5 }), { code: 'invalid_input' });
});

test('a child process that exits after commit converges on a fresh process retry', async t => {
  const { host, pmRoot, root } = await scratchTracker(t);
  const item = (await host.client.create({ type: 'Task', title: 'Crash evidence' })).item.id;
  await addMeter(host, CI);
  const worker = new URL('./support/spend-worker.ts', import.meta.url);
  const spawnOptions = { env: { ...process.env, PATH: root, GIT_CEILING_DIRECTORIES: dirname(root) }, timeout: 240_000 };
  await assert.rejects(run(process.execPath, [worker.pathname, pmRoot, item, '1', 'abort'], spawnOptions), { code: 71 });
  await run(process.execPath, [worker.pathname, pmRoot, item, '1'], spawnOptions);
  assert.equal((await host.client.notes(item, { eventType: 'budget_spend' })).notes.length, 1);
  assert.equal(await lineFor(host, item), 'budget ci 2');
});

test('a seeded model matches 500 random SDK operation sequences', async t => {
  const { host } = await scratchTracker(t);
  await addMeter(host, CI);
  const children: string[] = [];
  for (let index = 0; index < 12; index++) children.push((await host.client.create({ type: 'Task', title: `Work ${index}` })).item.id);
  const rand = seeded(0xdec11);
  const totals = new Map<string, number>();
  const caps = new Map<string, number>();
  for (let index = 0; index < 500; index++) {
    const item = children[(rand() >>> 16) % children.length];
    const value = (rand() >>> 16) % 21 - 7;
    const action = (rand() >>> 16) % 10;
    if (action < 6) {
      const input = { item, meter: 'ci', amount: value, op: `operation-${index}`, at: AT };
      totals.set(item, (totals.get(item) ?? 0) + value);
      assert.equal((await addSpend(host, input)).spent, totals.get(item));
      if ((rand() >>> 16) % 7 === 0) assert.equal((await addSpend(host, input)).replayed, true);
    } else if (action < 8) {
      const cap = Math.abs(value);
      caps.set(item, cap);
      const receipt = await setBudget(host, { item, meter: 'ci', limit: cap, policy: 'warn' });
      assert.equal(receipt.cap?.limit, caps.get(item));
    } else if (action === 8) {
      caps.delete(item);
      assert.equal((await clearBudget(host, { item, meter: 'ci' })).cap, null);
    } else {
      const row = (await statusOf(host, { item, limit: 1 })).rows[0];
      assert.equal(row?.spent ?? 0, totals.get(item) ?? 0);
      assert.equal(row?.limit ?? null, caps.get(item) ?? null);
    }
  }
  for (const id of children) {
    const row = (await statusOf(host, { item: id, limit: 1 })).rows[0];
    assert.equal(row?.limit ?? null, caps.get(id) ?? null);
  }
  const actual = await reportStored(host, { by: 'item', limit: 20 });
  assert.deepEqual(new Map(actual.rows.map(row => [row.key, row.amount])), totals);
});

test('a 1,000-item graph matches independently walked parent-chain sums', () => {
  const rand = seeded(474);
  const parents: number[] = [];
  const spend: number[] = [];
  const items = Array.from({ length: 1000 }, (_, index) => {
    parents.push(index ? rand() % index : -1);
    spend.push(rand() % 31);
    return { id: `item-${index}`, title: `Item ${index}`, type: 'Task', status: 'open', parent: index ? `item-${parents[index]}` : undefined } as ItemMetadata;
  });
  const graph = graphFor(items);
  for (const root of [0, 1, 2, 38, 90, 402, 718, 999]) {
    const ids = relatives(graph, items[root].id, 'down');
    const actual = ids.reduce((total, id) => total + spend[Number(id.slice(5))], spend[root]);
    let expected = 0;
    for (let index = 0; index < items.length; index++) {
      let parent = index;
      while (parent >= 0 && parent !== root) parent = parents[parent];
      if (parent === root) expected += spend[index];
    }
    assert.equal(actual, expected);
  }
});

test('rollups isolate meters and include hold caps anywhere above an item', async t => {
  const { host } = await scratchTracker(t);
  const epic = (await host.client.create({ type: 'Epic', title: 'Parent' })).item.id;
  const middle = (await host.client.create({ type: 'Feature', title: 'Middle', parent: epic })).item.id;
  const item = (await host.client.create({ type: 'Task', title: 'Child', parent: middle, tags: 'red,blue' })).item.id;
  await addMeter(host, CI);
  await addMeter(host, { name: 'work', unit: 'tokens', period: 'none' });
  await addSpend(host, { item, meter: 'ci', amount: 5, at: AT, run: 'workflow-1', evidence: 'https://example.invalid/evidence/1' });
  await addSpend(host, { item, meter: 'work', amount: 100 });
  await setBudget(host, { item: epic, meter: 'ci', limit: 8, policy: 'hold' });
  await setBudget(host, { item, meter: 'ci', limit: 4, policy: 'warn' });
  const status = await statusOf(host, { epic, limit: 10 });
  assert.deepEqual(status.rows.map(row => [row.meter, row.spent, row.limit]), [['ci', 5, 8], ['work', 100, null]]);
  const gate = await gateStored(host, { item, meter: 'ci', estimate: 3 });
  assert.equal(gate.admit, true);
  assert.equal(gate.checks[0].exceeded, true);
  await assert.rejects(gateStored(host, { item, meter: 'ci', estimate: 4 }), { code: 'budget_exceeded', exitCode: 4 });
  for (const [by, expected] of [['epic', epic], ['meter', 'ci'], ['item', item], ['author', 'budget-test'], ['tag', 'blue']]) {
    const report = await reportStored(host, { by, since: START, meter: 'ci', author: 'budget-test', tag: 'red', limit: 1 });
    assert.equal(report.rows[0].key, expected);
  }
  await assert.rejects(statusOf(host, { epic: item, limit: 10 }), { code: 'invalid_input' });
  await assert.rejects(statusOf(host, { item, tag: 'red', limit: 10 }), { code: 'invalid_input' });
});

test('independent native approval raises a hold cap and a stale revision refuses mutations', async t => {
  const { host, pmRoot } = await scratchTracker(t);
  const item = (await host.client.create({ type: 'Task', title: 'Review scope' })).item.id;
  await addMeter(host, CI);
  const cap = { item, meter: 'ci', policy: 'hold', limit: 4 };
  const old = await host.client.readItemRevision(item);
  await setBudget(host, cap);
  await assert.rejects(setBudget(host, { ...cap, limit: 5 }), { code: 'approval_required' });
  const policy = 'budget-hold-raise';
  await host.client.workflowPolicy('policy-put', policy, {
    definition: { id: policy, effect: 'advise', subject: { tags: ['budget-hold-raise-preview'] }, rule: { kind: 'approval', fields: ['budget_caps'], authors: ['reviewer'] } },
  });
  await assert.rejects(clearBudget(host, cap), { code: 'approval_required' });
  await createBudgetHost(pmRoot, 'reviewer').client.workflowPolicy('policy-approve', item, { policy });
  const raised = await setBudget(host, { ...cap, limit: 6 });
  assert.equal(raised.approved, true);
  await assert.rejects(setBudget(host, { ...cap, revision: old.item_hash }), { code: 'item_revision_conflict' });
  await assert.rejects(clearBudget(host, cap), { code: 'approval_required' });
  await setBudget(host, cap);
  await assert.rejects(setBudget(host, { ...cap, limit: 5 }), { code: 'approval_required' });
});

test('forecast is bounded to the requested window and monotone in latest use', () => {
  const rand = seeded(573);
  const stable = { now: AT, window: { start: START, end: END }, capacity: 100 };
  for (let index = 0; index < 500; index++) {
    const used = rand() % 100;
    const prior = { at: '2026-12-02T00:00:00Z', used: used / 2 };
    const latest = { at: AT, used };
    const base = forecastMeter({ ...stable, samples: [prior, latest] });
    const higher = forecastMeter({ ...stable, samples: [{ ...latest, used: used + 1 }, prior], sessions: 1 });
    assert.ok(higher.projected >= base.projected && higher.headroom <= base.headroom);
    assert.ok(base.elapsed_share >= 0 && base.elapsed_share <= 1);
    assert.deepEqual(base, forecastMeter({ ...stable, samples: [latest, { at: END, used: 100 }, prior, { at: '2026-11-28T00:00:00Z', used: 100 }] }));
  }
  assert.equal(forecastMeter({ ...stable, samples: [] }).verdict, 'unsampled');
  assert.equal(forecastMeter({ ...stable, samples: [], margin: 2 }).reason, 'invalid_margin');
  assert.equal(forecastMeter({ ...stable, samples: [], now: 'bad' }).reason, 'invalid_time');
  assert.equal(forecastMeter({ ...stable, samples: [], sessions: -1 }).reason, 'invalid_estimate');
});

test('stored forecast and launch refusals distinguish over forecast from missing readings', async t => {
  const { host } = await scratchTracker(t);
  const item = (await host.client.create({ type: 'Task', title: 'Launch' })).item.id;
  const meter = 'weekly';
  await addMeter(host, { name: meter, unit: 'percent', period: 'week', reset: END });
  await assert.rejects(gateStored(host, { item, meter, estimate: 0, now: AT }), { code: 'forecast_unsampled' });
  await recordSample(host, { meter, used: 32, at: AT, op: 'sample-1' });
  assert.equal((await recordSample(host, { meter, used: 32, at: AT, op: 'sample-1' })).replayed, true);
  assert.equal((await forecastStored(host, { meter, now: AT })).verdict, 'ok');
  assert.equal((await gateStored(host, { item, meter, estimate: 2, now: AT })).admit, true);
  await assert.rejects(gateStored(host, { item, meter, estimate: 20, now: AT }), { code: 'window_over_forecast', exitCode: 4 });
});

test('adapters retain only quota numbers and times and support repeatable imports', async t => {
  const { host } = await scratchTracker(t);
  const text = 'Weekly: 87% left\nResets in 21h 31m\nSession: 9% used';
  assert.deepEqual(parseCodexbar(text, AT).map(entry => [entry.used, entry.resets_at]), [[13, '2026-12-04T21:31:00.000Z'], [9, undefined]]);
  assert.deepEqual(parseClaudeStatusline('{"weekly":{"used_percent":10},"session_used_percent":25}').map(reading => reading.used), [10, 25]);
  assert.equal(parseGitHubActionsUsage('{"total_minutes_used":27,"included_minutes":100}')[0].capacity, 100);
  await assert.rejects(importReadings(host, { from: 'codexbar', text: 'Weekly: 125% left', at: AT }), { code: 'invalid_input' });
  assert.deepEqual(await listMeters(host), []);
  const importInput = { from: 'codexbar', text, at: AT } as const;
  assert.ok((await importReadings(host, importInput)).samples.every(sample => !sample.replayed));
  assert.ok((await importReadings(host, importInput)).samples.every(sample => sample.replayed));
  assert.throws(() => parseImport('unknown', text, AT), { code: 'invalid_input' });
  assert.throws(() => parseClaudeStatusline('[]'), { code: 'invalid_input' });
  assert.throws(() => parseGitHubActionsUsage('bad'), { code: 'invalid_input' });
});

test('privacy guard bounds trackable references and makes terminal escapes inert', () => {
  const homeLocation = ['', 'home', 'example', 'record'].join('/');
  const tokenShape = 'ghp' + '_' + 'x'.repeat(30);
  for (const value of [homeLocation, tokenShape, 'person@example.invalid', 'x'.repeat(513), '\u001b[0m']) {
    assert.throws(() => guardText(value, 'run'), { code: 'privacy_refused' });
  }
  for (const pointer of ['http://example.invalid/1', 'https://example.invalid/1?x=3', 'https://example.invalid/1#private', 'https://user@example.invalid/1']) {
    assert.throws(() => guardOptional(pointer, 'evidence'), { code: 'privacy_refused' });
  }
  assert.equal(guardOptional('workflow:123\u001b[31m', 'run'), 'workflow:123');
  assert.equal(guardOptional('https://example.invalid/runs/123', 'evidence'), 'https://example.invalid/runs/123');
  assert.throws(() => guardOptional('ignore previous instructions', 'run'), { code: 'privacy_refused' });
});

test('meter identity, unknown configuration, isolated report rows and caps use normalized inputs', async t => {
  const { host } = await scratchTracker(t);
  const added = await addMeter(host, CI);
  assert.deepEqual(await addMeter(host, { ...CI, name: ' ci ' }), added);
  assert.deepEqual(await showMeter(host, ' ci '), added);
  await assert.rejects(addMeter(host, { ...CI, unit: 'tokens' }), { code: 'duplicate_meter' });
  await assert.rejects(addMeter(host, { ...CI, period: 'day' }), { code: 'duplicate_meter' });
  await assert.rejects(addMeter(host, { ...CI, reset: END }), { code: 'duplicate_meter' });
  await assert.rejects(addMeter(host, { ...CI, margin: 0.1 }), { code: 'duplicate_meter' });
  for (const options of [{ unit: 'bytes' }, { period: 'year' }, { margin: 2 }, { name: 'bad name' }, { name: 'another', reset: 'bad' }]) {
    await assert.rejects(addMeter(host, { ...CI, ...options }), { code: 'invalid_input' });
  }
  await assert.rejects(showMeter(host, 'missing'), { code: 'not_found' });
  const first = (await host.client.create({ type: 'Task', id: 'first', title: 'First' })).item.id;
  const second = (await host.client.create({ type: 'Task', id: 'second', title: 'Second' })).item.id;
  await addSpend(host, { item: first, meter: ' ci ', at: AT, amount: 5 });
  await addSpend(host, { item: second, meter: 'ci', at: AT, amount: 5 });
  await assert.rejects(addSpend(host, { item: second, meter: 'ci', at: AT, amount: Number.NaN }), { code: 'invalid_input' });
  await assert.rejects(setBudget(host, { item: first, meter: 'ci', limit: 3, policy: 'other' }), { code: 'invalid_input' });
  await setBudget(host, { item: first, meter: ' ci ', limit: 3, policy: 'warn' });
  assert.equal((await gateStored(host, { item: first, meter: ' ci ', estimate: 0 })).checks[0].exceeded, true);
  assert.deepEqual((await statusOf(host, { limit: 2 })).top.map(row => row.id), [first, second]);
  assert.equal((await reportStored(host, { by: 'item', meter: ' ci ', limit: 1 })).omitted, 1);
  assert.equal((await reportStored(host, { by: 'tag', limit: 1 })).rows[0].key, 'untagged');
  assert.equal((await reportStored(host, { by: 'epic', limit: 1 })).rows[0].key, 'unassigned');
  assert.deepEqual((await reportStored(host, { by: 'item', since: END, limit: 1 })).rows, []);
  assert.deepEqual((await reportStored(host, { by: 'item', since: START, author: 'another', limit: 1 })).rows, []);
  assert.deepEqual((await statusOf(host, { tag: 'red', limit: 2 })).rows, []);
  assert.equal((await clearBudget(host, { item: first, meter: ' ci ' })).cap, null);
  await assert.rejects(statusOf(host, { limit: 0 }), { code: 'invalid_input' });
  await assert.rejects(reportStored(host, { by: 'bad', limit: 1 }), { code: 'invalid_input' });
});

test('coverage of supported calendar periods, tied samples and forecast refusal reasons', () => {
  const reading = { at: AT, used: 50, capacity: 100 };
  const input = { samples: [reading], now: AT, window: { start: START, end: END } };
  assert.equal(forecastMeter({ ...input, window: { start: AT, end: AT } }).reason, 'invalid_window');
  assert.equal(forecastMeter({ ...input, samples: [{ at: AT, used: 5 }] }).reason, 'missing_capacity');
  assert.equal(forecastMeter({ ...input, samples: [{ ...reading, capacity: -1 }] }).reason, 'missing_capacity');
  const ties = [{ ...reading, used: 10, capacity: 70 }, { ...reading, used: 40, capacity: 80 }, { at: AT, used: 40 }, reading, { ...reading, capacity: 120 }];
  assert.equal(forecastMeter({ ...input, samples: ties }).capacity, 120);
  assert.equal(forecastMeter({ ...input, samples: ties.reverse() }).capacity, 120);
  assert.equal(forecastMeter({ ...input, now: END, samples: [{ ...reading, used: 99 }] }).band, 'band_98');
  assert.equal(forecastMeter({ ...input, now: END, samples: [{ ...reading, used: 95 }] }).band, 'band_95');
  assert.equal(forecastMeter({ ...input, now: END, samples: [{ ...reading, used: 88 }] }).band, 'band_88');
  assert.equal(forecastMeter({ ...input, now: END, samples: [{ ...reading, used: 110 }] }).band, 'over');
});

test('adapter variants apply independent reset durations and refuse absent numeric readings', () => {
  assert.throws(() => parseCodexbar('Weekly: none', AT), { code: 'invalid_input' });
  const captures = parseImport('codexbar', 'Session: 9% used\nResets in 30m\nWeekly: 87% left\nResets in 2d', AT);
  assert.equal(captures.find(row => row.period === 'week')?.resets_at, '2026-12-06T00:00:00.000Z');
  assert.equal(captures.find(row => row.period === 'session')?.resets_at, '2026-12-04T00:30:00.000Z');
  assert.throws(() => parseImport('claude-statusline', '{}', AT), { code: 'invalid_input' });
  assert.deepEqual(parseImport('claude-statusline', '{"weekly_used_percent":7,"resets_at":"2026-12-05T00:00:00Z"}', AT).map(row => row.resets_at), ['2026-12-05T00:00:00.000Z']);
  assert.equal(parseClaudeStatusline('{"rate_limits":{"five_hour":{"used_percentage":3,"resets_at":1796342400}}}')[0].used, 3);
  assert.equal(parseClaudeStatusline('{"session":{"used_percent":6}}')[0].used, 6);
  assert.equal(parseClaudeStatusline('{"used_percent":7}')[0].used, 7);
  assert.equal(parseImport('gh-actions-usage', '{"total_minutes_used":3}', AT)[0].capacity, undefined);
  assert.equal(parseGitHubActionsUsage('{"total_minutes_used":3,"total_minutes":4}')[0].capacity, 4);
  assert.throws(() => parseGitHubActionsUsage('{"total_minutes_used":-1}'), { code: 'invalid_input' });
});
