/** Contracts owned by this repository's workflow callers while the pinned shared workflows own execution. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { isScalar, parseDocument } from 'yaml';
import { inspectReleaseCaller } from 'pm-ops/release-caller';

interface Job {
  if?: string;
  uses?: string;
  permissions?: Record<string, string>;
  with: Record<string, string>;
}

interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

interface DependabotGroup {
  patterns: string[];
  'update-types'?: string[];
}

interface DependabotUpdate {
  'package-ecosystem': string;
  groups: Record<string, DependabotGroup>;
}

interface Dependabot {
  updates: DependabotUpdate[];
}

const REPOSITORY = "github.repository == 'unbraind/pm-budget'";
const APPROVAL = "vars.PM_RELEASE_APPROVED == 'true'";
const SHARED_GITHUB = /^unbraind\/pm-github\/\.github\/workflows\/pm-github-(?:sync|closeout)\.yml@[0-9a-f]{40}$/u;
const RELEASE_ENABLED = `\${{ ${REPOSITORY} && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v')) && ${APPROVAL} }}`;

/** Parse one workflow or Dependabot file into an untyped plain value. */
function workflowDocument(name: string): unknown {
  const parsed = parseDocument(readFileSync(`.github/${name}`, 'utf8'), { uniqueKeys: true });
  assert.deepEqual(parsed.errors, [], name);
  return parsed.toJS();
}

test('the daily release caller is verified, pinned to one release of pm-ops and gated on approval', () => {
  const text = readFileSync('.github/workflows/release.yml', 'utf8');
  const receipt = inspectReleaseCaller(text);
  assert.equal(receipt.status, 'verified', JSON.stringify(receipt.errors));
  assert.deepEqual(receipt.notes ?? [], []);
  assert.match(text, /daily-release\.yml@[0-9a-f]{40} # v\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?$/mu);
  const caller = workflowDocument('workflows/release.yml') as unknown as Workflow;
  assert.deepEqual(Object.keys(caller.jobs), ['release']);
  assert.deepEqual(caller.permissions, {});
  const release = caller.jobs.release;
  assert.deepEqual(release.permissions, { contents: 'write', 'pull-requests': 'write', actions: 'write', checks: 'read', 'id-token': 'write', issues: 'write' });
  assert.equal(release.with['release-enabled'], RELEASE_ENABLED);
  assert.equal(release.with['reconcile-only'], "${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}");
  assert.equal(release.with['retire-unpublished'], "${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}");
  assert.deepEqual(caller.on.schedule, [{ cron: '31 5 * * *' }, { cron: '41 * * * *' }]);
  assert.doesNotMatch(text, /secrets:|NPM_TOKEN|NODE_AUTH_TOKEN/u);
});

test('every workflow action is pinned to a full commit SHA', () => {
  const files = readdirSync('.github/workflows');
  assert.deepEqual(files.sort(), ['ci-deep.yml', 'ci.yml', 'codeql.yml', 'dependabot-auto-merge.yml', 'pm-github-closeout.yml', 'pm-github-sync.yml', 'release.yml']);
  for (const file of files) {
    const lines = readFileSync(`.github/workflows/${file}`, 'utf8').split('\n').filter(line => /^\s*(?:- )?uses: /u.test(line));
    assert.ok(lines.length > 0, file);
    for (const line of lines) assert.match(line, /@[0-9a-f]{40}(?: #.*)?$/u, `${file}: ${line.trim()}`);
  }
});

test('github issue sync and closeout share one reviewed pm-github pin and the repository guard', () => {
  for (const name of ['pm-github-sync.yml', 'pm-github-closeout.yml']) {
    const workflow = workflowDocument(`workflows/${name}`) as unknown as Workflow;
    const [job] = Object.values(workflow.jobs);
    assert.equal(job.if, REPOSITORY, name);
    assert.match(String(job.uses), SHARED_GITHUB, name);
    assert.ok(Object.values(job.permissions ?? workflow.permissions ?? {}).includes('write'), name);
    assert.doesNotMatch(readFileSync(`.github/workflows/${name}`, 'utf8'), /secrets:/u);
  }
  const closeout = (workflowDocument('workflows/pm-github-closeout.yml') as unknown as Workflow).jobs['gated-closeout'].with;
  assert.deepEqual(closeout, { 'npm-project-dir': '.', 'post-closeout-script': 'changelog:full', 'ci-workflows': 'ci.yml' });
});

test('dependabot groups the toolchain, caps other npm updates and tracks action pins', () => {
  const config = workflowDocument('dependabot.yml') as unknown as Dependabot;
  const npm = config.updates.find(update => update['package-ecosystem'] === 'npm');
  const actions = config.updates.find(update => update['package-ecosystem'] === 'github-actions');
  assert.ok(npm && actions);
  assert.deepEqual(npm.groups['pm-toolchain'].patterns, ['@unbrained/pm-cli', 'pm-*']);
  assert.deepEqual(npm.groups.dependencies['update-types'], ['minor', 'patch']);
  assert.ok(actions.groups['pm-github-workflows'].patterns.includes('unbraind/pm-github/*'));
  assert.ok(actions.groups['codeql-action'].patterns.includes('github/codeql-action*'));
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts as Record<string, string>;
  for (const name of ['changelog', 'changelog:full', 'changelog:check', 'release:notes', 'changelog:automation']) {
    const words = scripts[name]?.split(/\s+/u) ?? [];
    assert.ok(words.includes('--include-empty'), name);
    if (name !== 'changelog:automation') assert.ok(words.includes('--dependency-updates'), name);
  }
});

test('the release caller keeps its Dependabot-replaceable version comment', () => {
  const releaseDocument = parseDocument(readFileSync('.github/workflows/release.yml', 'utf8'), { uniqueKeys: true });
  const pin = releaseDocument.getIn(['jobs', 'release', 'uses'], true);
  assert.ok(isScalar(pin));
  assert.match(pin.comment ?? '', /^\s*v\d{4}\.\d{2}\.\d{2}(?:-\d+)?\s*$/u);
});
