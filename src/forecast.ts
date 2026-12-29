/** Classification of a projected quota window. */
export type ForecastVerdict = 'ok' | 'tight' | 'over' | 'unsampled';

/** Session band implied by the projected ratio. */
export type ForecastBand = 'below_88' | 'band_88' | 'band_95' | 'band_98' | 'over' | 'unsampled';

/** One meter reading used by the forecast. */
export interface ForecastSample {
  /** ISO-8601 reading time. */
  readonly at: string;
  /** Amount used at that time. */
  readonly used: number;
  /** Capacity at that time, when the reading included one. */
  readonly capacity?: number;
}

/** Closed window the budget line is measured against. */
export interface ForecastWindow {
  /** Inclusive window start, ISO-8601. */
  readonly start: string;
  /** Exclusive window end (reset), ISO-8601. */
  readonly end: string;
}

/** Inputs of the pure forecast function. */
export interface ForecastInput {
  /** Readings. Order does not matter. */
  readonly samples: readonly ForecastSample[];
  /** Evaluation instant, ISO-8601. */
  readonly now: string;
  /** Reset window. */
  readonly window: ForecastWindow;
  /** Additive margin as a share of capacity. Default 0.04. */
  readonly margin?: number;
  /** Capacity used when no sample supplies it. */
  readonly capacity?: number;
  /** Additional used amount applied to the latest reading, for a launch estimate. */
  readonly extra_used?: number;
  /** Concurrent sessions whose headroom is requested. Default 0. */
  readonly sessions?: number;
}

/** Deterministic forecast. Every field is a function of the inputs only. */
export interface ForecastResult {
  /** False when the inputs cannot be projected. */
  readonly sampled: boolean;
  /** ok, tight, over, or unsampled. */
  readonly verdict: ForecastVerdict;
  /** Why a projection was refused, when sampled is false. */
  readonly reason?: 'no_sample' | 'invalid_time' | 'invalid_window' | 'invalid_margin' | 'invalid_estimate' | 'missing_capacity';
  /** Reset interval and latest usable sample used by the projection. */
  readonly window?: ForecastWindow;
  readonly latest_at?: string;
  /** Used amount at now, including extra_used. */
  readonly used: number;
  /** Capacity the ratios divide by. */
  readonly capacity: number;
  /** Share of the window elapsed, clamped to [0, 1]. */
  readonly elapsed_share: number;
  /** Margin share applied. */
  readonly margin: number;
  /** elapsed_share * capacity + margin * capacity. */
  readonly budget_line: number;
  /** True when used is at or under the budget line. */
  readonly budget_line_ok: boolean;
  /** Non-negative recent burst, used per millisecond. */
  readonly burst_rate_per_ms: number;
  /** Used projected at reset. */
  readonly projected: number;
  /** projected / capacity. */
  readonly forecast_ratio: number;
  /** Band of forecast_ratio. */
  readonly band: ForecastBand;
  /** capacity - projected - sessions * session_draw. */
  readonly headroom: number;
  /** Sessions the caller asked about. */
  readonly sessions: number;
  /** Positive burst delta treated as one session's draw. */
  readonly session_draw: number;
  /** How many such draws fit in remaining capacity, or null when the draw is zero. */
  readonly sessions_fit: number | null;
  /** True when the requested sessions fit, or when session cost is unknown. */
  readonly sessions_admitted: boolean;
  /** Sample count that was at or before now. */
  readonly sample_count: number;
  /** ISO time of the burst baseline, when one existed. */
  readonly burst_from: string | null;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Duration of a meter period in milliseconds.
 *
 * @param period - session, day, week, month, or none.
 * @returns Milliseconds, or 0 when the period has no window.
 */
export function periodMs(period: string): number {
  if (period === 'session') return 5 * HOUR_MS;
  if (period === 'day') return DAY_MS;
  if (period === 'week') return WEEK_MS;
  if (period === 'month') return 30 * DAY_MS;
  return 0;
}

/**
 * Parse an ISO instant.
 *
 * @param value - Candidate timestamp.
 * @returns Epoch milliseconds, or NaN.
 */
export function instantMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * Classify a forecast ratio into the 88/95/98 session bands.
 *
 * @param ratio - projected / capacity.
 * @returns Band name.
 */
export function forecastBand(ratio: number): ForecastBand {
  if (ratio > 1) return 'over';
  if (ratio >= 0.98) return 'band_98';
  if (ratio >= 0.95) return 'band_95';
  if (ratio >= 0.88) return 'band_88';
  return 'below_88';
}

/**
 * Project a meter to its reset.
 *
 * The budget line is `capacity * elapsed_share + capacity * margin` (margin
 * defaults to 4% of capacity). The burst rate uses the latest reading and
 * the most recent earlier reading in the same window. Projection adds only a
 * non-negative rate times the time remaining. Verdict is over when used
 * exceeds the budget line or capacity, or the projection reaches capacity;
 * tight when the ratio is at least 88% or used is within 5% of the line;
 * otherwise ok.
 *
 * @param input - Samples, window, and optional margin, estimate, and sessions.
 * @returns A deterministic forecast. Unusable inputs return sampled false.
 */
export function forecastMeter(input: ForecastInput): ForecastResult {
  const margin = input.margin ?? 0.04;
  const sessions = input.sessions ?? 0;
  const extra = input.extra_used ?? 0;
  if (!Number.isFinite(margin) || margin < 0 || margin > 1) return unsampled('invalid_margin', 0.04, sessions);
  if (!Number.isSafeInteger(sessions) || sessions < 0 || !Number.isFinite(extra) || extra < 0) return unsampled('invalid_estimate', margin, 0);
  const now = instantMs(input.now);
  const start = instantMs(input.window.start);
  const end = instantMs(input.window.end);
  if (!Number.isFinite(now) || !Number.isFinite(start) || !Number.isFinite(end)) return unsampled('invalid_time', margin, sessions);
  if (end <= start) return unsampled('invalid_window', margin, sessions);
  const usable = input.samples.flatMap(sample => {
    const at = instantMs(sample.at);
    return at >= start && at < end && at <= now && Number.isFinite(sample.used) && sample.used >= 0 ? [{ ...sample, time: at }] : [];
  }).sort((left, right) => left.time - right.time || left.used - right.used || (left.capacity ?? 0) - (right.capacity ?? 0));
  const latest = usable.at(-1);
  if (!latest) return unsampled('no_sample', margin, sessions);
  const supplied = usable.findLast(sample => sample.capacity !== undefined);
  const capacity = supplied?.capacity ?? input.capacity;
  if (capacity === undefined || !Number.isFinite(capacity) || capacity <= 0) return unsampled('missing_capacity', margin, sessions);
  const elapsedShare = clamp((now - start) / (end - start), 0, 1);
  const used = latest.used + extra;
  const budgetLine = capacity * elapsedShare + capacity * margin;
  const baseline = usable.findLast(sample => sample.time < latest.time);
  const rawRate = baseline ? (latest.used - baseline.used) / (latest.time - baseline.time) : 0;
  const rate = Math.max(0, rawRate);
  const remaining = Math.max(0, end - now);
  const projected = used + rate * remaining;
  const ratio = projected / capacity;
  if (!Number.isFinite(ratio)) return unsampled('invalid_estimate', margin, sessions);
  const lineOk = used <= budgetLine + 1e-9;
  const over = used > capacity + 1e-9 || !lineOk || ratio > 1;
  const tight = !over && (ratio >= 0.88 || (budgetLine > 0 && used >= budgetLine * 0.95 - 1e-9));
  const verdict: ForecastVerdict = over ? 'over' : tight ? 'tight' : 'ok';
  const draw = baseline === undefined ? 0 : Math.max(0, latest.used - baseline.used);
  const room = capacity - projected;
  const fit = draw > 0 ? Math.max(0, Math.floor(room / draw)) : null;
  return {
    sampled: true,
    verdict,
    window: input.window,
    latest_at: latest.at,
    used,
    capacity,
    elapsed_share: elapsedShare,
    margin,
    budget_line: budgetLine,
    budget_line_ok: lineOk,
    burst_rate_per_ms: rate,
    projected,
    forecast_ratio: ratio,
    band: forecastBand(ratio),
    headroom: room - sessions * draw,
    sessions,
    session_draw: draw,
    sessions_fit: fit,
    sessions_admitted: fit === null || sessions <= fit,
    sample_count: usable.length,
    burst_from: baseline === undefined ? null : baseline.at,
  };
}

/**
 * Empty forecast used when a projection cannot be made.
 *
 * @param reason - Why the inputs were refused.
 * @param margin - Margin echo.
 * @param sessions - Session echo.
 * @returns An unsampled result.
 */
function unsampled(reason: NonNullable<ForecastResult['reason']>, margin: number, sessions: number): ForecastResult {
  return {
    sampled: false,
    verdict: 'unsampled',
    reason,
    used: 0,
    capacity: 0,
    elapsed_share: 0,
    margin,
    budget_line: 0,
    budget_line_ok: false,
    burst_rate_per_ms: 0,
    projected: 0,
    forecast_ratio: 0,
    band: 'unsampled',
    headroom: 0,
    sessions,
    session_draw: 0,
    sessions_fit: null,
    sessions_admitted: false,
    sample_count: 0,
    burst_from: null,
  };
}

/**
 * Clamp a finite number.
 *
 * @param value - Candidate.
 * @param low - Inclusive lower bound.
 * @param high - Inclusive upper bound.
 * @returns The clamped value, or the lower bound when the candidate is not finite.
 */
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
