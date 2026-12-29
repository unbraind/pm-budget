import { scanMutationSecrets, secretGuardRuleCategory } from '@unbrained/pm-cli/sdk/governance';
import { exitCodeFor, refuse } from './errors.ts';

const EMAIL = /[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu;
const HOME_PATH = /(?:^|[\s"'`(])(?:\x2f(?:home|Users)\x2f|\x5cUsers\x5c)/u;
const TOKEN_SHAPE = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/u;

/**
 * Remove ANSI sequences and control characters so rendered text cannot instruct a terminal.
 *
 * @param value - Untrusted text.
 * @returns Inert single-line text.
 */
export function inertText(value: string): string {
  return value.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '').replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/gu, '').replace(/[\r\n]+/gu, ' ');
}

/**
 * True when a string matches this package's home-path or token shapes.
 *
 * @param value - Candidate evidence or ref.
 * @returns Whether the local shapes refuse it.
 */
export function isPrivateText(value: string): boolean {
  return HOME_PATH.test(value) || TOKEN_SHAPE.test(value) || EMAIL.test(value);
}

/**
 * True when the SDK privacy guard flags a credential or a home path.
 *
 * @param value - Candidate text.
 * @returns Whether the SDK guard refuses it.
 */
export function sdkPrivate(value: string): boolean {
  return scanMutationSecrets(value).some(finding => {
    const category = secretGuardRuleCategory(finding.rule);
    return category === 'credential' || category === 'path';
  });
}

/**
 * Refuse private evidence before any write.
 *
 * Operator paths are not passed here. Only stored refs and evidence are checked.
 *
 * @param value - Evidence pointer or run ref.
 * @param label - Field name used in the remedy.
 * @returns The inert value, when it is safe to store.
 */
export function guardText(value: string, label: string): string {
  const inert = inertText(value).trim();
  let decoded = inert;
  try { decoded = decodeURIComponent(inert); } catch { /* Literal percent refs are validated in their original form. */ }
  if (inert.length === 0) refuse('privacy_refused', `${label} is empty after control characters are removed`, exitCodeFor('privacy_refused'), `Pass a public ${label} with no control characters`);
  if (Buffer.byteLength(inert) > 512 || isPrivateText(inert) || isPrivateText(decoded) || sdkPrivate(inert) || sdkPrivate(decoded)) {
    refuse('privacy_refused', `${label} contains private data or is too long`, exitCodeFor('privacy_refused'), `Pass a public ${label} with no credentials, account identifiers or home paths`);
  }
  return inert;
}

/**
 * Guard an optional ref. Absent stays absent.
 *
 * @param value - Optional ref.
 * @param label - Field name.
 * @returns The guarded ref, or undefined.
 */
export function guardOptional(value: string | undefined, label: string): string | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const ref = guardText(value, label);
  if (label === 'evidence') {
    const url = URL.parse(ref);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      /(?:^|\/)(?:home|Users)\//u.test(url.pathname)) {
      rejectEvidence();
    }
    return url.href;
  } else if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/u.test(ref)) {
    refuse('privacy_refused', 'Run must be a portable ref', exitCodeFor('privacy_refused'), 'Pass a run id containing only letters, digits and portable separators');
  }
  return ref;
}


/** Refuse an evidence URL carrying credentials or unbounded metadata. */
function rejectEvidence(): never {
  return refuse('privacy_refused', 'Evidence must be a public HTTPS pointer', exitCodeFor('privacy_refused'), 'Pass an HTTPS URL without credentials, query, fragment or home paths');
}
