import test from 'node:test';
import assert from 'node:assert/strict';
import { exitCodeFor, isMissingItem, refusalCode } from '../dist/src/errors.js';
import { readCaps } from '../dist/src/fields.js';
import { forecastBand, periodMs } from '../dist/src/forecast.js';
import { formatBudgetLine, formatPart, trimNumber } from '../dist/src/line.js';
import { sdkPrivate } from '../dist/src/privacy.js';
import { lineFromNotes } from '../dist/src/store.js';
import type { ItemMetadata } from '@unbrained/pm-cli/sdk/runtime';

test('bounded formatting retains only complete inert UTF-8 fragments', () => {
  assert.equal(trimNumber(Number.NaN), '0');
  assert.equal(trimNumber(2.345678), '2.346');
  assert.equal(formatBudgetLine([]), '');
  assert.equal(formatPart({ meter: 'x', spent: 4, limit: 6, policy: null }), 'x 4/6 none');
  const short = { meter: 'ci', spent: 1, limit: null, policy: null };
  const long = { ...short, meter: '例'.repeat(50) };
  assert.equal(formatBudgetLine([short, long]), 'budget ci 1...');
  assert.equal(formatBudgetLine([long]), 'budget ...');
});

test('missing item and adapter errors keep stable SDK exit categories', () => {
  assert.equal(exitCodeFor('corpus_incomplete'), 1);
  assert.equal(refusalCode(null), undefined);
  assert.equal(refusalCode({ code: 3 }), undefined);
  assert.equal(isMissingItem({ exitCode: 3 }), true);
  assert.equal(isMissingItem({ exitCode: 3, code: 'privacy_refused' }), false);
  assert.equal(isMissingItem('unrelated'), false);
  assert.equal(isMissingItem(null), false);
  assert.equal(isMissingItem({ exitCode: 2 }), false);
  assert.equal(isMissingItem({}), false);
  assert.equal(isMissingItem({ code: 'item_not_found' }), true);
});

test('window periods and forecast bands expose stable boundaries', () => {
  assert.equal(periodMs('session'), 5 * 3600000);
  assert.equal(periodMs('day'), 24 * 3600000);
  assert.equal(periodMs('week'), 7 * 24 * 3600000);
  assert.equal(periodMs('month'), 30 * 24 * 3600000);
  assert.equal(periodMs('none'), 0);
  assert.equal(forecastBand(0), 'below_88');
  assert.equal(forecastBand(0.88), 'band_88');
  assert.equal(forecastBand(0.95), 'band_95');
  assert.equal(forecastBand(1), 'band_98');
  assert.equal(forecastBand(1.01), 'over');
});

test('SDK scanner and cap projection safely handle untrusted record coordinates', () => {
  const credential = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  assert.equal(sdkPrivate(credential), true);
  const fields = [null, 1, {}, { meter: 'ci', limit: '1', policy: 'hold' },
    { meter: 'ci', limit: -3, policy: 'no' }, { meter: 'ci', limit: 3, policy: 'warn' }];
  assert.deepEqual(readCaps({ entries: fields }), [{ meter: 'ci', limit: 3, policy: 'warn' }]);
  assert.deepEqual(readCaps({ entries: 'unknown' }), []);
  assert.deepEqual(readCaps(null), []);
  assert.deepEqual(readCaps({}), []);
  assert.equal(lineFromNotes([], { entries: [{ meter: 'ci', limit: 6, policy: 'hold' }] }), 'budget ci 0/6 hold');
  const at = '2026-12-01T00:00:00Z';
  const base = { type: 'budget_spend', op: 'op', meter: 'ci', amount: 3, at, source: 'manual', unit: 'minutes' };
  const note = { event_type: 'budget_spend', author: 'budget-test', created_at: at, text: '', data: base } as NonNullable<ItemMetadata['notes']>[number];
  const unrelated = { ...note, event_type: 'other' };
  assert.equal(lineFromNotes([unrelated, note, note], undefined), 'budget ci 3');
  assert.throws(() => lineFromNotes([note, { ...note, data: { ...base, amount: 4 } }], undefined), { code: 'invalid_record' });
  assert.throws(() => lineFromNotes([{ ...note, data: { ...base, meter: 'unsafe meter name' } }], undefined), { code: 'invalid_record' });
  assert.throws(() => lineFromNotes([{ ...note, data: undefined }], undefined), { code: 'invalid_record' });
});
