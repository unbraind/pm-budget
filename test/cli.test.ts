import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createBudgetHost, executeBudgetCommand, showMeter } from '../dist/index.js';
import { scratchTracker } from './support/tracker.ts';
import { installPackedTracker } from './support/cli.ts';
import { connectMcp } from './support/mcp.ts';

test('packed CLI registers persistent schemas and respects context and privacy boundaries', async t => {
  const { root, pmRoot, host } = await scratchTracker(t);
  const pm = installPackedTracker(root, pmRoot);
  const name = 'ci';
  const at = '2026-12-05T05:30:00Z';
  pm(['budget', 'meter', 'add', name, '--unit', 'minutes', '--period', 'none']);
  pm(['create', '--id', 'work', '--type', 'Task', '--title', 'Work']);
  pm(['budget', 'spend', 'work', '--meter', name, '--amount', '3', '--op', 'spent']);
  pm(['budget', 'set', 'work', '--meter', name, '--limit', '4', '--policy', 'warn']);
  const schema = await host.client.schemaShowField('budget_caps');
  assert.match(JSON.stringify(schema), /value_schema/u);
  assert.equal((await showMeter(createBudgetHost(pmRoot, 'budget-test'), name)).unit, 'minutes');
  assert.match(pm(['get', 'work']), /budget_line: "budget ci 3\/4 warn"/u);
  assert.doesNotMatch(pm(['get', 'work', '--fields', 'id,title']), /budget_line/u);
  assert.match(pm(['context', '--limit', '10', '--json']), /"budget_line": "budget ci 3\/4 warn"/u);
  assert.doesNotMatch(pm(['context', '--limit', '10', '--token-budget', '200'], 2), /budget ci 3\/4 warn/u);
  assert.match(pm(['budget', 'status', 'work', '--limit', '1']), /ci,3,3,4,warn/u);
  assert.match(pm(['budget', 'report', '--by', 'item', '--limit', '1']), /lab-work,ci,minutes,3/u);
  assert.equal(JSON.parse(pm(['budget', 'meter', 'list', '--json'])).rows[0].name, name);
  assert.equal(JSON.parse(pm(['budget', 'clear', 'work', '--meter', name, '--json'])).cap, null);
  const nameThatShouldNeverEcho = ['','home','fixture','private-key'].join('/');
  const refusal = pm(['budget', 'spend', 'work', '--meter', name, '--amount', '7', '--evidence', nameThatShouldNeverEcho, '--json'], 2);
  assert.equal(JSON.parse(refusal).code, 'privacy_refused');
  assert.doesNotMatch(refusal, /\/fixture\/private-key/u);
  const captured = pm(['budget', 'import', '--from', 'codexbar', '-', '--at', at, '--json'], 0,
    'Weekly: 97% left\nResets in 6d 14h');
  assert.equal(JSON.parse(captured).samples[0].meter, 'codex-weekly');
  assert.match(pm(['budget', 'forecast', 'codex-weekly', '--now', at, '--sessions', '1']), /sampled: true/u);
  await assert.rejects(executeBudgetCommand(host, 'import', { from: 'invalid', file: 'unknown' }), { code: 'invalid_input' });

  const folder = join(root, 'folder');
  await mkdir(folder);
  for (const file of [folder, join(root, 'absent')]) await assert.rejects(
    executeBudgetCommand(host, 'import', { from: 'codexbar', file }), { code: 'invalid_input' },
  );
  for (const [file, contents] of [['overlimit', Buffer.alloc(256 * 1024 + 1, 120)], ['encoded', Buffer.from([255])]] as const) {
    const path = join(root, file);
    await writeFile(path, contents);
    await assert.rejects(executeBudgetCommand(host, 'import', { from: 'codexbar', file: path }), { code: 'invalid_input' });
  }
  const server = await connectMcp(root, resolve('node_modules/@unbrained/pm-cli/dist/mcp/server.js'));
  try {
    const listed = await server.send('tools/list', { path: pmRoot });
    assert.ok(JSON.stringify(listed.result).includes('budget-meter-show'), 'The scratch tracker advertises the budget action');
    const valid = await server.send('tools/call', { name: 'pm_run', arguments: {
      action: 'budget-meter-show', options: { args: ['ci'] }, path: pmRoot,
    } });
    assert.match(JSON.stringify(valid), /minutes/u);
    const unknown = await server.send('tools/call', { name: 'pm_run', arguments: {
      action: 'budget-meter-show', options: { args: ['absent'] }, path: pmRoot,
    } });
    assert.match(JSON.stringify(unknown), /not_found/u);
    const invalid = await server.send('tools/call', { name: 'pm_run', arguments: {
      action: 'budget-meter-show', options: { args: ['ci'], extra: 'unexpected' }, path: pmRoot,
    } });
    assert.match(JSON.stringify(invalid), /unknown_option|invalid_input/u);
  } finally { await server.close(); }
});
