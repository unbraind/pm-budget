import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addMeter, addSpend, lineFor, reportStored } from '../dist/index.js';
import { gitEnvironment, npmEnvironment } from '../scripts/environment.ts';
import { scratchTracker } from './support/tracker.ts';

test('independent branches merge spend notes through the shipped SDK merge driver', async t => {
  const { root, pmRoot, host } = await scratchTracker(t);
  const binary = fileURLToPath(new URL('../node_modules/@unbrained/pm-cli/dist/cli.js', import.meta.url));
  const options = { cwd: root, env: {
    ...gitEnvironment(npmEnvironment(process.env)), PM_TELEMETRY_DISABLED: '1', PM_SENTRY_DISABLED: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Budget Test', GIT_AUTHOR_EMAIL: 'budget-test@example.invalid',
    GIT_COMMITTER_NAME: 'Budget Test', GIT_COMMITTER_EMAIL: 'budget-test@example.invalid',
  }, encoding: 'utf8' as const };
  const git = (...args: string[]) => execFileSync('git', args, options);
  git('init', '-b', 'main');
  const item = (await host.client.create({ type: 'Task', id: 'target', title: 'Merge evidence' })).item.id;
  await addMeter(host, { name: 'ci', unit: 'minutes', period: 'none' });
  execFileSync(process.execPath, [binary, '--pm-path', pmRoot, 'merge', 'install'], options);
  git('add', '.gitattributes', '.gitignore', '.agents/pm');
  git('commit', '-m', 'Fixture baseline');
  const itemPath = `.agents/pm/tasks/${item}.toon`;
  assert.match(git('check-attr', 'merge', '--', itemPath), /merge: pm-item/);
  git('checkout', '-b', 'left');
  await addSpend(host, { item, meter: 'ci', amount: 2, op: 'left-entry' });
  git('add', itemPath, `.agents/pm/history/${item}.jsonl`);
  git('commit', '-m', 'Append left spend');
  git('checkout', '-b', 'right', 'main');
  await addSpend(host, { item, meter: 'ci', amount: 7, op: 'right-entry' });
  git('add', itemPath, `.agents/pm/history/${item}.jsonl`);
  git('commit', '-m', 'Append right spend');
  git('merge', '--no-ff', '--no-edit', 'left');
  assert.equal(git('diff', '--name-only', '--diff-filter=U').trim(), '');
  assert.equal((await host.client.notes(item, { eventType: 'budget_spend' })).notes.length, 2);
  assert.equal((await reportStored(host, { by: 'item', limit: 10 })).rows[0].amount, 9);
  assert.equal(await lineFor(host, item), 'budget ci 9');
});
