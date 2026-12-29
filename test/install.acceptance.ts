import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checked } from './support/cli.ts';

test('npm and Bun install the same archive and npx and bunx dispatch its commands', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pm-budget-packed-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const packed = JSON.parse(checked(process.cwd(), 'npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', root])) as [{ filename: string }];
  const archive = join(root, packed[0].filename);
  for (const manager of ['npm', 'bun'] as const) {
    await t.test(`${manager} real project and executable`, async () => {
      const project = join(root, manager);
      await mkdir(project);
      await writeFile(join(project, 'package.json'), '{"name":"budget-consumer","private":true,"type":"module"}\n');
      checked(project, manager, [manager === 'npm' ? 'install' : 'add', '--ignore-scripts', '@unbrained/pm-cli@2026.12.11', archive,
        ...manager === 'npm' ? ['--no-audit', '--no-fund'] : []]);
      const pmRoot = '.agents/pm';
      const native = join(project, 'node_modules', '@unbrained', 'pm-cli', 'dist', 'cli.js');
      const pm = (args: string[], status = 0, input?: string) => checked(project, process.execPath, [native, '--pm-path', pmRoot, ...args], status, input);
      const runner = (args: string[], status = 0) => checked(project, manager === 'npm' ? 'npx' : 'bunx',
        [...(manager === 'bun' ? ['--bun'] : []), '--no-install', 'pm', '--pm-path', pmRoot, ...args], status);
      pm(['init', 'lab', '--defaults', '--agent-guidance', 'skip']);
      pm(['package', 'install', archive]);
      pm(['create', '--id', 'work', '--type', 'Task', '--title', 'Fixture work']);
      assert.equal(JSON.parse(runner(['budget', 'meter', 'add', 'ci', '--unit', 'minutes', '--period', 'none', '--json'])).name, 'ci');
      assert.equal(JSON.parse(runner(['budget', 'meter', 'list', '--json'])).rows[0].name, 'ci');
      assert.equal(JSON.parse(pm(['budget', 'meter', 'show', 'ci', '--json'])).unit, 'minutes');
      assert.equal(JSON.parse(runner(['budget', 'spend', 'work', '--meter', 'ci', '--amount', '3', '--op', 'packed-op', '--json'])).spent, 3);
      assert.equal(JSON.parse(pm(['budget', 'set', 'work', '--meter', 'ci', '--limit', '4', '--policy', 'hold', '--json'])).cap.limit, 4);
      assert.equal(JSON.parse(runner(['budget', 'gate', 'work', '--meter', 'ci', '--estimate', '1', '--json'])).admit, true);
      assert.equal(JSON.parse(runner(['budget', 'gate', 'work', '--meter', 'ci', '--estimate', '2', '--json'], 4)).code, 'budget_exceeded');
      assert.equal(JSON.parse(runner(['budget', 'meter', 'show', 'absent', '--json'], 3)).code, 'not_found');
      assert.match(pm(['budget', 'status', 'work']), /ci,3,3,4,hold/);
      assert.match(pm(['budget', 'report', '--by', 'item']), /lab-work,ci,minutes,3/);
      assert.match(pm(['context', '--limit', '10']), /budget ci 3\/4 hold/);
      assert.match(pm(['get', 'work']), /budget_line: "budget ci 3\/4 hold"/);
      const sampleAt = '2026-12-05T05:30:00Z';
      const sample = JSON.parse(pm(['budget', 'import', '--from', 'codexbar', '-', '--at', sampleAt, '--json'], 0,
        'Weekly: 97% left\nResets in 6d 14h'));
      assert.equal(sample.samples[0].meter, 'codex-weekly');
      assert.equal(JSON.parse(pm(['budget', 'forecast', 'codex-weekly', '--now', sampleAt, '--json'])).sampled, true);
      assert.equal(JSON.parse(pm(['budget', 'sample', 'codex-weekly', '--used', '8', '--at', sampleAt, '--json'])).meter, 'codex-weekly');
      assert.equal(JSON.parse(pm(['budget', 'gate', 'work', '--meter', 'codex-weekly', '--estimate', '10', '--now', sampleAt, '--json'], 4)).code, 'window_over_forecast');
      pm(['budget', 'set', 'work', '--meter', 'codex-weekly', '--limit', '12', '--policy', 'warn']);
      assert.equal(JSON.parse(pm(['budget', 'clear', 'work', '--meter', 'codex-weekly', '--json'])).cap, null);
      const imported = checked(project, manager === 'npm' ? process.execPath : 'bun', ['-e',
        "import { forecastMeter } from 'pm-budget'; console.log(typeof forecastMeter)"]);
      assert.equal(imported.trim(), 'function');
    });
  }
});
