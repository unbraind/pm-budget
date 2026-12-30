import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { defineCommand, resolveExtensionFlagOptionKey, type CommandHandlerContext, type ExtensionApi } from '@unbrained/pm-cli/sdk/authoring';
import { resolveExtensionFlagValueContract, type FlagDefinition } from '@unbrained/pm-cli/sdk/contracts';
import { parseImport, type ImportSource } from './adapters.ts';
import { registerBudgetContext } from './context.ts';
import { reject } from './errors.ts';
import { meterType, addMeter, addSpend, amount, clearBudget, forecastStored, gateStored, hostFrom, iso, listMeters, recordSample, releaseReservation, reportStored, rowLimit, setBudget, showMeter, statusOf, type BudgetHost } from './store.ts';

const INPUT_LIMIT = 256 * 1024;

/** Read at most 256 KiB from one regular file or stdin as strict UTF-8. */
async function importText(file: string): Promise<string> {
  const descriptor = file === '-' ? undefined : await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(() =>
    reject('invalid_input', 'Import input could not be opened', 'Pass a readable file or - for stdin'));
  try {
    if (descriptor && !(await descriptor.stat()).isFile()) reject('invalid_input', 'Import requires a regular file', 'Pass a regular file or - for stdin');
    const stream = descriptor?.createReadStream({ autoClose: false }) ?? process.stdin;
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk);
      length += bytes.length;
      if (length > INPUT_LIMIT) reject('invalid_input', 'Import input exceeds 256 KiB', 'Pass a single quota reading');
      chunks.push(bytes);
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
    catch { return reject('invalid_input', 'Import input is not UTF-8', 'Pass UTF-8 adapter output'); }
  } finally { await descriptor?.close(); }
}

/** Parse first, then append deterministically keyed samples to each adapter's meter. */
export async function importReadings(host: BudgetHost, input: { readonly from: ImportSource; readonly text: string; readonly at?: string }) {
  const at = iso(input.at ?? new Date().toISOString());
  if (Buffer.byteLength(input.text) > INPUT_LIMIT) reject('invalid_input', 'Import input exceeds 256 KiB', 'Pass a single quota reading');
  const parsed = parseImport(input.from, input.text, at).map(row => ({
    ...row, used: amount(row.used), capacity: row.capacity === undefined ? undefined : amount(row.capacity, Number.MIN_VALUE),
    resetsAt: row.resets_at === undefined ? undefined : iso(row.resets_at),
  }));
  const meters = new Map((await listMeters(host)).map(meter => [meter.name, meter]));
  for (const reading of parsed) {
    const meter = meters.get(reading.meter);
    if (meter && (meter.unit !== reading.unit || meter.period !== reading.period)) {
      reject('duplicate_meter', 'An existing meter has a different adapter definition', 'Use the adapter meter unit and period');
    }
  }
  const samples = [];
  for (const row of parsed) {
    if (!meters.has(row.meter)) await addMeter(host, { name: row.meter, unit: row.unit, period: row.period });
    const op = createHash('sha256').update(JSON.stringify([input.from, at, row])).digest('hex');
    samples.push(await recordSample(host, { ...row, at, op, source: input.from }));
  }
  return { samples };
}

/** Define a scalar option used by both CLI and MCP. */
function flag(name: string, value_type: 'string' | 'number', description: string, required = false): FlagDefinition {
  return { long: `--${name}`, value_type, value_name: 'value', description, required, ...(value_type === 'number' ? { value_validation: 'strict' } : {}) };
}

/** Define a positional argument used by both CLI and MCP. */
function arg(name: string, required = true) {
  return { name, required, description: name === 'file' ? 'Input file or -' : 'Tracker identity' };
}

const meter = flag('meter', 'string', 'Configured meter name', true);
const limit = flag('limit', 'number', 'Maximum result rows');
const at = flag('at', 'string', 'ISO timestamp');
const source = flag('source', 'string', 'Provenance label');
const op = flag('op', 'string', 'Append operation ref for retry');
const revision = flag('revision', 'string', 'Expected item hash');
const now = flag('now', 'string', 'ISO evaluation time');
const sessions = flag('sessions', 'number', 'Number of additional sessions');
const tag = flag('tag', 'string', 'Filter by tracker tag');
const reserve = flag('reserve', 'string', 'Launch reservation ref');

const definitions = {
  'meter add': {
    description: 'Define a meter', args: [arg('name')], flags: [flag('unit', 'string', 'percent, tokens, minutes or usd', true), flag('period', 'string', 'session, day, week, month or none', true), flag('reset', 'string', 'ISO reset anchor'), flag('margin', 'number', 'Margin share, default 0.04')],
    example: 'pm budget meter add codex-weekly --unit percent --period week --reset 2026-12-19T00:00:00Z',
  },
  'meter list': { description: 'List configured meters', args: [], flags: [limit], rows: ['rows'], example: 'pm budget meter list' },
  'meter show': { description: 'Read one meter definition', args: [arg('name')], flags: [], rows: [], example: 'pm budget meter show codex-weekly' },
  sample: {
    description: 'Append a quota sample', args: [arg('meter')], flags: [flag('used', 'number', 'Cumulative used amount', true), flag('capacity', 'number', 'Capacity in meter units'), at, source, op, flag('resets-at', 'string', 'Observed reset instant')],
    example: 'pm budget sample codex-weekly --used 34 --capacity 100 --op quota-reading-1',
  },
  spend: {
    description: 'Append an item spend or compensating entry', args: [arg('item')], flags: [meter, flag('amount', 'number', 'Signed amount in meter units', true), at, source, op, flag('run', 'string', 'Portable run ref'), flag('evidence', 'string', 'Public evidence pointer')],
    example: 'pm budget spend work-1 --meter codex-weekly --amount 2 --run run-1 --op run-1-cost',
  },
  set: {
    description: 'Set a warn or hold cap', args: [arg('item')], flags: [meter, flag('limit', 'number', 'Non-negative cap', true), flag('policy', 'string', 'warn or hold', true), revision],
    example: 'pm budget set work-1 --meter codex-weekly --limit 12 --policy hold',
  },
  clear: { description: 'Clear a cap', args: [arg('item')], flags: [meter, revision], example: 'pm budget clear work-1 --meter codex-weekly' },
  status: {
    description: 'Read spend, caps and open reservations', args: [arg('item', false)], flags: [flag('epic', 'string', 'Scope to an Epic'), tag, limit], rows: ['rows', 'top', 'reservations'],
    example: 'pm budget status --epic work-1',
  },
  forecast: { description: 'Project a quota window to reset', args: [arg('meter')], flags: [sessions, now], rows: [], example: 'pm budget forecast codex-weekly --sessions 2' },
  gate: {
    description: 'Admit or refuse a launch and optionally reserve its estimate', args: [arg('item')],
    flags: [meter, flag('estimate', 'number', 'Expected use in meter units', true), now, sessions, reserve, flag('ttl', 'number', 'Reservation lifetime in seconds, default 900')],
    example: 'pm budget gate work-1 --meter codex-weekly --estimate 2',
  },
  release: { description: 'Release a launch reservation without recording spend', args: [arg('item')], flags: [meter, flag('reserve', 'string', 'Launch reservation ref', true)],
    example: 'pm budget release work-1 --meter codex-weekly --reserve launch-1' },
  import: {
    description: 'Import one quota snapshot from disk or stdin', args: [arg('file')], flags: [flag('from', 'string', 'codexbar, claude-statusline or gh-actions-usage', true), at],
    example: 'pm budget import --from codexbar quota.txt',
  },
  report: {
    description: 'Report spend grouped by item, epic, tag, author or meter', args: [], flags: [flag('since', 'string', 'Include entries at or after this ISO instant'), flag('by', 'string', 'Grouping dimension', true), limit, tag, flag('spend-author', 'string', 'Filter by spend author'), flag('meter', 'string', 'Filter by meter')], rows: ['rows'],
    example: 'pm budget report --since 2026-12-01T00:00:00Z --by item --limit 10',
  },
} as const;

/** Registered command leaf name within pm budget. */
export type BudgetCommand = keyof typeof definitions;

/** Strict JSON Schema input projection from the registered SDK grammar. */
export function budgetCommandSchema(command: BudgetCommand) {
  const { args, flags } = definitions[command];
  const properties = Object.fromEntries([...args.map(entry => [entry.name, { type: 'string', description: entry.description }]),
    ...flags.map(entry => [
      resolveExtensionFlagOptionKey(entry) as string,
      { type: resolveExtensionFlagValueContract(entry).value_type, description: entry.description },
    ])]);
  const required = [...args.filter(entry => entry.required).map(entry => entry.name),
    ...flags.filter(entry => entry.required).map(entry => resolveExtensionFlagOptionKey(entry) as string)];
  return { type: 'object', additionalProperties: false, properties, required };
}

/** Validate untrusted transport inputs before domain execution. */
function validate(command: BudgetCommand, input: Readonly<Record<string, unknown>>): void {
  const schema = budgetCommandSchema(command);
  for (const key of schema.required) if (!Object.hasOwn(input, key)) reject('invalid_input', 'A required argument or option is missing', definitions[command].example);
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(schema.properties, key) || typeof value !== schema.properties[key].type ||
      (typeof value === 'string' && !value.trim()) || (typeof value === 'number' && !Number.isFinite(value))) {
      reject('invalid_input', 'An argument or option has an unsupported value', definitions[command].example);
    }
  }
}

/** Shared native and MCP action execution with strict input validation. */
export async function executeBudgetCommand(host: BudgetHost, command: BudgetCommand, input: Readonly<Record<string, unknown>>) {
  validate(command, input);
  /** Read a validated scalar string. */
  const text = (key: string) => input[key] as string;
  /** Read an optional validated scalar string. */
  const optional = (key: string) => input[key] as string | undefined;
  /** Read a validated scalar number. */
  const number = (key: string) => input[key] as number;
  /** Read an optional validated scalar number. */
  const optionalNumber = (key: string) => input[key] as number | undefined;
  const item = text('item');
  const selectedMeter = text('meter');
  const cap = { item, meter: selectedMeter, revision: optional('revision') };
  const time = { now: optional('now'), sessions: optionalNumber('sessions') };
  const reading = { meter: selectedMeter, at: optional('at'), op: optional('op'), source: optional('source') };
  const maxRows = () => rowLimit(optionalNumber('limit') ?? 20);
  switch (command) {
    case 'meter add': return addMeter(host, { name: text('name'), unit: text('unit'), period: text('period'), reset: optional('reset'), margin: optionalNumber('margin') });
    case 'meter list': {
      const max = maxRows();
      const meters = await listMeters(host);
      return paginate({ rows: meters.slice(0, max), omitted: Math.max(0, meters.length - max) });
    }
    case 'meter show': return showMeter(host, text('name'));
    case 'sample': return recordSample(host, { ...reading, used: number('used'), capacity: optionalNumber('capacity'), resetsAt: optional('resetsAt') });
    case 'spend': return addSpend(host, { ...reading, item, amount: number('amount'), run: optional('run'), evidence: optional('evidence') });
    case 'set': return setBudget(host, { ...cap, limit: number('limit'), policy: text('policy') });
    case 'clear': return clearBudget(host, cap);
    case 'status': return paginate(await statusOf(host, { item: optional('item'), epic: optional('epic'), tag: optional('tag'), limit: maxRows() }));
    case 'forecast': return forecastStored(host, { meter: selectedMeter, ...time });
    case 'gate': return gateStored(host, { item, meter: selectedMeter, estimate: number('estimate'), ...time, reserve: optional('reserve'), ttl: optionalNumber('ttl') });
    case 'release': return releaseReservation(host, { item, meter: selectedMeter, reserve: text('reserve') });
    case 'import': {
      const from = text('from');
      if (from !== 'codexbar' && from !== 'claude-statusline' && from !== 'gh-actions-usage') {
        reject('invalid_input', 'Unknown import source', 'Use codexbar, claude-statusline or gh-actions-usage');
      }
      return importReadings(host, { from, text: await importText(text('file')), at: optional('at') });
    }
    case 'report': return paginate(await reportStored(host, { since: optional('since'), by: text('by'), tag: optional('tag'), author: optional('spendAuthor'), meter: optional('meter'), limit: maxRows() }));
  }
}

/** Preserve package row truncation alongside the host's output-fit receipt. */
function paginate<T extends { omitted: number }>(result: T) {
  const { omitted, ...data } = result;
  return { ...data, completeness: { source: 'complete', rows_omitted: omitted, ...(omitted ? { restore_with: '--limit N' } : {}) } };
}

/** Translate positional arguments and strict host options to a single input object. */
export async function runBudgetCommand(command: BudgetCommand, context: CommandHandlerContext) {
  const client = context.sdk?.client;
  if (!client) reject('invalid_input', 'The extension host did not provide an SDK client', 'Upgrade to the supported pm CLI version');
  const definition = definitions[command];
  const input = { ...context.options };
  for (const [index, value] of context.args.entries()) {
    const entry = definition.args[index];
    if (!entry || Object.hasOwn(input, entry.name)) reject('invalid_input', 'An extra argument or duplicate option was supplied', definition.example);
    input[entry.name] = value;
  }
  return executeBudgetCommand(hostFrom(client, context.pm_root, context.global.author ?? 'unknown'), command, input);
}

/** Register schema, command help, MCP routing and the context contribution. */
export function registerBudget(api: ExtensionApi): void {
  api.registerItemTypes([meterType]);
  registerBudgetContext(api);
  for (const command of Object.keys(definitions) as BudgetCommand[]) {
    const definition = definitions[command];
    api.registerCommand(defineCommand({
      name: `budget ${command}`, description: definition.description, examples: [definition.example],
      flags: [...definition.flags], arguments: [...definition.args],
      ...('rows' in definition ? { read_output: { row_keys: definition.rows } } : {}),
      run: context => runBudgetCommand(command, context),
    }));
  }
}
