/** Supported units for a measured resource. */
export const METER_UNITS = ['percent', 'tokens', 'minutes', 'usd'] as const;

/** Supported periods for resource reset windows. */
export const METER_PERIODS = ['session', 'day', 'week', 'month', 'none'] as const;

/** Policies supported for enforcing item budget caps. */
export const BUDGET_POLICIES = ['warn', 'hold'] as const;

/** Unit assigned to one configured resource meter. */
export type MeterUnit = (typeof METER_UNITS)[number];

/** Canonical duration assigned to a meter window. */
export type MeterPeriod = (typeof METER_PERIODS)[number];

/** Behavior when a tracked item exceeds its cap. */
export type BudgetPolicy = (typeof BUDGET_POLICIES)[number];

/** A per-meter cap stored on an item. */
export interface BudgetCap {
  /** Meter name. */
  readonly meter: string;
  /** Cap in the meter's unit. */
  readonly limit: number;
  /** warn admits a gate over the cap; hold refuses it. */
  readonly policy: BudgetPolicy;
}

/** Value schema for budget_caps. The top-level type matches the object field. */
export const CAPS_VALUE_SCHEMA = {
  type: 'object',
  additional_properties: false,
  required: ['entries'],
  properties: {
    generation: { type: 'string', min_length: 1 },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additional_properties: false,
        required: ['meter', 'limit', 'policy'],
        properties: {
          meter: { type: 'string', min_length: 1 },
          limit: { type: 'number' },
          policy: { enum: ['warn', 'hold'] },
        },
      },
    },
  },
} as const;

/** Registered validation schema for meter unit fields. */
export const UNIT_VALUE_SCHEMA = { type: 'string', enum: [...METER_UNITS] } as const;

/** Registered validation schema for meter period fields. */
export const PERIOD_VALUE_SCHEMA = { type: 'string', enum: [...METER_PERIODS] } as const;

/** Registered validation schema for forecast margin shares. */
export const MARGIN_VALUE_SCHEMA = { type: 'number' } as const;

/** Value schema for the context line. Length is enforced by the writer; the registry has no max_length. */
export const LINE_VALUE_SCHEMA = { type: 'string' } as const;

/**
 * True when a string is a meter unit.
 *
 * @param value - Candidate.
 * @returns Whether it is a unit.
 */
export function isUnit(value: string): value is MeterUnit {
  return (METER_UNITS as readonly string[]).includes(value);
}

/**
 * True when a string is a meter period.
 *
 * @param value - Candidate.
 * @returns Whether it is a period.
 */
export function isPeriod(value: string): value is MeterPeriod {
  return (METER_PERIODS as readonly string[]).includes(value);
}

/**
 * True when a string is a budget policy.
 *
 * @param value - Candidate.
 * @returns Whether it is a policy.
 */
export function isPolicy(value: string): value is BudgetPolicy {
  return (BUDGET_POLICIES as readonly string[]).includes(value);
}

/**
 * Read caps from an unknown field value.
 *
 * @param value - Stored field.
 * @returns Caps, or an empty list when the field is absent.
 */
export function readCaps(value: unknown): BudgetCap[] {
  if (typeof value !== 'object' || value === null || !('entries' in value) || !Array.isArray(value.entries)) return [];
  const caps: BudgetCap[] = [];
  for (const entry of value.entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const meter = 'meter' in entry && typeof entry.meter === 'string' ? entry.meter : '';
    const limit = 'limit' in entry && typeof entry.limit === 'number' ? entry.limit : Number.NaN;
    const policy = 'policy' in entry && typeof entry.policy === 'string' ? entry.policy : '';
    if (meter.length === 0 || !Number.isFinite(limit) || !isPolicy(policy)) continue;
    caps.push({ meter, limit, policy });
  }
  return caps;
}
