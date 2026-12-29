/**
 * Synthetic evidence for the forecast, gate, rollup and context line.
 *
 * The expected values come from a brute-force oracle written in this file
 * from the documented forecast rules. It scans every reading, tallies every
 * spend entry and probes estimates one by one; it shares no code with the
 * package under test.
 */
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { BudgetHost } from '../dist/index.js';
import assert from 'node:assert/strict';
import { addMeter, addSpend, createBudgetHost, forecastMeter, forecastStored, gateStored, lineFor, recordSample, reportStored, setBudget, statusOf } from '../dist/index.js';
import { HOUR_MS, SYNTHETIC_ANCHOR, SYNTHETIC_CAPACITY, SYNTHETIC_ITEMS, SYNTHETIC_MARGIN, syntheticItemId, syntheticLaunches, syntheticQuota } from './support/synthetic-corpus.ts';
import type { SyntheticLaunch, SyntheticReading, SyntheticWindow } from './support/synthetic-corpus.ts';
import type { ForecastVerdict } from '../dist/src/forecast.js';
import { scratchTracker } from './support/tracker.ts';

interface Verdict {
  sampled: boolean;
  verdict: ForecastVerdict;
  budget_line_ok: boolean;
  latest_at: string | null;
  used: number;
  projected: number;
  sessions_fit: number | null;
}

/**
 * Brute-force forecast from the documented rules.
 *
 * Walks every reading to find the latest usable one and its predecessor,
 * then applies the budget line, burst and session rules with plain loops.
 */
function bruteForce(readings: readonly SyntheticReading[], window: SyntheticWindow, now: string, extra = 0, sessions = 0): Verdict {
  let latest: SyntheticReading | null = null;
  for (const reading of readings) {
    if (reading.at >= window.start && reading.at < window.end && reading.at <= now) {
      if (latest === null || reading.at > latest.at || (reading.at === latest.at && reading.used > latest.used)) latest = reading;
    }
  }
  if (latest === null) return { sampled: false, verdict: 'unsampled', budget_line_ok: false, latest_at: null, used: 0, projected: 0, sessions_fit: null };
  let baseline: SyntheticReading | null = null;
  for (const reading of readings) {
    if (reading.at < latest.at && (baseline === null || reading.at > baseline.at)) baseline = reading;
  }
  const elapsed = Math.min(1, Math.max(0, (Date.parse(now) - Date.parse(window.start)) / (Date.parse(window.end) - Date.parse(window.start))));
  const line = SYNTHETIC_CAPACITY * elapsed + SYNTHETIC_CAPACITY * SYNTHETIC_MARGIN;
  const used = latest.used + extra;
  let draw = 0;
  let rate = 0;
  if (baseline !== null) {
    draw = Math.max(0, latest.used - baseline.used);
    rate = Math.max(0, (latest.used - baseline.used) / (Date.parse(latest.at) - Date.parse(baseline.at)));
  }
  const projected = used + rate * Math.max(0, Date.parse(window.end) - Date.parse(now));
  const ratio = projected / SYNTHETIC_CAPACITY;
  const lineOk = used <= line + 1e-9;
  const over = used > SYNTHETIC_CAPACITY + 1e-9 || !lineOk || ratio > 1;
  const tight = !over && (ratio >= 0.88 || (line > 0 && used >= line * 0.95 - 1e-9));
  let fit = 0;
  if (draw > 0) {
    while (projected + (fit + 1) * draw <= SYNTHETIC_CAPACITY) fit += 1;
  }
  return {
    sampled: true,
    verdict: over ? 'over' : tight ? 'tight' : 'ok',
    budget_line_ok: lineOk,
    latest_at: latest.at,
    used,
    projected,
    sessions_fit: draw > 0 ? fit : null,
  };
}

/** Every verdict the corpus exercises, so the fixture is not trivially green. */
function verdictsOf(windows: readonly SyntheticWindow[]): Set<ForecastVerdict> {
  const found = new Set<ForecastVerdict>();
  for (const window of windows) for (const reading of window.readings) found.add(bruteForce(window.readings, window, reading.at).verdict);
  return found;
}

/** Load the synthetic weeks into a percent meter with the fictional anchor. */
async function loadQuota(host: ReturnType<typeof createBudgetHost>, windows: readonly SyntheticWindow[], meter: string) {
  await addMeter(host, { name: meter, unit: 'percent', period: 'week', reset: SYNTHETIC_ANCHOR, margin: SYNTHETIC_MARGIN });
  for (const window of windows) {
    for (const reading of window.readings) await recordSample(host, { meter, used: reading.used, capacity: SYNTHETIC_CAPACITY, at: reading.at, source: 'synthetic' });
  }
}

test('stored forecasts agree with a brute-force oracle at every checkpoint and between readings', async t => {
  const { host } = await scratchTracker(t);
  const windows = syntheticQuota();
  await loadQuota(host, windows, 'synthetic-weekly');
  assert.deepEqual(verdictsOf(windows), new Set(['ok', 'tight', 'over']));
  let compared = 0;
  for (const window of windows) {
    const times = [...window.readings.map(reading => reading.at), new Date((Date.parse(window.readings[1].at) + Date.parse(window.readings[2].at)) / 2).toISOString(),
      new Date(Date.parse(window.end) - HOUR_MS).toISOString()];
    for (const now of times) {
      for (const sessions of [0, 1, 3]) {
        const expected = bruteForce(window.readings, window, now, 0, sessions);
        const actual = await forecastStored(host, { meter: 'synthetic-weekly', now, sessions });
        assert.equal(actual.sampled, expected.sampled, `${now}`);
        assert.equal(actual.verdict, expected.verdict, `${now}`);
        assert.equal(actual.budget_line_ok, expected.budget_line_ok, `${now}`);
        assert.equal(actual.latest_at, expected.latest_at, `${now}`);
        assert.ok(Math.abs(actual.used - expected.used) < 1e-9, `${now}`);
        assert.ok(Math.abs(actual.projected - expected.projected) < 1e-6, `${now}`);
        assert.equal(actual.sessions_fit, expected.sessions_fit, `${now}`);
        assert.equal(actual.sessions_admitted, expected.sessions_fit === null || sessions <= expected.sessions_fit, `${now}`);
        compared += 1;
      }
    }
  }
  assert.ok(compared > 50);
});

test('the pure forecast is order-independent and the oracle reproduces launch estimates', () => {
  const window = syntheticQuota()[2];
  const shuffled = [...window.readings].reverse();
  for (const now of [window.readings[3].at, window.readings[7].at, window.end]) {
    for (const extra of [0, 5, 40]) {
      const result = forecastMeter({ samples: shuffled, now, window, margin: SYNTHETIC_MARGIN, capacity: SYNTHETIC_CAPACITY, extra_used: extra });
      const expected = bruteForce(window.readings, window, now, extra);
      assert.equal(result.verdict, expected.verdict);
      assert.ok(Math.abs(result.projected - expected.projected) < 1e-6);
      assert.ok(Math.abs(result.budget_line - (SYNTHETIC_CAPACITY * result.elapsed_share + SYNTHETIC_CAPACITY * SYNTHETIC_MARGIN)) < 1e-9);
    }
  }
});

test('the gate admits the largest estimate the oracle allows and refuses the next one', async t => {
  const { host, item, windows } = await gateFixture(t);
  const window = windows[2];
  const probes = [window.readings[3], window.readings[Math.floor(window.readings.length / 2)], window.readings.at(-2)!];
  for (const { at: now } of probes) {
    let admitted = -1;
    for (let estimate = 0; estimate <= SYNTHETIC_CAPACITY; estimate += 1) {
      if (bruteForce(window.readings, window, now, estimate).verdict !== 'over') admitted = estimate;
    }
    if (admitted < 0) {
      await assert.rejects(gateStored(host, { item, meter: 'synthetic-weekly', estimate: 0, now }), { code: 'window_over_forecast' });
      continue;
    }
    const outcome = await gateStored(host, { item, meter: 'synthetic-weekly', estimate: admitted, now });
    assert.equal(outcome.admit, true);
    assert.equal(outcome.forecast?.verdict, bruteForce(window.readings, window, now, admitted).verdict);
    if (admitted < SYNTHETIC_CAPACITY) {
      await assert.rejects(gateStored(host, { item, meter: 'synthetic-weekly', estimate: admitted + 1, now }), { code: 'window_over_forecast' });
    }
  }
});

/** Load the synthetic quota plus one launchable task for the gate tests. */
async function gateFixture(t: TestContext): Promise<{ host: BudgetHost; item: string; windows: SyntheticWindow[] }> {
  const { host } = await scratchTracker(t);
  const windows = syntheticQuota();
  await loadQuota(host, windows, 'synthetic-weekly');
  const item = (await host.client.create({ type: 'Task', title: 'Synthetic launch' })).item.id;
  return { host, item, windows };
}

/** Find the first checkpoint whose brute-force verdict has the property, searching readings with several session counts. */
function findCase(windows: readonly SyntheticWindow[], property: (verdict: Verdict, sessions: number) => boolean) {
  for (const window of windows) {
    for (const reading of window.readings) {
      for (const sessions of [0, 1, 2, 5]) {
        const verdict = bruteForce(window.readings, window, reading.at, 2, sessions);
        if (property(verdict, sessions)) return { window, now: reading.at, sessions, verdict };
      }
    }
  }
  return undefined;
}

test('the gate refusal names the session count or the capacity projection when either is the cause', async t => {
  const { host, item, windows } = await gateFixture(t);
  const bySessions = findCase(windows, (verdict, sessions) => verdict.sampled && verdict.budget_line_ok && sessions > 0 && (verdict.sessions_fit ?? Infinity) < sessions);
  const byProjection = findCase(windows, verdict => verdict.sampled && verdict.budget_line_ok && verdict.verdict === 'over');
  assert.ok(bySessions && byProjection, 'the corpus must contain both refusals');
  await assert.rejects(gateStored(host, { item, meter: 'synthetic-weekly', estimate: 2, now: bySessions.now, sessions: bySessions.sessions }),
    { code: 'window_over_forecast', message: new RegExp(`^Only ${bySessions.verdict.sessions_fit} more launch`, 'u') });
  const single = findCase(windows, verdict => verdict.sampled && verdict.budget_line_ok && verdict.sessions_fit === 1);
  assert.ok(single);
  await assert.rejects(gateStored(host, { item, meter: 'synthetic-weekly', estimate: 2, now: single.now, sessions: 2 }), { code: 'window_over_forecast', message: /^Only 1 more launch of the last burst size fits before reset$/u });
  await assert.rejects(gateStored(host, { item, meter: 'synthetic-weekly', estimate: 2, now: byProjection.now }),
    { code: 'window_over_forecast', message: new RegExp(`^Use is projected to reach ${Math.ceil(byProjection.verdict.projected)} of 100 percent before reset$`, 'u') });
});

test('rollups over a parent and its children equal brute-force sums of the launch ledger', async t => {
  const { host } = await scratchTracker(t);
  await addMeter(host, { name: 'synthetic-minutes', unit: 'minutes', period: 'none' });
  const epic = (await host.client.create({ type: 'Epic', id: 'synthetic-epic', title: 'Synthetic epic' })).item.id;
  const parentOf = new Map<string, string>();
  const epicOf = new Map<string, string>();
  const ids: string[] = [];
  let current = epic;
  for (let index = 0; index < SYNTHETIC_ITEMS; index += 1) {
    const ordinal = syntheticItemId(index);
    if (index % 6 === 0) {
      const feature = (await host.client.create({ type: 'Feature', title: `Synthetic feature ${index / 6}`, parent: epic })).item.id;
      epicOf.set(feature, epic);
      current = feature;
    }
    const task = (await host.client.create({ type: 'Task', title: ordinal, parent: current })).item.id;
    parentOf.set(task, current);
    ids.push(task);
  }
  const launches: SyntheticLaunch[] = syntheticLaunches();
  const tally = new Map<string, number>();
  for (const [index, launch] of launches.entries()) {
    const id = ids[launch.item];
    await addSpend(host, { item: id, meter: 'synthetic-minutes', amount: launch.amount, at: launch.at, op: `synthetic-launch-${index}` });
    tally.set(id, (tally.get(id) ?? 0) + launch.amount);
  }
  const subtree = (root: string): number => {
    let sum = 0;
    for (const [task, amount] of tally) if (parentOf.get(task) === root || epicOf.get(parentOf.get(task) ?? '') === root) sum += amount;
    return sum;
  };
  assert.ok(launches.some(launch => launch.amount < 0));
  const epicStatus = await statusOf(host, { epic, limit: 5 });
  assert.equal(epicStatus.rows[0].spent, subtree(epic));
  assert.equal(epicStatus.rows[0].direct, 0);
  assert.equal(epicStatus.rows[0].spent, [...tally.values()].reduce((sum, value) => sum + value, 0));
  const features = [...epicOf.keys()].sort();
  assert.equal(features.length, 3);
  for (const feature of features) {
    const status = await statusOf(host, { item: feature, limit: 5 });
    assert.equal(status.rows[0].spent, subtree(feature));
  }
  const expectedTop = [...tally].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, 10);
  const report = await reportStored(host, { by: 'item', meter: 'synthetic-minutes', limit: 10 });
  assert.deepEqual(report.rows.map(row => [row.key, row.amount]), expectedTop);
  assert.ok(report.omitted >= SYNTHETIC_ITEMS - 10);
  const [topId, topAmount] = expectedTop[0];
  await setBudget(host, { item: topId, meter: 'synthetic-minutes', limit: topAmount + 5, policy: 'warn' });
  const line = await lineFor(host, topId);
  assert.equal(line, `budget synthetic-minutes ${topAmount}/${topAmount + 5} warn`);
  assert.ok(Buffer.byteLength(line) <= 120);
  assert.equal(await lineFor(host, epic), '');
});
