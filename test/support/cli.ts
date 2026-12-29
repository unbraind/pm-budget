import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { npmEnvironment } from '../../scripts/environment.ts';

/** Use a clean, telemetry-free child environment for scratch trackers and npm. */
export function cliEnvironment(): NodeJS.ProcessEnv {
  return { ...npmEnvironment(process.env), PM_AUTHOR: 'budget-test', PM_TELEMETRY_DISABLED: '1',
    PM_SENTRY_DISABLED: '1', PM_CONTEXT_USAGE_DISABLED: '1' };
}

/** Run a consumer command with bounded time and an explicit expected exit status. */
export function checked(cwd: string, executable: string, args: string[], status = 0, input?: string): string {
  const result = spawnSync(executable, args, { cwd, env: cliEnvironment(), encoding: 'utf8', timeout: 120_000, input });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr + result.stdout);
  return status === 0 ? result.stdout : result.stdout || result.stderr;
}


/** Install a freshly packed extension and bind the pinned CLI to its scratch tracker. */
export function installPackedTracker(root: string, pmRoot: string) {
  const packed = JSON.parse(checked(process.cwd(), 'npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', root])) as [{ filename: string }];
  const cli = resolve('node_modules/@unbrained/pm-cli/dist/cli.js');
  const pm = (args: string[], status = 0, input?: string) => checked(root, process.execPath, [cli, '--pm-path', pmRoot, ...args], status, input);
  pm(['package', 'install', join(root, packed[0].filename)]);
  return pm;
}
