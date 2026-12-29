import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, cp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { cliEnvironment } from './support/cli.ts';

test('reverting append idempotency or approval generations fails the corresponding regression', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pm-budget-revert-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  await symlink(resolve('node_modules'), join(root, 'node_modules'), 'junction');
  await mkdir(join(root, 'dist'));
  await cp('dist', join(root, 'dist'), { recursive: true });
  await mkdir(join(root, 'test', 'support'), { recursive: true });
  await cp('test/core.test.ts', join(root, 'test', 'core.test.ts'));
  await cp('test/support/tracker.ts', join(root, 'test', 'support', 'tracker.ts'));
  const subject = join(root, 'dist', 'src', 'store.js');
  const fixed = await readFile(subject, 'utf8');
  for (const [pattern, before, replacement, expected] of [
    ['every spend boundary', 'if (previous) {', 'if (false && previous) {', /false !== true|true.*false/u],
    ['independent native approval', 'generation: randomUUID()', 'generation: "fixed-generation"', /Missing expected rejection/u],
  ] as const) {
    await t.test(pattern, async () => {
      assert.ok(fixed.includes(before));
      /** Execute only the regression that covers this behavioral revert. */
      const run = () => spawnSync(process.execPath, ['--test', '--test-concurrency=2', `--test-name-pattern=${pattern}`, 'test/core.test.ts'], {
        cwd: root, env: cliEnvironment(), encoding: 'utf8', timeout: 45_000,
      });
      await writeFile(subject, fixed);
      const control = run();
      assert.equal(control.status, 0, control.stdout + control.stderr);
      await writeFile(subject, fixed.replace(before, replacement));
      const reverted = run();
      assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
      assert.match(reverted.stdout, expected);
    });
  }
});
