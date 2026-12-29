import { EXIT_CODE, createPmCliExpectedError } from '@unbrained/pm-cli/sdk/core';

/** Stable refusal codes this package emits. */
export const REFUSAL_CODES = [
  'invalid_input',
  'not_found',
  'item_terminal',
  'privacy_refused',
  'forecast_unsampled',
  'forecast_window',
  'budget_exceeded',
  'window_over_forecast',
  'approval_required',
  'corpus_incomplete',
  'duplicate_meter',
  'invalid_record',
  'output_budget',
] as const;

/** One stable refusal code. */
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/**
 * Stop a command with a typed refusal and a remedy the caller can run.
 *
 * @param code - Stable machine code.
 * @param message - Short problem statement. Never includes private text.
 * @param exitCode - Process exit category.
 * @param remedy - One next step that fixes the refusal.
 * @returns Never returns.
 */
export function refuse(code: RefusalCode, message: string, exitCode: number, remedy: string): never {
  throw createPmCliExpectedError(message, {
    exitCode,
    context: { code, nextSteps: [remedy], changed: false, ...(code === 'privacy_refused' ? {
      recovery: { attempted_command: 'pm budget <redacted>', normalized_args: ['budget', '<redacted>'] },
    } : {}) },
  });
}

/**
 * Map a refusal code to the process exit category the CLI uses.
 *
 * @param code - Stable refusal code.
 * @returns Host exit code.
 */
export function exitCodeFor(code: RefusalCode): number {
  if (code === 'not_found') return EXIT_CODE.NOT_FOUND;
  if (code === 'budget_exceeded' || code === 'window_over_forecast') return EXIT_CODE.CONFLICT;
  if (code === 'corpus_incomplete') return EXIT_CODE.GENERIC_FAILURE;
  return EXIT_CODE.USAGE;
}

/**
 * Read the stable code from an unknown thrown value.
 *
 * @param error - Caught value.
 * @returns The code, or undefined when the value is not a typed refusal.
 */
export function refusalCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * True when a host error means the item id is absent.
 *
 * @param error - Caught client error.
 * @returns Whether the item was not found.
 */
export function isMissingItem(error: unknown): boolean {
  return refusalCode(error) === 'item_not_found' || (typeof error === 'object' && error !== null && 'exitCode' in error && error.exitCode === EXIT_CODE.NOT_FOUND && refusalCode(error) !== 'privacy_refused');
}

/** Refuse using the common transport exit mapping. */
export function reject(code: RefusalCode, message: string, remedy: string): never {
  return refuse(code, message, exitCodeFor(code), remedy);
}
