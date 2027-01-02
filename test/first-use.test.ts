import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { getItemPath, serializeItemDocument } from '@unbrained/pm-cli/sdk';
import { addMeter, addSpend, gateStored, recordSample, reportStored, setBudget, statusOf } from '../dist/index.js';
import { scratchTracker } from './support/tracker.ts';

test('guards existing schema writes and catalog reads when a meter is created and replayed', async t => {
  const { host, pmRoot } = await scratchTracker(t);
  const { item } = await host.client.create({ type: 'Task', title: 'Unrelated work' });
  for (let index = 0; index < 300; index++) {
    const metadata = { ...item, id: `lab-unrelated-${index}` };
    await writeFile(getItemPath(pmRoot, metadata.type, metadata.id), serializeItemDocument({ metadata, body: '' }));
  }
  const fields = t.mock.method(host.client, 'schemaAddFields');
  const corpus = t.mock.method(host.client, 'listAllComplete');
  const definition = { name: 'team-weekly', unit: 'percent', period: 'week', reset: '2026-03-02T09:00:00Z' };
  const first = await addMeter(host, definition);
  // One call for all fields: each call of its own would read a large tracker again.
  assert.deepEqual(fields.mock.calls.map(call => call.arguments[0].map(field => field.key)), [
    ['budget_caps', 'meter_unit', 'meter_period', 'meter_reset', 'meter_margin'],
  ]);
  assert.equal(corpus.mock.callCount(), 1);
  assert.deepEqual(await addMeter(host, definition), first);
  assert.equal(fields.mock.callCount(), 1);
  assert.equal(corpus.mock.callCount(), 1);
  await assert.rejects(addMeter(host, { ...definition, unit: 'minutes' }), { code: 'duplicate_meter' });
});

test('decimal spend fits an equal hold cap and a fractional overrun still refuses', async t => {
  const { host } = await scratchTracker(t);
  const { item: { id: item } } = await host.client.create({ type: 'Task', title: 'Decimal cap' });
  const meter = 'compute';
  await addMeter(host, { name: meter, unit: 'usd', period: 'none' });
  await setBudget(host, { item, meter, limit: 0.3, policy: 'hold' });
  await addSpend(host, { item, meter, amount: 0.1, op: 'first' });
  const spend = await addSpend(host, { item, meter, amount: 0.2, op: 'second' });
  assert.equal((await gateStored(host, { item, meter, estimate: 0 })).admit, true);
  assert.equal(spend.spent, 0.3);
  assert.equal((await statusOf(host, { item, limit: 1 })).rows[0].spent, 0.3);
  assert.equal((await reportStored(host, { by: 'item', limit: 1 })).rows[0].amount, 0.3);
  await assert.rejects(gateStored(host, { item, meter, estimate: Number.MIN_VALUE }), { code: 'budget_exceeded' });
  await addSpend(host, { item, meter, amount: -0.2, op: 'credit' });
  assert.equal((await gateStored(host, { item, meter, estimate: 0.2 })).admit, true);
});

test('a tiny positive estimate cannot disappear at a large hold cap', async t => {
  const { host } = await scratchTracker(t);
  const { item: { id: item } } = await host.client.create({ type: 'Task', title: 'Large cap' });
  const meter = 'compute';
  const limit = Number.MAX_SAFE_INTEGER;
  await addMeter(host, { name: meter, unit: 'tokens', period: 'none' });
  await setBudget(host, { item, meter, limit, policy: 'hold' });
  await addSpend(host, { item, meter, amount: limit });
  await assert.rejects(gateStored(host, { item, meter, estimate: 0.25 }), { code: 'budget_exceeded' });
});

test('a closed item refuses launch and still accepts final spend', async t => {
  const { host } = await scratchTracker(t);
  const { item: { id: item } } = await host.client.create({ type: 'Task', title: 'Finished work' });
  const meter = 'compute';
  await addMeter(host, { name: meter, unit: 'minutes', period: 'none' });
  await host.client.close(item, 'Finished checking the sample');
  await assert.rejects(gateStored(host, { item, meter, estimate: 1 }), { code: 'item_terminal', exitCode: 2 });
  assert.equal((await addSpend(host, { item, meter, amount: 1 })).spent, 1);
});

test('a reading without capacity tells the user what to supply', async t => {
  const { host } = await scratchTracker(t);
  const { item: { id: item } } = await host.client.create({ type: 'Task', title: 'Windowed work' });
  const meter = 'compute';
  const now = '2026-03-02T12:00:00+05:30';
  await addMeter(host, { name: meter, unit: 'tokens', period: 'day', reset: '2026-03-02T09:00:00+05:30' });
  await recordSample(host, { meter, used: 1, at: now });
  await assert.rejects(gateStored(host, { item, meter, estimate: 1, now }), {
    code: 'forecast_unsampled',
    message: /capacity/u,
  });
  await recordSample(host, { meter, used: 1, capacity: 100, at: now });
  assert.equal((await gateStored(host, { item, meter, estimate: 1, now })).admit, true);
});

test('out-of-range amounts tell the user the supported maximum', async t => {
  const { host } = await scratchTracker(t);
  const { item: { id: item } } = await host.client.create({ type: 'Task', title: 'Large input' });
  const meter = 'compute';
  await addMeter(host, { name: meter, unit: 'tokens', period: 'none' });
  await assert.rejects(addSpend(host, { item, meter, amount: Number.MAX_SAFE_INTEGER + 1 }), {
    code: 'invalid_input',
    message: /9007199254740991/u,
  });
  assert.deepEqual((await reportStored(host, { by: 'item', limit: 1 })).rows, []);
});
