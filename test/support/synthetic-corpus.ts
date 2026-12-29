/**
 * Seeded synthetic quota and launch corpus for the evidence tests.
 *
 * Every value is produced by a small deterministic generator from a seed. The
 * anchor, window shapes, idle days, gaps, bursts and the launch mapping are
 * invented for the test; nothing here is a reading of a real quota meter and
 * no figure in the repository is measured from this corpus.
 */
import { seeded } from './tracker.ts';

/** One week in milliseconds. */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** One day in milliseconds. */
export const DAY_MS = 24 * 60 * 60 * 1000;
/** One hour in milliseconds. */
export const HOUR_MS = 60 * 60 * 1000;

/** Fictional Monday reset anchor for the synthetic weekly meter. */
export const SYNTHETIC_ANCHOR = '2026-03-02T09:00:00Z';
/** Capacity of the synthetic percent meter. */
export const SYNTHETIC_CAPACITY = 100;
/** Margin share configured on the synthetic meter. */
export const SYNTHETIC_MARGIN = 0.04;
/** Number of synthetic weekly windows. */
export const SYNTHETIC_WINDOWS = 3;
/** Number of synthetic items that receive launches. */
export const SYNTHETIC_ITEMS = 18;

/** One synthetic quota reading inside a window. */
export interface SyntheticReading {
  /** ISO-8601 reading time. */
  readonly at: string;
  /** Cumulative used share at the reading time. */
  readonly used: number;
}

/** One reset-aligned synthetic week with its readings. */
export interface SyntheticWindow {
  /** Inclusive window start. */
  readonly start: string;
  /** Exclusive window end (reset). */
  readonly end: string;
  /** Readings in time order. */
  readonly readings: readonly SyntheticReading[];
}

/** One synthetic launch attributed to a synthetic item. */
export interface SyntheticLaunch {
  /** Zero-based ordinal of the synthetic item. */
  readonly item: number;
  /** ISO-8601 observation time. */
  readonly at: string;
  /** Signed spend amount; a few entries are compensating negatives. */
  readonly amount: number;
}

/** Format an epoch offset from a base as an ISO-8601 instant. */
export function isoFrom(base: number, offset: number): string {
  return new Date(base + offset).toISOString();
}

/**
 * Build three synthetic weeks of daily readings.
 *
 * Each week starts at zero and grows by one daily step. Idle days add
 * nothing, gap days produce no reading at all, and two bursts add larger
 * jumps, so a normal week still contains a checkpoint whose line holds while
 * the carried burst rate runs past capacity. The third week is front-loaded
 * so that several checkpoints sit above the budget line.
 *
 * @param seed - Generator seed.
 * @returns Windows in chronological order.
 */
export function syntheticQuota(seed = 11): SyntheticWindow[] {
  const next = seeded(seed);
  const anchor = Date.parse(SYNTHETIC_ANCHOR);
  const windows: SyntheticWindow[] = [];
  for (let index = 0; index < SYNTHETIC_WINDOWS; index += 1) {
    const start = anchor + index * WEEK_MS;
    const frontLoaded = index === SYNTHETIC_WINDOWS - 1;
    const readings: SyntheticReading[] = [{ at: isoFrom(start, 0), used: 0 }];
    let used = 0;
    const idleDay = Math.floor(next() / 2 ** 32 * 3) + 1;
    const gapDay = Math.floor(next() / 2 ** 32 * 3) + 4;
    const burstDays = new Set([Math.floor(next() / 2 ** 32 * 2) + 3, 6]);
    for (let day = 0; day < 7; day += 1) {
      if (day === gapDay) continue;
      let step = day === idleDay ? 0 : frontLoaded ? 24 : 9 + Math.floor(next() / 2 ** 32 * 5);
      if (burstDays.has(day)) step += frontLoaded ? 18 : 14;
      used = Math.min(SYNTHETIC_CAPACITY, used + step);
      const at = isoFrom(start, day * DAY_MS + (6 + Math.floor(next() / 2 ** 32 * 6)) * HOUR_MS);
      readings.push({ at, used });
    }
    readings.push({ at: isoFrom(start, 6 * DAY_MS + 20 * HOUR_MS), used });
    windows.push({ start: isoFrom(start, 0), end: isoFrom(start, WEEK_MS), readings });
  }
  return windows;
}

/**
 * Map synthetic launches to synthetic items with a seeded skew.
 *
 * A squared draw favours low ordinals so a ranking exists, while every item
 * still receives at least one launch. Three entries are compensating
 * negatives. Observation times spread across the synthetic weeks.
 *
 * @param seed - Generator seed.
 * @returns Launches in chronological order.
 */
export function syntheticLaunches(seed = 23): SyntheticLaunch[] {
  const next = seeded(seed);
  const anchor = Date.parse(SYNTHETIC_ANCHOR);
  const launches: SyntheticLaunch[] = [];
  const total = SYNTHETIC_ITEMS * 7;
  for (let index = 0; index < total; index += 1) {
    const draw = next() / 2 ** 32;
    const item = index < SYNTHETIC_ITEMS ? index : Math.floor(draw * draw * SYNTHETIC_ITEMS);
    const minute = Math.floor(next() / 2 ** 32 * (SYNTHETIC_WINDOWS * 7 * 24 * 60));
    const correction = index % 19 === 7;
    const amount = correction ? -1 : 1 + Math.floor(next() / 2 ** 32 * 2);
    launches.push({ item, at: isoFrom(anchor, minute * 60_000), amount });
  }
  return launches.sort((left, right) => left.at.localeCompare(right.at));
}

/** Stable synthetic item id for a zero-based ordinal. */
export function syntheticItemId(ordinal: number): string {
  return `synthetic-item-${String(ordinal + 1).padStart(2, '0')}`;
}
