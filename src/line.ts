/** One meter's contribution to the context line. */
export interface BudgetLinePart {
  /** Meter name. */
  readonly meter: string;
  /** Spent amount. */
  readonly spent: number;
  /** Cap, when one is set. */
  readonly limit: number | null;
  /** warn, hold, or null. */
  readonly policy: string | null;
}

const MAX_BYTES = 120;

/**
 * Format a finite number without trailing zeros.
 *
 * @param value - Amount.
 * @returns A short decimal.
 */
export function trimNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 1000) / 1000;
  return String(rounded);
}

/**
 * Format one meter fragment.
 *
 * @param part - Spent, limit, and policy.
 * @returns A fragment with no prefix.
 */
export function formatPart(part: BudgetLinePart): string {
  const spent = trimNumber(part.spent);
  if (part.limit === null) return `${part.meter} ${spent}`;
  return `${part.meter} ${spent}/${trimNumber(part.limit)} ${part.policy ?? 'none'}`;
}

/**
 * Build the context line. The result is at most 120 UTF-8 bytes.
 *
 * @param parts - Meters to mention, already ordered.
 * @returns The line, or an empty string when there is nothing to say.
 */
export function formatBudgetLine(parts: readonly BudgetLinePart[]): string {
  if (parts.length === 0) return '';
  const full = `budget ${parts.map(formatPart).join('; ')}`;
  if (Buffer.byteLength(full) <= MAX_BYTES) return full;
  const marker = '...';
  let kept = parts.length;
  while (kept > 0) {
    const candidate = `budget ${parts.slice(0, kept).map(formatPart).join('; ')}${marker}`;
    if (Buffer.byteLength(candidate) <= MAX_BYTES) return candidate;
    kept -= 1;
  }
  return `budget ${marker}`;
}
