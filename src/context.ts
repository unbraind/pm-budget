import type { BeforeCommandHookContext, CommandOverrideContext, ExtensionApi } from '@unbrained/pm-cli/sdk/authoring';
import { runContext, type ContextOptions } from '@unbrained/pm-cli/sdk/query';
import { locateItem, readLocatedItem, readSettings, resolveItemTypeRegistry } from '@unbrained/pm-cli/sdk/runtime';
import { renderResult } from './output.ts';
import { lineFromNotes } from './store.ts';

/** Accept only actual object rows from the host command projection. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Match point and focus projection without touching body, agenda or history fields. */
function focusRows(result: Record<string, unknown>, command: string): unknown[] {
  return command === 'get' ? [result.item]
    : ['high_level', 'low_level', 'blocked_fallback'].flatMap(key => Array.isArray(result[key]) ? result[key] : []);
}

/** Use the same host scope across the before hook and synchronous override. */
function contextKey(context: BeforeCommandHookContext): string {
  return JSON.stringify([context.pm_root, context.command, context.args]);
}

/** Attach only lines that fit within the selected native output budget. */
function addLines(context: CommandOverrideContext, lines: ReadonlyMap<string, string>): unknown {
  if (!record(context.result)) return context.result;
  const result = structuredClone(context.result);
  const format = context.global?.json ? 'json' : 'toon';
  const filterBudget = record(result.filters) ? result.filters.token_budget : undefined;
  const outputBudget = context.global?.outputBudget;
  const limit = outputBudget === 'unbounded' ? Number.POSITIVE_INFINITY
    : Number(outputBudget ?? filterBudget ?? 1600);
  let omitted = 0;
  let attached = 0;
  for (const item of focusRows(result, context.command)) {
    if (!record(item) || typeof item.id !== 'string') continue;
    const line = lines.get(item.id);
    if (!line) continue;
    item.budget_line = line;
    if (Buffer.byteLength(renderResult(result, format)) > limit * 4) {
      delete item.budget_line;
      omitted += 1;
    } else attached += 1;
  }
  if (omitted) {
    result.budget_omissions = { count: omitted, restore_with: 'pm budget status <item>' };
    if (Buffer.byteLength(renderResult(result, format)) > limit * 4) delete result.budget_omissions;
  }
  return attached || result.budget_omissions ? result : context.result;
}

/** Read the bounded selection before the synchronous host output override. */
async function prepare(context: BeforeCommandHookContext): Promise<Map<string, string>> {
  const { pm_root, command, options, args, global } = context;
  const lines = new Map<string, string>();
  if (options?.at !== undefined || options?.fields !== undefined) return lines;
  const settings = await readSettings(pm_root);
  const registry = resolveItemTypeRegistry(settings);
  let ids = args.slice(0, 1);
  if (command === 'context') {
    const limit = options?.limit;
    const selection = await runContext({
      ...options, ...(typeof limit === 'string' ? { limit: String(Math.min(Number(limit), 100)) } : {}),
    } as ContextOptions, { ...global, path: pm_root });
    ids = [...selection.high_level, ...selection.low_level, ...selection.blocked_fallback].slice(0, 100).map(row => row.id);
  }
  for (const id of new Set(ids)) {
    const located = await locateItem(pm_root, id, settings.id_prefix, settings.item_format, registry.type_to_folder);
    if (!located) continue;
    const { document } = await readLocatedItem(located, { schema: settings.schema });
    const line = lineFromNotes(document.metadata.notes ?? [], document.metadata.budget_caps);
    if (line) lines.set(document.metadata.id, line);
  }
  return lines;
}

/** Register a read-only context companion using native hook and override surfaces. */
export function registerBudgetContext(api: ExtensionApi): void {
  const prepared = new Map<string, Map<string, string>>();
  api.hooks.beforeCommand(async context => {
    if (context.command !== 'context' && context.command !== 'get') return;
    if (prepared.size >= 32) prepared.clear();
    prepared.set(contextKey(context), await prepare(context));
  });
  for (const command of ['context', 'get']) api.registerCommand(command, context => {
    const key = contextKey(context);
    const lines = prepared.get(key);
    prepared.delete(key);
    return lines?.size ? addLines(context, lines) : context.result;
  });
}
