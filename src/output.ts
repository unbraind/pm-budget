import { encodeToon } from '@unbrained/pm-cli/sdk/testing';

/**
 * Render a command result with the host TOON codec or JSON.
 *
 * @param value - Structured result.
 * @param format - toon or json.
 * @returns Rendered text without a requirement that the caller add a newline.
 */
export function renderResult(value: unknown, format: 'toon' | 'json'): string {
  if (format === 'json') return JSON.stringify(value);
  return encodeToon(value);
}
