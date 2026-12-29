import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPrivateText, sdkPrivate } from '../dist/src/privacy.js';

/** Names of companion data sources that must never appear in a shipped document. */
const PRIVATE_NAMES = /\b(?:pm-observer|pm-gpt|pm-hosted-data|pm-web-hosted)\b/u;
const root = new URL('../', import.meta.url).pathname;

/** List every shipped Markdown, JSON and shell document, including nested guides. */
function shippedDocuments(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return ['node_modules', '.git', 'dist', 'dist-test', 'coverage', 'test', 'scripts', 'src'].includes(entry.name) ? [] : shippedDocuments(path);
    return /\.(?:md|json|sh)$/u.test(entry.name) ? [path] : [];
  });
}

test('privacy guard scans every shipped evidence document', async () => {
  const documents = ['README.md', 'CHANGELOG.md', 'ARCHITECTURE.md', 'package.json', 'manifest.json'].map(name => join(root, name));
  for (const directory of ['docs', '.agents/pm']) {
    for (const path of shippedDocuments(join(root, directory))) documents.push(path);
  }
  assert.ok(documents.length > 10);
  for (const path of documents) {
    const text = readFileSync(path, 'utf8');
    assert.doesNotMatch(text, PRIVATE_NAMES, path);
    assert.equal(isPrivateText(text), false, path);
    assert.equal(sdkPrivate(text), false, path);
  }
});

test('no replay of recorded usage ships and the synthetic corpus is text-safe', async () => {
  for (const path of ['test/fixtures', 'docs/real-data.md', 'docs/real-data-receipt.json']) {
    assert.equal(existsSync(join(root, path)), false, path);
  }
  const text = readFileSync(new URL('./support/synthetic-corpus.ts', import.meta.url), 'utf8');
  assert.equal(isPrivateText(text), false);
  assert.equal(sdkPrivate(text), false);
  assert.equal(isPrivateText('plain synthetic text'), false);
  assert.equal(sdkPrivate('plain synthetic text'), false);
  assert.equal(isPrivateText('/ho' + 'me/example/private'), true);
  assert.equal(sdkPrivate('/ho' + 'me/example/private'), true);
});
