import { createHash, randomUUID } from 'node:crypto';
import { readSettingsWithMetadata } from '@unbrained/pm-cli/sdk';
import { PmClient } from '@unbrained/pm-cli/sdk/core';
import { parseWorkflowPolicyDocument } from '@unbrained/pm-cli/sdk/governance';
import { parseStringFilterSet } from '@unbrained/pm-cli/sdk/query';
import { acquireLock, acquireLockLease, isTerminalStatus, PmCompleteListValidationError, resolveRuntimeStatusRegistry, type GetResult, type ItemMetadata, type NotesResult } from '@unbrained/pm-cli/sdk/runtime';
import { reject, isMissingItem, refusalCode } from './errors.ts';
import { forecastMeter, periodMs, type ForecastResult } from './forecast.ts';
import { CAPS_VALUE_SCHEMA, LINE_VALUE_SCHEMA, MARGIN_VALUE_SCHEMA, PERIOD_VALUE_SCHEMA, UNIT_VALUE_SCHEMA, isPeriod, isPolicy, isUnit, readCaps, type BudgetCap, type MeterPeriod, type MeterUnit } from './fields.ts';
import { formatBudgetLine } from './line.ts';
import { guardText, guardOptional } from './privacy.ts';
import { graphFor, relatives } from './rollup.ts';

const METER_TYPE = 'BudgetMeter';
const EVENT_LIMIT = 10_000;
const WORKSPACE_LIMIT = 10_000;
const HOLD_APPROVAL = 'budget-hold-raise';
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/u;
const APPROVAL_PREVIEW_TAG = 'budget-hold-raise-preview';
const DECIMAL_PLACES = 324;

/** A tracker-bound SDK client and its effective author. */
export interface BudgetHost {
  readonly client: PmClient;
  readonly pmRoot: string;
  readonly author: string;
  readonly readLimit?: number;
}

/** A quota meter as the tracker stores it. */
export interface MeterRecord {
  readonly id: string;
  readonly name: string;
  readonly unit: MeterUnit;
  readonly period: MeterPeriod;
  readonly reset: string;
  readonly margin: number;
}

/** Record shared by sample and spend collections. */
export interface BudgetEvent {
  readonly type: 'budget_sample' | 'budget_spend' | 'budget_reservation' | 'budget_release';
  readonly op: string;
  readonly meter: string;
  readonly amount: number;
  readonly unit: MeterUnit;
  readonly at: string;
  readonly source: string;
  readonly capacity?: number;
  readonly resets_at?: string;
  readonly expires_at?: string;
  readonly sessions?: number;
  readonly run?: string;
  readonly evidence?: string;
}

/** Ledger entry plus the SDK's authoritative write author. */
export interface StoredEvent extends BudgetEvent {
  readonly author: string;
}

/** Extension-owned types and fields shared with the directory SDK. */
export const budgetFields = [
  { name: 'budget_caps', type: 'object', definition: CAPS_VALUE_SCHEMA },
  { name: 'meter_unit', type: 'string', definition: UNIT_VALUE_SCHEMA },
  { name: 'meter_period', type: 'string', definition: PERIOD_VALUE_SCHEMA },
  { name: 'meter_reset', type: 'string', definition: LINE_VALUE_SCHEMA },
  { name: 'meter_margin', type: 'number', definition: MARGIN_VALUE_SCHEMA },
] as const;

/** Meter item registry entry. */
export const meterType = { name: METER_TYPE, folder: 'budget-meters', description: 'Named metered resource' };

/** Create a client for a directory tracker. Git is optional. */
export function createBudgetHost(pmRoot: string, author: string): BudgetHost {
  return { pmRoot, author, client: new PmClient({ pmRoot, author }) };
}

/** Bind the command host's authorized client. */
export function hostFrom(client: PmClient, pmRoot: string, author: string): BudgetHost {
  return { client, pmRoot, author };
}

/** Register native fields with value schemas before the first meter write. */
async function ensureSchema(host: BudgetHost): Promise<void> {
  await locked(host, 'schema', async () => {
    // Everything is looked at before anything is written, so a refusal leaves no part of the schema behind.
    const types = await host.client.schemaList();
    const known = [...types.builtin, ...types.custom, ...types.extension].find(type => type.name === METER_TYPE);
    if (known && known.folder !== meterType.folder) reject('invalid_record', 'Budget meter has an incompatible folder', 'Resolve the conflicting item type');
    const { fields } = await host.client.schemaListFields();
    const missing = budgetFields.filter(field => {
      const present = fields.find(entry => entry.key === field.name);
      if (present && present.type !== field.type) reject('invalid_record', 'A budget field has an incompatible type', 'Resolve the conflicting schema field');
      return !present;
    });
    if (!known) await host.client.schemaAddType(METER_TYPE, meterType);
    // In one call pm looks at the stored items once, and registers all fields or none.
    if (missing.length) await host.client.schemaAddFields(missing.map(({ name, type, definition }) => ({ key: name, type, definition })));
  });
}

/** Serialize a package mutation across cooperating processes. */
async function locked<T>(host: BudgetHost, key: string, operation: () => Promise<T>): Promise<T> {
  const release = await acquireLock(host.pmRoot, `pm-budget-${key}`, 30, host.author, false, false, 15_000);
  try { return await operation(); } finally { await release(); }
}

/** Validate and canonicalize an ISO timestamp before using it as a ref or sort key. */
export function iso(value: string): string {
  const ms = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) || !Number.isFinite(ms)) {
    reject('invalid_input', 'Timestamp must be an ISO instant', 'Pass an ISO timestamp including its UTC offset');
  }
  return new Date(ms).toISOString();
}

/** Accept bounded finite numbers in the numeric domain of one measure. */
export function amount(value: number, minimum = 0): number {
  if (!Number.isFinite(value) || value < minimum || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    reject('invalid_input', `Amount must be between ${minimum} and ${Number.MAX_SAFE_INTEGER}`, 'Pass a finite amount in the meter unit within that range');
  }
  return value;
}

/** Accept a portable, short identifier suitable for registry keys and output. */
function identifier(value: string, label: string): string {
  const ref = guardText(value, label);
  if (!IDENTIFIER.test(ref)) reject('invalid_input', 'Identifier has an unsupported shape', 'Use 1–64 letters, digits, periods, colons, underscores or hyphens');
  return ref;
}

/** Accept explicit output limits up to the package's bounded maximum. */
export function rowLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 1000) reject('invalid_input', 'Row limit must be an integer from 1 to 1000', 'Pass --limit 20');
  return value;
}

/** Resolve one item with a bounded point read of the metadata needed for budget operations. */
async function itemFor(host: BudgetHost, id: string) {
  try {
    return await host.client.get(id, { fields: 'id,title,type,status,tags,budget_caps', outputBudget: 'unbounded' }) as GetResult;
  } catch (error) {
    if (isMissingItem(error)) reject('not_found', 'Item was not found', 'Pass an existing item id');
    throw error;
  }
}

/** Require a certified workspace before producing exact cross-item sums. */
async function corpus(host: BudgetHost) {
  try {
    const { items } = await host.client.listAllComplete();
    const { settings, warnings } = await readSettingsWithMetadata(host.pmRoot);
    if (items.length <= Math.min(WORKSPACE_LIMIT, host.readLimit ?? WORKSPACE_LIMIT) &&
      !warnings.some(warning => warning.startsWith('settings_read_'))) return { items, settings };
  } catch (error) {
    const incomplete = error instanceof PmCompleteListValidationError || refusalCode(error) === 'list_source_incomplete';
    if (!incomplete) throw error;
  }
  return reject('corpus_incomplete', 'The workspace corpus is incomplete or exceeds the supported size', 'Check tracker health or scope the workspace');
}

/** Decode the extension-owned meter definition. */
function meterFrom(item: Pick<ItemMetadata, 'id'> & Record<string, unknown>): MeterRecord {
  const { title, meter_unit: unit, meter_period: period, meter_margin: margin, meter_reset: reset } = item;
  if (typeof title !== 'string' || typeof unit !== 'string' || !isUnit(unit) || typeof period !== 'string' || !isPeriod(period) ||
    typeof margin !== 'number' || (reset !== undefined && typeof reset !== 'string')) reject('invalid_record', 'Meter fields are incomplete', 'Verify the registered meter fields');
  return { id: item.id, name: identifier(title, 'meter'), unit, period, reset: reset ?? '', margin };
}

/** List all configured meters in name order. */
export async function listMeters(host: BudgetHost): Promise<MeterRecord[]> {
  const { items } = await corpus(host);
  return items.filter(item => item.type === METER_TYPE).map(meterFrom).sort((a, b) => a.name.localeCompare(b.name));
}

/** Produce a portable, deterministic lookup ID for a meter name. */
function meterId(name: string): string {
  return `budget-meter-${createHash('sha256').update(name).digest('hex').slice(0, 24)}`;
}

/** Find exactly one matching meter, with a compatibility fallback to the catalog. */
async function findMeter(host: BudgetHost, name: string): Promise<MeterRecord | undefined> {
  try {
    const { item } = await host.client.get(meterId(name), { depth: 'standard' });
    if (item.type !== METER_TYPE || item.title !== name) reject('duplicate_meter', 'A conflicting item occupies the meter identity', 'Resolve the conflicting item before retrying');
    return meterFrom(item);
  } catch (error) {
    if (!isMissingItem(error)) throw error;
  }
  const matches = (await listMeters(host)).filter(meter => meter.name === name);
  if (matches.length > 1) reject('duplicate_meter', 'More than one meter uses that name', 'Repair the duplicate meter definitions');
  return matches[0];
}

/** Define a meter, replaying an identical definition. */
export async function addMeter(host: BudgetHost, input: { readonly name: string; readonly unit: string; readonly period: string; readonly reset?: string; readonly margin?: number }): Promise<MeterRecord> {
  const name = identifier(input.name, 'meter');
  const { unit, period } = input;
  if (!isUnit(unit) || !isPeriod(period)) reject('invalid_input', 'Meter unit or period is unsupported', 'Check pm budget meter add --help');
  const reset = input.reset === undefined ? '' : iso(input.reset);
  const margin = amount(input.margin ?? 0.04);
  if (margin > 1) reject('invalid_input', 'Margin must be a share from 0 to 1', 'Pass --margin 0.04');
  await ensureSchema(host);
  return locked(host, 'meters', async () => {
    const existing = await findMeter(host, name);
    if (existing) {
      if (existing.unit !== unit || existing.period !== period || existing.reset !== reset || existing.margin !== margin) {
        reject('duplicate_meter', 'An incompatible meter already has this name', 'Use its existing definition or choose a new name');
      }
      return existing;
    }
    const fields = { meterUnit: unit, meterPeriod: period, meterReset: reset, meterMargin: margin };
    const created = await host.client.create({ id: meterId(name), title: name, type: METER_TYPE, ...fields });
    return meterFrom(created.item);
  });
}

/** Read one named meter. */
export async function showMeter(host: BudgetHost, name: string): Promise<MeterRecord> {
  return requireFound(await findMeter(host, identifier(name, 'meter')), 'Meter was not found', 'Define the meter with pm budget meter add');
}

/** Require a record from a tracker lookup. */
function requireFound<T>(record: T | undefined, message: string, remedy: string): T {
  if (record === undefined) reject('not_found', message, remedy);
  return record;
}

/** Convert the SDK's structured notes into typed append-only records. */
function eventsFrom(notes: NonNullable<ItemMetadata['notes']>, type: BudgetEvent['type']): StoredEvent[] {
  const entries = new Map<string, StoredEvent>();
  for (const note of notes) {
    if (note.event_type !== type) continue;
    const event = note.data as Partial<BudgetEvent> | undefined;
    if (!event || event.type !== type || typeof event.op !== 'string' || typeof event.meter !== 'string' || !IDENTIFIER.test(event.meter) ||
      typeof event.amount !== 'number' || !Number.isFinite(event.amount) || typeof event.at !== 'string' ||
      (type === 'budget_reservation' && (typeof event.expires_at !== 'string' || !Number.isFinite(Date.parse(event.expires_at)))) ||
      typeof event.source !== 'string' || typeof event.unit !== 'string' || !isUnit(event.unit)) {
      reject('invalid_record', 'A budget ledger record is invalid', 'Inspect the structured budget notes and tracker history');
    }
    const entry = { ...event, author: note.author } as StoredEvent;
    const previous = entries.get(event.op);
    if (previous && !sameEvent(previous, entry)) reject('invalid_record', 'A ledger operation has conflicting entries', 'Inspect both operation records before using budget totals');
    entries.set(event.op, entry);
  }
  return [...entries.values()];
}

/** Compare normalized event coordinates regardless of native field order. */
function sameEvent(left: BudgetEvent, right: BudgetEvent): boolean {
  return left.type === right.type && left.op === right.op && left.meter === right.meter &&
    left.amount === right.amount && left.at === right.at && left.unit === right.unit &&
    left.source === right.source && left.capacity === right.capacity && left.resets_at === right.resets_at && left.expires_at === right.expires_at &&
    left.sessions === right.sessions && left.run === right.run && left.evidence === right.evidence;
}

/** Read a single item's bounded ledger through native notes. */
async function readEvents(host: BudgetHost, id: string, type: BudgetEvent['type']): Promise<StoredEvent[]> {
  const limit = ledgerLimit(host);
  const result = await host.client.notes(id, { eventType: type, limit: String(limit), includeMeta: true, outputBudget: 'unbounded' }) as NotesResult;
  if (result.has_more) reject('corpus_incomplete', 'This ledger exceeds the read limit', 'Split future work across multiple items or meters');
  return eventsFrom(result.notes, type);
}

/** Allow an embedded caller to tighten the package ledger and corpus limits. */
function ledgerLimit(host: BudgetHost): number {
  return Math.min(EVENT_LIMIT, host.readLimit ?? EVENT_LIMIT);
}

/** Boundaries for interruption and competing-write verification. Hooks run outside package locks. */
export const SPEND_STEPS = ['validated', 'before_append', 'after_append', 'before_read_back'] as const;

/** An observable boundary in the spend write sequence. */
export type SpendStep = (typeof SPEND_STEPS)[number];

/** Optional test or instrumentation hook. */
export type SpendBoundary = (step: SpendStep) => Promise<void> | void;

/** Serialize admission with every write that changes budget headroom. */
async function budgetWrite<T>(host: BudgetHost, operation: () => Promise<T>): Promise<T> {
  const lease = await acquireLockLease(host.pmRoot, '_pm-budget-writes', 30, host.author, false, false, 45_000,
    { respectOwner: true, waitPolicy: 'progress', maxWaitMs: 60_000 });
  try { return await lease.fence(operation); } finally { await lease.release(); }
}

/** Append under the budget writer lock and the item's native revision guard. */
async function appendEvent(host: BudgetHost, id: string, candidate: BudgetEvent, autoTime: boolean, expectedHash?: string): Promise<boolean> {
  const itemHash = expectedHash ?? (await host.client.readItemRevision(id)).item_hash;
  const current = await readEvents(host, id, candidate.type);
  const previous = current.find(event => event.op === candidate.op);
  const event = previous && autoTime ? { ...candidate, at: previous.at } : candidate;
  if (previous) {
    if (!sameEvent(previous, event)) reject('invalid_input', 'Operation ref is already bound to different content', 'Use a new ref or replay the original request');
    return true;
  }
  if (current.length >= ledgerLimit(host)) reject('corpus_incomplete', 'This ledger reached the read limit', 'Record new work on another item or meter');
  await host.client.withExpectedItemRevisions([{ id, itemHash }], () =>
    host.client.notes(id, { addJson: JSON.stringify(event), ifAbsent: true }));
  return false;
}

/** Shared validated operation identity, reading time and source. */
function eventIdentity(input: { readonly op?: string; readonly at?: string; readonly source?: string }) {
  return {
    op: identifier(input.op ?? randomUUID(), 'operation'),
    at: iso(input.at ?? new Date().toISOString()),
    source: identifier(input.source ?? 'manual', 'source'),
  };
}

/** Append a sample on the meter item. */
export async function recordSample(host: BudgetHost, input: { readonly meter: string; readonly used: number; readonly capacity?: number; readonly at?: string; readonly source?: string; readonly op?: string; readonly resetsAt?: string }) {
  const event = eventIdentity(input);
  const used = amount(input.used);
  const capacity = input.capacity === undefined ? undefined : amount(input.capacity, Number.MIN_VALUE);
  const resets_at = input.resetsAt === undefined ? undefined : iso(input.resetsAt);
  const meter = await showMeter(host, input.meter);
  const replayed = await budgetWrite(host, () => appendEvent(host, meter.id, { ...event, type: 'budget_sample', meter: meter.name, unit: meter.unit, amount: used, capacity, resets_at }, input.at === undefined));
  return { operation: event.op, replayed, meter: meter.name };
}

/** Append a spend or compensating entry. Retries reuse an explicit operation ref. */
export async function addSpend(host: BudgetHost, input: { readonly item: string; readonly meter: string; readonly amount: number; readonly source?: string; readonly at?: string; readonly op?: string; readonly run?: string; readonly evidence?: string }, boundary?: SpendBoundary) {
  const event = eventIdentity(input);
  const value = amount(input.amount, -Number.MAX_SAFE_INTEGER);
  const run = guardOptional(input.run, 'run');
  const evidence = guardOptional(input.evidence, 'evidence');
  const meter = await showMeter(host, input.meter);
  const { item } = await itemFor(host, input.item);
  await boundary?.('validated');
  await boundary?.('before_append');
  const replayed = await budgetWrite(host, async () => {
    if (input.op !== undefined) {
      const reservation = (await readEvents(host, item.id, 'budget_reservation')).find(row => row.op === event.op);
      if (reservation && reservation.meter !== meter.name) reject('invalid_input', 'The ref belongs to a reservation on another meter', 'Use the reservation meter or a different --op');
    }
    return appendEvent(host, item.id, { ...event, type: 'budget_spend', meter: meter.name, unit: meter.unit, amount: value, run, evidence }, input.at === undefined);
  });
  await boundary?.('after_append');
  await boundary?.('before_read_back');
  const entries = await readEvents(host, item.id, 'budget_spend');
  return { id: item.id, operation: event.op, replayed, spent: asNumber(sumMeter(entries, meter.name)), line: lineFrom(entries, readCaps(item.budget_caps)) };
}

/** Convert a finite number's decimal spelling to units of 1e-324. */
function decimal(value: number): bigint {
  const [digits, exponent = '0'] = String(value).split('e');
  const [whole, fraction = ''] = digits.split('.');
  return BigInt(whole + fraction) * 10n ** BigInt(DECIMAL_PLACES + Number(exponent) - fraction.length);
}

/** Convert an exact decimal total to the public numeric result. */
function asNumber(value: bigint): number {
  return Number(`${value}e-${DECIMAL_PLACES}`);
}

/** Sum just one meter without mixing units. */
function sumMeter(events: readonly StoredEvent[], meter: string): bigint {
  return events.reduce((sum, event) => event.meter === meter ? sum + decimal(event.amount) : sum, 0n);
}

/** Project a live derived line using the merge-safe ledger and cap fields. */
function lineFrom(events: readonly StoredEvent[], caps: readonly BudgetCap[]): string {
  const meters = new Map<string, bigint>();
  for (const event of events) addTotal(meters, event.meter, decimal(event.amount));
  for (const cap of caps) if (!meters.has(cap.meter)) meters.set(cap.meter, 0n);
  return formatBudgetLine([...meters].sort(([a], [b]) => a.localeCompare(b)).map(([meter, spent]) => {
    const cap = caps.find(entry => entry.meter === meter);
    return { meter, spent: asNumber(spent), limit: cap?.limit ?? null, policy: cap?.policy ?? null };
  }));
}

/** Read the derived context line for one existing item. */
export async function lineFor(host: BudgetHost, id: string): Promise<string> {
  const { item } = await itemFor(host, id);
  return lineFrom(await readEvents(host, item.id, 'budget_spend'), readCaps(item.budget_caps));
}

/** Check the configured native approval policy against a simulated status transition. */
async function requireHoldApproval(host: BudgetHost, id: string, status: string | undefined): Promise<void> {
  const document = parseWorkflowPolicyDocument((await host.client.workflowPolicy('policies')).result);
  const policy = document.policies.find(entry => entry.id === HOLD_APPROVAL);
  const remedy = `Have an authorized reviewer run pm schema policy-approve ${id} --policy ${HOLD_APPROVAL}`;
  if (!policy || policy.rule.kind !== 'approval' || !policy.rule.fields.includes('budget_caps') ||
    policy.subject?.tags?.length !== 1 || policy.subject.tags[0] !== APPROVAL_PREVIEW_TAG ||
    Object.keys(policy.subject).length !== 1) {
    reject('approval_required', 'An enforced hold budget approval policy is required', 'Configure the hold approval policy described in ARCHITECTURE.md');
  }
  const decision = (await host.client.workflowPolicy('policy-check', id, {
    definition: { status: status === 'open' ? 'in_progress' : 'open', tags: [APPROVAL_PREVIEW_TAG] },
  })).result;
  if (!('decisions' in decision) || !decision.decisions.some(entry => entry.policy_id === HOLD_APPROVAL && entry.satisfied)) {
    reject('approval_required', 'A reviewer must approve the current hold budget', remedy);
  }
}

/** Replace the selected cap under the revision of the item that was reviewed. */
async function changeBudget(host: BudgetHost, input: { readonly item: string; readonly meter: string; readonly revision?: string }, cap?: BudgetCap) {
  const meter = (await showMeter(host, input.meter)).name;
  const initial = await itemFor(host, input.item);
  return budgetWrite(host, async () => {
    const revision = await host.client.readItemRevision(initial.item.id);
    const { item } = await itemFor(host, initial.item.id);
    const current = readCaps(item.budget_caps);
    const previous = current.find(entry => entry.meter === meter);
    const loosens = previous?.policy === 'hold' && (cap?.policy !== 'hold' || cap.limit > previous.limit);
    if (loosens) await requireHoldApproval(host, item.id, item.status);
    const caps = current.filter(entry => entry.meter !== meter);
    const next = cap ? { ...cap, meter } : null;
    if (next) caps.push(next);
    const value = { entries: caps, generation: randomUUID() };
    const fields = { budgetCaps: value, message: 'Update budget caps' };
    await host.client.withExpectedItemRevisions([{ id: item.id, itemHash: input.revision ?? revision.item_hash }], () => host.client.update(item.id, fields));
    return { id: item.id, meter, cap: next, cap_count: caps.length, approved: loosens };
  });
}

/** Set a cap that warns or holds estimated launches. */
export async function setBudget(host: BudgetHost, input: { readonly item: string; readonly meter: string; readonly limit: number; readonly policy: string; readonly revision?: string }) {
  if (!isPolicy(input.policy)) reject('invalid_input', 'Budget policy must be warn or hold', 'Pass --policy warn or --policy hold');
  return changeBudget(host, input, { meter: input.meter, limit: amount(input.limit), policy: input.policy });
}

/** Remove one cap, subject to the same hold approval policy. */
export async function clearBudget(host: BudgetHost, input: { readonly item: string; readonly meter: string; readonly revision?: string }) {
  return changeBudget(host, input);
}

/** Choose a reset interval containing now from the observed reset or configured anchor. */
function resolveWindow(meter: MeterRecord, events: readonly StoredEvent[], now: string) {
  const span = periodMs(meter.period);
  const latest = events.filter(event => event.at <= now && event.resets_at).sort((a, b) => b.at.localeCompare(a.at))[0];
  const anchor = latest?.resets_at || meter.reset;
  if (!anchor || span === 0) return { start: now, end: now };
  const time = Date.parse(now);
  const reset = Date.parse(anchor);
  const end = reset + (Math.floor((time - reset) / span) + 1) * span;
  return { start: new Date(end - span).toISOString(), end: new Date(end).toISOString() };
}

/** Project a single meter from its bounded sample ledger. */
export async function forecastStored(host: BudgetHost, input: { readonly meter: string; readonly now?: string; readonly sessions?: number; readonly extraUsed?: number }): Promise<ForecastResult> {
  const meter = await showMeter(host, input.meter);
  const { items } = await corpus(host);
  const now = Date.now();
  const reserved = items.flatMap(item => openReservations(item, now));
  const extra = input.extraUsed ?? 0;
  const extraUsed = extra < 0 ? extra : extra + asNumber(sumMeter(reserved, meter.name));
  return forecastAt(host, meter, { ...input, extraUsed });
}

/** Project with the estimate and reservations from the caller's snapshot. */
async function forecastAt(host: BudgetHost, meter: MeterRecord, input: { readonly now?: string; readonly sessions?: number; readonly extraUsed?: number }): Promise<ForecastResult> {
  const now = iso(input.now ?? new Date().toISOString());
  const sessions = sessionCount(input.sessions);
  const events = await readEvents(host, meter.id, 'budget_sample');
  const window = resolveWindow(meter, events, now);
  const samples = events.map(event => ({ at: event.at, used: event.amount, capacity: event.capacity }));
  return forecastMeter({ samples, now, window, margin: meter.margin, capacity: meter.unit === 'percent' ? 100 : undefined, sessions, extra_used: input.extraUsed });
}

/** Normalize the requested session headroom. */
function sessionCount(value = 0): number {
  if (!Number.isSafeInteger(value) || value < 0) reject('invalid_input', 'Sessions must be a non-negative integer', 'Pass --sessions 1');
  return value;
}

/** Filter the certified snapshot using the host's string filter parser. */
function selectTag(items: ItemMetadata[], tag: string | undefined): ItemMetadata[] {
  if (tag === undefined) return items;
  const tags = parseStringFilterSet(tag.toLowerCase(), { label: 'tag' });
  return items.filter(item => item.tags?.some(value => tags?.has(value.toLowerCase())));
}

/** Restrict explicit item or epic scope to one canonical tracker identity. */
async function scopeRoot(host: BudgetHost, input: { readonly item?: string; readonly epic?: string; readonly tag?: string }) {
  if ([input.item, input.epic, input.tag].filter(value => value !== undefined).length > 1) reject('invalid_input', 'Choose one status scope', 'Pass an item, --epic, or --tag');
  const id = input.item ?? input.epic;
  if (!id) return undefined;
  const { item } = await itemFor(host, id);
  if (input.epic && item.type !== 'Epic') reject('invalid_input', 'The requested item is not an Epic', 'Pass an Epic id to --epic');
  return item.id;
}

/** Get exact per-meter spend, local caps and leading contributors for a scope. */
export async function statusOf(host: BudgetHost, input: { readonly item?: string; readonly epic?: string; readonly tag?: string; readonly limit: number }) {
  const limit = rowLimit(input.limit);
  const root = await scopeRoot(host, input);
  const { items } = await corpus(host);
  const ids = root ? new Set([root, ...relatives(graphFor(items), root, 'down')]) : undefined;
  const scope = selectTag(items, input.tag).filter(item => ids?.has(item.id) ?? item.type !== METER_TYPE);
  const now = Date.now();
  const reservations = scope.flatMap(item => openReservations(item, now).map(event => reservationRow(item.id, event)));
  const direct = new Map<string, bigint>();
  const totals = new Map<string, bigint>();
  const contributors: { id: string; meter: string; amount: number }[] = [];
  for (const item of scope) {
    const aggregates = new Map<string, bigint>();
    for (const event of eventsFrom(item.notes ?? [], 'budget_spend')) addTotal(aggregates, event.meter, decimal(event.amount));
    for (const [meter, value] of aggregates) {
      addTotal(totals, meter, value);
      if (item.id === root) addTotal(direct, meter, value);
      contributors.push({ id: item.id, meter, amount: asNumber(value) });
    }
  }
  const caps = readCaps(items.find(item => item.id === root)?.budget_caps);
  const rows = [...new Set([...totals.keys(), ...caps.map(cap => cap.meter)])].sort().map(meter => {
    const cap = caps.find(entry => entry.meter === meter);
    return { meter, spent: asNumber(totals.get(meter) ?? 0n), direct: asNumber(direct.get(meter) ?? 0n), limit: cap?.limit ?? null, policy: cap?.policy ?? null };
  });
  const top = [...totals.keys()].sort().flatMap(meter => contributors.filter(row => row.meter === meter)
    .sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id)).slice(0, limit));
  return { rows: rows.slice(0, limit), top: top.slice(0, limit), reservations: reservations.slice(0, limit),
    omitted: Math.max(0, rows.length - limit) + contributors.length - Math.min(top.length, limit) + Math.max(0, reservations.length - limit) };
}

/** Add a measured amount to a keyed total. */
function addTotal(totals: Map<string, bigint>, key: string, value: bigint): void {
  totals.set(key, (totals.get(key) ?? 0n) + value);
}

/** Return still-live holds from a single item's native notes. */
function openReservations(item: ItemMetadata, now: number): StoredEvent[] {
  const notes = item.notes ?? [];
  const reservations = eventsFrom(notes, 'budget_reservation');
  if (!reservations.length) return reservations;
  const settled = new Set([...eventsFrom(notes, 'budget_spend'), ...eventsFrom(notes, 'budget_release')].map(entry => entry.op));
  return reservations.filter(entry => Date.parse(entry.expires_at!) > now && !settled.has(entry.op));
}

/** Render the durable hold coordinates. */
function reservationRow(id: string, event: BudgetEvent) {
  return { id, ref: event.op, meter: event.meter, amount: event.amount, expires_at: event.expires_at };
}

/** Input to a read-only gate or a gate that commits a launch hold. */
export interface GateInput {
  readonly item: string;
  readonly meter: string;
  readonly estimate: number;
  readonly now?: string;
  readonly sessions?: number;
  readonly reserve?: string;
  readonly ttl?: number;
}

/** An admission receipt, with a durable reservation when requested. */
export interface GateResult {
  readonly admit: boolean;
  readonly checks: { id: string; spent: number; reserved?: number; limit: number; policy: BudgetCap['policy']; exceeded: boolean }[];
  readonly forecast?: ForecastResult;
  readonly reservation?: ReturnType<typeof reservationRow>;
  readonly replayed?: boolean;
}

/** Evaluate admission, optionally reserving the estimate in the same step. */
export async function gateStored(host: BudgetHost, input: GateInput): Promise<GateResult> {
  if (input.reserve === undefined) {
    if (input.ttl !== undefined) reject('invalid_input', 'A TTL needs a reservation ref', 'Pass --reserve REF or omit --ttl');
    return evaluateGate(host, input);
  }
  if (input.now !== undefined) reject('invalid_input', 'A reservation uses the current time', 'Omit --now when reserving');
  const op = identifier(input.reserve, 'reservation');
  const ttl = input.ttl ?? 900;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86_400) reject('invalid_input', 'TTL must be 1 to 86400 whole seconds', 'Pass --ttl 900');
  const sessions = sessionCount(input.sessions);
  return budgetWrite(host, () => evaluateGate(host, input, { op, ttl, sessions }));
}

/** Check a single workspace snapshot before appending a hold to its launch item. */
async function evaluateGate(host: BudgetHost, input: GateInput, hold?: { readonly op: string; readonly ttl: number; readonly sessions: number }): Promise<GateResult> {
  const estimate = amount(input.estimate);
  const meter = await showMeter(host, input.meter);
  const { item } = await itemFor(host, input.item);
  const revision = hold && await host.client.readItemRevision(item.id);
  const { items, settings } = await corpus(host);
  const byId = new Map(items.map(row => [row.id, row]));
  const target = requireFound(byId.get(item.id), 'The launch item was removed during admission', 'Pass an existing item id');
  if (isTerminalStatus(target.status, resolveRuntimeStatusRegistry(settings.schema))) {
    reject('item_terminal', 'This item is closed or canceled', 'Choose an open item or reopen this one before launching work');
  }
  const now = Date.now();
  const reservations = items.flatMap(row => openReservations(row, now).map(event => ({ id: row.id, event })));
  if (hold) {
    const notes = target.notes ?? [];
    const previous = eventsFrom(notes, 'budget_reservation').find(entry => entry.op === hold.op);
    if (previous) {
      if (previous.meter !== meter.name || previous.amount !== estimate || previous.sessions !== hold.sessions ||
        Date.parse(previous.expires_at!) - Date.parse(previous.at) !== hold.ttl * 1000) {
        reject('invalid_input', 'Reservation ref already has different inputs', 'Replay the original request or use a new ref');
      }
      if (!reservations.some(entry => entry.id === item.id && entry.event.op === hold.op)) {
        reject('invalid_input', 'That reservation is no longer open', 'Use a new reservation ref');
      }
      return { admit: true, checks: [], reservation: reservationRow(item.id, previous), replayed: true };
    }
    if (eventsFrom(notes, 'budget_spend').some(entry => entry.op === hold.op)) {
      reject('invalid_input', 'The ref already records a spend', 'Use a new reservation ref');
    }
  }
  const graph = graphFor(items);
  const checks = [];
  for (const id of [item.id, ...relatives(graph, item.id, 'up')]) {
    const cap = readCaps(byId.get(id)?.budget_caps).find(entry => entry.meter === meter.name);
    if (!cap) continue;
    const scope = new Set([id, ...relatives(graph, id, 'down')]);
    const spend = [...scope].reduce((sum, child) =>
      sum + sumMeter(eventsFrom(byId.get(child)?.notes ?? [], 'budget_spend'), meter.name), 0n);
    const reserved = sumMeter(reservations.filter(entry => scope.has(entry.id)).map(entry => entry.event), meter.name);
    checks.push({ id, spent: asNumber(spend), ...(reserved === 0n ? {} : { reserved: asNumber(reserved) }),
      limit: cap.limit, policy: cap.policy, exceeded: spend + reserved + decimal(estimate) > decimal(cap.limit) });
  }
  if (checks.some(check => check.exceeded && check.policy === 'hold')) reject('budget_exceeded', 'The estimate exceeds an applicable hold cap', 'Reduce the estimate or get a hold budget approval');
  const result = { admit: true, checks };
  const admission = meter.period === 'none' ? result : {
    ...result,
    forecast: requireForecast(meter, await forecastAt(host, meter, {
      ...input, extraUsed: asNumber(decimal(estimate) + sumMeter(reservations.map(entry => entry.event), meter.name)),
    })),
  };
  if (!hold) return admission;
  const at = Date.now();
  const event: BudgetEvent = { type: 'budget_reservation', op: hold.op, meter: meter.name, unit: meter.unit, amount: estimate,
    at: new Date(at).toISOString(), expires_at: new Date(at + hold.ttl * 1000).toISOString(), sessions: hold.sessions, source: 'gate' };
  await appendEvent(host, item.id, event, false, revision!.item_hash);
  return { ...admission, reservation: reservationRow(item.id, event), replayed: false };
}

/** Require a usable forecast that can admit the estimate. */
function requireForecast(meter: MeterRecord, forecast: ForecastResult): ForecastResult {
  if (forecast.reason === 'missing_capacity') reject('forecast_unsampled', 'This meter has no capacity for the current window', 'Record a sample with pm budget sample and pass --capacity in the meter unit');
  if (!forecast.sampled) reject('forecast_unsampled', 'No usable forecast exists for this meter', 'Record a sample and configure a reset anchor');
  if (forecast.verdict === 'over' || !forecast.sessions_admitted) {
    if (!forecast.budget_line_ok) reject('window_over_forecast', 'The estimate puts use above the budget line for this point in the window', 'Wait for reset or for a slower reading, reduce the estimate, or select another meter');
    if (!forecast.sessions_admitted) reject('window_over_forecast', `Only ${forecast.sessions_fit} more launch${forecast.sessions_fit === 1 ? '' : 'es'} of the last burst size fit${forecast.sessions_fit === 1 ? 's' : ''} before reset`, 'Wait for reset or reduce --sessions');
    reject('window_over_forecast', `Use is projected to reach ${Math.ceil(forecast.projected)} of ${forecast.capacity} ${meter.unit} before reset`, 'Wait for the next reading or reset, reduce the estimate, or select another meter');
  }
  return forecast;
}

/** Release a hold without recording spend. Releasing it again is safe. */
export async function releaseReservation(host: BudgetHost, input: { readonly item: string; readonly meter: string; readonly reserve: string }) {
  const op = identifier(input.reserve, 'reservation');
  const meter = identifier(input.meter, 'meter');
  return budgetWrite(host, async () => {
    const { item } = await itemFor(host, input.item);
    const reservation = requireFound((await readEvents(host, item.id, 'budget_reservation')).find(entry => entry.op === op && entry.meter === meter),
      'Reservation was not found on that item and meter', 'Check pm budget status for open reservations');
    const event: BudgetEvent = { type: 'budget_release', op, meter, unit: reservation.unit, amount: 0, at: new Date().toISOString(), source: 'release' };
    const replayed = await appendEvent(host, item.id, event, true);
    return { ...reservationRow(item.id, reservation), released: true, replayed };
  });
}

/** Supported group dimensions for spend reports. */
export const REPORT_GROUPS = ['item', 'epic', 'tag', 'author', 'meter'] as const;

/** Build a bounded grouped report from the complete corpus, retaining meter units. */
export async function reportStored(host: BudgetHost, input: { readonly since?: string; readonly by: string; readonly limit: number; readonly tag?: string; readonly author?: string; readonly meter?: string }) {
  const limit = rowLimit(input.limit);
  const since = input.since === undefined ? '' : iso(input.since);
  const requestedMeter = input.meter === undefined ? undefined : identifier(input.meter, 'meter');
  if (!REPORT_GROUPS.some(group => group === input.by)) reject('invalid_input', 'Unknown report dimension', 'Use --by item, epic, tag, author or meter');
  const { items } = await corpus(host);
  if (requestedMeter && !items.some(item => item.type === METER_TYPE && item.title === requestedMeter) &&
    !items.some(item => eventsFrom(item.notes ?? [], 'budget_spend').some(event => event.meter === requestedMeter))) {
    reject('not_found', 'Meter was not found in definitions or recorded spend', 'Check the meter name with pm budget meter list');
  }
  const graph = graphFor(items);
  const epics = new Set(items.filter(item => item.type === 'Epic').map(item => item.id));
  const totals = new Map<string, { key: string; meter: string; unit: MeterUnit; amount: bigint }>();
  for (const item of selectTag(items, input.tag)) {
    const events = eventsFrom(item.notes ?? [], 'budget_spend');
    if (!events.length) continue;
    const epic = input.by === 'epic' ? [item.id, ...relatives(graph, item.id, 'up')].find(id => epics.has(id)) : undefined;
    for (const event of events) {
      if (event.at < since || (requestedMeter && event.meter !== requestedMeter) || (input.author && event.author !== input.author)) continue;
      const keys = input.by === 'tag' ? (item.tags?.length ? item.tags : ['untagged']) : [
        input.by === 'author' ? event.author : input.by === 'meter' ? event.meter : input.by === 'epic' ? epic ?? 'unassigned' : item.id,
      ];
      for (const key of keys) {
        const id = JSON.stringify([event.meter, key]);
        totals.set(id, { key, meter: event.meter, unit: event.unit, amount: (totals.get(id)?.amount ?? 0n) + decimal(event.amount) });
      }
    }
  }
  const rows = [...totals.values()].sort((a, b) => a.meter.localeCompare(b.meter) || Math.sign(Number(b.amount - a.amount)) || a.key.localeCompare(b.key));
  return { rows: rows.slice(0, limit).map(row => ({ ...row, amount: asNumber(row.amount) })), omitted: Math.max(0, rows.length - limit) };
}

/** Prepare an inert budget context line from a native item's note collection. */
export function lineFromNotes(notes: NonNullable<ItemMetadata['notes']>, caps: unknown): string {
  return lineFrom(eventsFrom(notes, 'budget_spend'), readCaps(caps));
}
