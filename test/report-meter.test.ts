import test from 'node:test';
import assert from 'node:assert/strict';
import { addMeter, addSpend, reportStored, showMeter } from '../dist/index.js';
import { scratchTracker } from './support/tracker.ts';

test('reported meter filters distinguish unknown, empty and historical meters', async t => {
  const { host } = await scratchTracker(t);
  const { item } = await host.client.create({ type: 'Task', title: 'Historical spend' });
  const input = { by: 'item', limit: 10 };
  await addMeter(host, { name: 'minutes', unit: 'minutes', period: 'none' });
  assert.deepEqual((await reportStored(host, { ...input, meter: 'minutes' })).rows, []);
  await assert.rejects(reportStored(host, { ...input, meter: 'mintues' }), { code: 'not_found' });
  await addSpend(host, { item: item.id, meter: 'minutes', amount: 1 });
  const meter = await showMeter(host, 'minutes');
  await host.client.delete(meter.id);
  assert.equal((await reportStored(host, { ...input, meter: 'minutes' })).rows[0].amount, 1);
  assert.deepEqual((await reportStored(host, { ...input, meter: 'minutes', tag: 'unmatched' })).rows, []);
});
