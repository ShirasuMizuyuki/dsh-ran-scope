import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as jsonCore from '../lib/core/json.js';
import * as validate from '../lib/core/validate.js';
import * as settings from '../lib/settings/index.js';
import * as model from '../lib/ui/model.js';
import * as deleteMod from '../lib/sessions/delete.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.js')) out.push(full);
  }
  return out;
}

test('U4 死代码清单已移除且全仓库 lib/client 无残留引用', () => {
  assert.equal(jsonCore.safeStringify, undefined);
  assert.equal(jsonCore.hashJSON, undefined);
  assert.equal(validate.validateUsageRecord, undefined);
  assert.equal(settings.patchFromConfig, undefined);
  assert.equal(model.turnNoteOf, undefined);
  assert.equal(deleteMod.emptyDeleteResult, undefined);
  const needles = ['turnNoteOf', 'emptyDeleteResult', 'validateUsageRecord', 'safeStringify', 'hashJSON', 'patchFromConfig', 'nativeActions', 'vectorSection'];
  const files = [...walk(join(root, 'lib')), join(root, 'client.js')];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const needle of needles) {
      assert.equal(text.includes(needle), false, `${file} still references ${needle}`);
    }
  }
  const ledgerText = readFileSync(join(root, 'lib/ledger/ledger.js'), 'utf8');
  const scanText = readFileSync(join(root, 'lib/ledger/scan.js'), 'utf8');
  assert.equal(ledgerText.includes('sourceOf'), false);
  assert.equal(scanText.includes('sourceOf'), false);
  assert.equal(scanText.includes('usageSample'), false);
});

test('U4 核心层不 import @deepseek-ai，无第三方运行时依赖', () => {
  const files = walk(join(root, 'lib')).filter((f) => !f.includes('/adapters/dsh/'));
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes('@deepseek-ai/'), false, `${file} imports DeepSeek host`);
    assert.equal(/from\s+['"]fs-extra['"]/.test(text), false);
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.2.3');
  assert.equal(pkg.dependencies, undefined);
});
