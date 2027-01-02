import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExtensionCommandSdk } from '@unbrained/pm-cli/sdk';
import { addMeter, addSpend, clearBudget, createBudgetHost, executeBudgetCommand, forecastMeter, forecastStored, importReadings, lineFor, listMeters, recordSample, reportStored, setBudget, showMeter, statusOf } from '../dist/index.js';
import { runBudgetCommand } from '../dist/src/commands.js';
import { sdkPrivate } from '../dist/src/privacy.js';
import { graphFor, relatives } from '../dist/src/rollup.js';
import { budgetHarness, scratchTracker } from './support/tracker.ts';

const TIME = '2026-12-05T05:30:00Z';
const END = '2026-12-08T00:00:00Z';
const CI = { name: 'ci', unit: 'minutes', period: 'none' } as const;

test('caller-tightened bounds refuse partial corpus, ledger and graph reads', async t => {
  const { host } = await scratchTracker(t);
  await addMeter(host, CI);
  const parent = (await host.client.create({ type: 'Epic', title: 'Parent' })).item.id;
  const item = (await host.client.create({ type: 'Task', title: 'Child', parent })).item.id;
  await host.client.create({ type: 'Task', title: 'Another child', parent });
  const constrained = { ...host, readLimit: 1 };

  await addSpend(host, { item, meter: 'ci', amount: 1, op: 'first' });
  await assert.rejects(addSpend(constrained, { item, meter: 'ci', amount: 2, op: 'second' }), { code: 'corpus_incomplete' });
  await addSpend(host, { item, meter: 'ci', amount: 2, op: 'second' });
  await assert.rejects(lineFor(constrained, item), { code: 'corpus_incomplete' });
  await assert.rejects(reportStored(constrained, { by: 'item', limit: 1 }), { code: 'corpus_incomplete' });
  const graph = graphFor((await host.client.listAllComplete()).items);
  assert.throws(() => relatives(graph, parent, 'down', 1), { code: 'corpus_incomplete' });
});

test('native directory schema errors and incompatible meter identities fail closed', async t => {
  const { host } = await scratchTracker(t);
  await host.client.schemaAddType('BudgetMeter', { folder: 'different' });
  await assert.rejects(addMeter(host, CI), { code: 'invalid_record' });
  const second = await scratchTracker(t);
  await second.host.client.schemaAddField('budget_caps', { type: 'string' });
  await assert.rejects(addMeter(second.host, CI), { code: 'invalid_record' });
  assert.equal((await second.host.client.schemaList()).custom.some(type => type.name === 'BudgetMeter'), false, 'a refusal writes nothing');
  const third = await scratchTracker(t);
  await addMeter(third.host, CI);
  const key = createHash('sha256').update('another').digest('hex').slice(0, 24);
  await third.host.client.create({ type: 'Task', id: `budget-meter-${key}`, title: 'Other work' });
  await assert.rejects(showMeter(third.host, 'another'), { code: 'duplicate_meter' });
  const legacy = { title: 'legacy', type: 'BudgetMeter', meterUnit: 'tokens', meterPeriod: 'none', meterMargin: 0.04 };
  await third.host.client.create(legacy);
  assert.equal((await showMeter(third.host, 'legacy')).reset, '');
  await third.host.client.create(legacy);
  await assert.rejects(showMeter(third.host, 'legacy'), { code: 'duplicate_meter' });
  await third.host.client.create({ type: 'BudgetMeter', title: 'Incomplete' });
  await assert.rejects(listMeters(third.host), { code: 'invalid_record' });

  const empty = await mkdtemp(join(tmpdir(), 'pm-budget-empty-'));
  t.after(() => rm(empty, { force: true, recursive: true }));
  await assert.rejects(lineFor(createBudgetHost(empty, 'budget-test'), 'anything'));
  await assert.rejects(showMeter(createBudgetHost(empty, 'budget-test'), 'anything'));
});

test('strict command dispatch validates shape and omits bounded rows', async t => {
  const { host, pmRoot } = await scratchTracker(t);
  await addMeter(host, CI);
  await addMeter(host, { name: 'other', unit: 'tokens', period: 'none' });
  const item = (await host.client.create({ type: 'Task', title: 'Scope' })).item.id;
  const replay = await executeBudgetCommand(host, 'sample', { meter: 'ci', used: 3, at: TIME });
  assert.equal('replayed' in replay && replay.replayed, false);
  assert.deepEqual(await executeBudgetCommand(host, 'gate', { item, meter: 'ci', estimate: 1 }), { admit: true, checks: [] });
  const limited = await executeBudgetCommand(host, 'meter list', { limit: 1 });
  assert.deepEqual('completeness' in limited && limited.completeness, { source: 'complete', rows_omitted: 1, restore_with: '--limit N' });
  await assert.rejects(runBudgetCommand('meter list', { command: 'budget meter list', args: [], options: {}, global: {}, pm_root: pmRoot }), { code: 'invalid_input' });

  const harness = await budgetHarness(t);
  // pm refuses an argument too many before it calls the package, and the package does when it is called directly.
  await assert.rejects(harness.runCommand({ command: 'budget meter list', args: ['unexpected'], pmRoot }), { code: 'too_many_arguments' });
  const sdk = createExtensionCommandSdk(pmRoot, host.client);
  await assert.rejects(runBudgetCommand('meter list', { command: 'budget meter list', args: ['unexpected'], options: {}, global: {}, pm_root: pmRoot, sdk }), { code: 'invalid_input' });
});

test('imports refuse incompatible meter definitions and preserve optional capacity', async t => {
  const { host } = await scratchTracker(t);
  await addMeter(host, { name: 'codex-weekly', unit: 'minutes', period: 'none' });
  await assert.rejects(importReadings(host, { from: 'codexbar', text: 'Weekly: 97% left', at: TIME }), { code: 'duplicate_meter' });
  await assert.rejects(importReadings(host, { from: 'gh-actions-usage', text: 'x'.repeat(262145) }), { code: 'invalid_input' });
  const month = await importReadings(host, { from: 'gh-actions-usage', text: '{"total_minutes_used":7}' });
  assert.equal(month.samples[0].meter, 'gha-private-minutes');
  assert.equal((await forecastStored(host, { meter: 'gha-private-minutes' })).reason, 'invalid_window');
  await assert.rejects(forecastStored(host, { meter: 'gha-private-minutes', sessions: -1 }), { code: 'invalid_input' });
  await recordSample(host, { meter: 'gha-private-minutes', at: TIME, resetsAt: END, capacity: 100, used: 4 });
  await recordSample(host, { meter: 'gha-private-minutes', at: '2026-12-04T05:30:00Z', resetsAt: END, capacity: 100, used: 3 });
  assert.equal((await forecastStored(host, { meter: 'gha-private-minutes', now: TIME })).capacity, 100);
  assert.equal(forecastMeter({ samples: [{ at: TIME, used: 99 }], now: TIME, capacity: Number.MIN_VALUE, window: { start: '2026-12-04T00:00:00Z', end: END } }).reason, 'invalid_estimate');
  assert.equal(sdkPrivate(['', 'root', 'fixture', 'key'].join('/')), true);
});

test('corrupt native item coverage fails closed instead of reporting partial spend', async t => {
  const { host, pmRoot } = await scratchTracker(t);
  await addMeter(host, CI);
  const item = (await host.client.create({ type: 'Task', title: 'Fixture item' })).item.id;
  await writeFile(join(pmRoot, 'tasks', `${item}.toon`), 'invalid TOON }\n');
  await assert.rejects(statusOf(host, { limit: 1 }), { code: 'corpus_incomplete' });
});

test('cap-only rows retain a zero sum and approval applies on an already started item', async t => {
  const { host, pmRoot } = await scratchTracker(t);
  await addMeter(host, CI);
  const item = (await host.client.create({ type: 'Task', title: 'Started' })).item.id;
  await host.client.update(item, { status: 'in_progress' });
  await setBudget(host, { item, meter: 'ci', limit: 3, policy: 'hold' });
  assert.equal((await statusOf(host, { item, limit: 1 })).rows[0].spent, 0);
  const id = 'budget-hold-raise';
  await host.client.workflowPolicy('policy-put', id, {
    definition: { id, subject: { tags: ['budget-hold-raise-preview'] }, rule: { kind: 'approval', fields: ['budget_caps'], authors: ['reviewer'] } },
  });
  await createBudgetHost(pmRoot, 'reviewer').client.workflowPolicy('policy-approve', item, { policy: id });
  assert.equal((await clearBudget(host, { item, meter: 'ci' })).approved, true);
});

test('SDK override preparation handles sparse projections and explicit context budgets', async t => {
  const { host, pmRoot } = await scratchTracker(t);
  const harness = await budgetHarness(t);
  const before = harness.activation.hooks.beforeCommand[0].run;
  const plain = (await host.client.create({ type: 'Task', title: 'Untouched' })).item.id;
  const item = (await host.client.create({ type: 'Task', title: 'Bounded evidence' })).item.id;
  const one = 'a'.repeat(61);
  const two = 'b'.repeat(30);
  for (const name of [one, two]) {
    await addMeter(host, { ...CI, name });
    await addSpend(host, { item, meter: name, amount: 100 });
  }
  for (const id of ['absent', plain]) await before({ command: 'get', args: [id], pm_root: pmRoot });
  const g = { command: 'get', args: [item], pm_root: pmRoot };
  await before(g);
  assert.equal((await harness.runCommandOverride({ ...g, result: null })).result, null);
  await before(g);
  const omission = await harness.runCommandOverride({ ...g, global: { json: true, outputBudget: '32' }, result: { item: { id: item } } });
  assert.match(JSON.stringify(omission.result), /budget_omissions/u);
  await before(g);
  const unbounded = await harness.runCommandOverride({ ...g, global: { outputBudget: 'unbounded' }, result: { item: { id: item } } });
  assert.match(JSON.stringify(unbounded.result), /budget_line/u);
  const c = { command: 'context', args: [], pm_root: pmRoot };
  await before(c);
  const sparse = await harness.runCommandOverride({ ...c, result: { low_level: [null, { id: item }] } });
  assert.match(JSON.stringify(sparse.result), /budget_line/u);
  for (let index = 0; index < 33; index++) await before({ ...c, args: [String(index)], options: { fields: 'id' } });
});


test('native SDK configuration errors retain their own recovery through point and corpus reads', async t => {
  const { host, pmRoot } = await scratchTracker(t);
  const target = (await host.client.create({ type: 'Task', title: 'Configuration evidence' })).item.id;
  await writeFile(join(pmRoot, 'settings.json'), '{ broken tracker settings');
  await assert.rejects(lineFor(host, target), { code: 'unknown_field_projection' });
  await assert.rejects(reportStored(host, { by: 'item', limit: 1 }), { code: 'corpus_incomplete' });
  const missing = createBudgetHost(join(pmRoot, 'absent'), 'budget-test');
  await assert.rejects(reportStored(missing, { by: 'item', limit: 1 }), { code: 'tracker_root_missing' });
});
