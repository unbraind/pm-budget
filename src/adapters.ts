import { reject } from './errors.ts';
import { periodMs } from './forecast.ts';
import type { MeterPeriod, MeterUnit } from './fields.ts';

/** One quota snapshot projected to storage-safe values. */
export interface ParsedReading {
  readonly meter: string;
  readonly unit: MeterUnit;
  readonly period: MeterPeriod;
  readonly used: number;
  readonly capacity?: number;
  readonly resets_at?: string;
}

/** File formats recognized by the offline import adapters. */
export type ImportSource = 'codexbar' | 'claude-statusline' | 'gh-actions-usage';

/** Parse codexbar's weekly and optional session readings and their local reset lines. */
export function parseCodexbar(text: string, now: string): ParsedReading[] {
  const sections = [...text.matchAll(/^\s*(Weekly|Session):\s*(\d+(?:\.\d+)?)%\s*(left|used)\b/gimu)];
  if (!sections.some(section => section[1].toLowerCase() === 'weekly')) {
    reject('invalid_input', 'codexbar text has no Weekly percent', 'Pass output that contains Weekly: N% left');
  }
  return sections.map((entry, index) => {
    const kind = entry[1].toLowerCase();
    const percent = Number(entry[2]);
    const used = entry[3].toLowerCase() === 'left' ? 100 - percent : percent;
    const reset = resetAt(text.slice(entry.index + entry[0].length, sections[index + 1]?.index), now);
    return percentReading('codex', kind === 'weekly' ? 'week' : 'session', used, reset);
  });
}

/** Parse a Claude Code statusline object with optional independent reset timestamps. */
export function parseClaudeStatusline(text: string): ParsedReading[] {
  const value = jsonObject(text, 'claude-statusline');
  const limits = object(value.rate_limits);
  const weekly = object(limits.seven_day);
  const session = object(limits.five_hour);
  const weeklyUsed = numeric(weekly.used_percentage) ?? numeric(value.weekly_used_percent) ?? numeric(object(value.weekly).used_percent);
  const sessionUsed = numeric(session.used_percentage) ?? numeric(value.session_used_percent) ??
    numeric(object(value.session).used_percent) ?? numeric(value.used_percent);
  const readings: ParsedReading[] = [];
  if (weeklyUsed !== undefined) readings.push(percentReading('claude', 'week', weeklyUsed, absoluteReset(weekly.resets_at ?? value.resets_at)));
  if (sessionUsed !== undefined) readings.push(percentReading('claude', 'session', sessionUsed, absoluteReset(session.resets_at)));
  if (readings.length === 0) reject('invalid_input', 'Claude statusline JSON has no used percent', 'Pass a quota-bearing statusline JSON object');
  return readings;
}

/** Parse total GitHub Actions minute use without recording account metadata. */
export function parseGitHubActionsUsage(text: string): ParsedReading[] {
  const value = jsonObject(text, 'gh-actions-usage');
  const used = numeric(value.total_minutes_used);
  if (used === undefined || used < 0) reject('invalid_input', 'GitHub usage JSON has no valid total_minutes_used', 'Pass usage JSON with a non-negative total_minutes_used');
  const capacity = numeric(value.included_minutes) ?? numeric(value.total_minutes);
  return [{ meter: 'gha-private-minutes', unit: 'minutes', period: 'month', used, ...(capacity === undefined ? {} : { capacity }) }];
}

/** Run a pure offline adapter and return only public-safe numeric fields. */
export function parseImport(source: string, text: string, now: string): ParsedReading[] {
  switch (source) {
    case 'codexbar': return parseCodexbar(text, now);
    case 'claude-statusline': return parseClaudeStatusline(text);
    case 'gh-actions-usage': return parseGitHubActionsUsage(text);
    default: return reject('invalid_input', 'Unknown import source', 'Use codexbar, claude-statusline or gh-actions-usage');
  }
}

/** Build a bounded normalized percentage reading. */
function percentReading(provider: string, period: 'week' | 'session', used: number, resets_at?: string): ParsedReading {
  if (!Number.isFinite(used) || used < 0 || used > 100) reject('invalid_input', 'Usage percent must be between 0 and 100', 'Check the source reading');
  return { meter: `${provider}-${period === 'week' ? 'weekly' : 'session'}`, unit: 'percent', period, used, capacity: 100,
    ...(resets_at === undefined ? {} : { resets_at }) };
}

/** Resolve a relative reset duration attached to a codexbar usage line. */
export function resetAt(text: string, now: string): string | undefined {
  const duration = /Resets in\s+(?=\d)(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m)?/iu.exec(text);
  if (!duration || duration[0].trim().endsWith('in')) return undefined;
  const ms = Date.parse(now) + Number(duration[1] ?? 0) * periodMs('day') +
    Number(duration[2] ?? 0) * 3_600_000 + Number(duration[3] ?? 0) * 60_000;
  return absoluteReset(ms / 1000);
}

/** Convert a provider ISO reset or Unix second to an ISO instant. */
function absoluteReset(value: unknown): string | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value * 1000 : Number.NaN;
  if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) return undefined;
  return new Date(time).toISOString();
}

/** Parse one JSON object or surface a typed source-specific refusal. */
function jsonObject(text: string, source: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text) as unknown; } catch { reject('invalid_input', `${source} input is not JSON`, 'Pass one JSON object'); }
  if (!isObject(value)) reject('invalid_input', `${source} input must be an object`, 'Pass one JSON object');
  return value;
}

/** Narrow an unknown nested JSON value to a plain object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Treat a missing nested object as having no usage fields. */
function object(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

/** Accept only actual finite numeric fields from parsed JSON. */
function numeric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
