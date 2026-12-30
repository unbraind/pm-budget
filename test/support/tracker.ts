import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createExtensionTestHarness } from '@unbrained/pm-cli/sdk/testing';
import extension, { createBudgetHost } from '../../dist/index.js';

/** Real scratch tracker with isolated local writes and disabled telemetry. */
export async function scratchTracker(t: TestContext, prefix = 'lab') {
  const root = await mkdtemp(join(tmpdir(), 'pm-budget-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.PM_TELEMETRY_DISABLED = '1';
  process.env.PM_SENTRY_DISABLED = '1';
  const pmRoot = join(root, '.agents', 'pm');
  const host = createBudgetHost(pmRoot, 'budget-test');
  await host.client.init(prefix, { defaults: true, agentGuidance: 'skip' });
  return { root, pmRoot, host };
}

/** A stable pseudorandom number source for reproducible model sequences. */
export function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state;
  };
}


/** Activate the real extension through the SDK test harness and register teardown. */
export async function budgetHarness(t: TestContext) {
  const harness = await createExtensionTestHarness(extension, { capabilities: ['commands', 'schema', 'hooks'] });
  t.after(() => harness.deactivate());
  return harness;
}
