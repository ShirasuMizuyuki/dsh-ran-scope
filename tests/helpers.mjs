import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

export function tempEnv(prefix = 'ranscope-test-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const dshHome = join(base, 'dsh');
  const homeDir = join(base, 'home');
  const legacy = join(dshHome, 'cache', 'dsh-ran-scope', 'v2');
  const vault = join(dshHome, 'storages', 'dsh-ran-scope', 'settings');
  const mirror = join(homeDir, '.dsh-ran-scope-backup', 'settings');
  mkdirSync(legacy, { recursive: true });
  return { base, dshHome, homeDir, legacy, vault, mirror };
}

export function baseV4Config(overrides = {}) {
  return {
    version: 4,
    engine: {
      enabled: 'shadow', profile: 'auto', executeThreshold: 65, forceThreshold: 85,
      protectTail: { writing: 16, editing: 12, coding: 8 }, cooldownSec: 180,
      maxInputTokens: 24000, maxOutputTokens: 1024, deadlineMs: 15000,
      summaryBudget: { p1: 500, p2: 200, p3: 80, p4: 30 }, summarizer: 'default',
    },
    memory: { autoPromote: true, promoteThreshold: 60, searchLimit: 10 },
    vector: { enabled: 'off', provider: '', model: '', dimensions: 0, topK: 5, minScore: 0.2, batchSize: 16, apiKeyEnv: '' },
    commands: { canonical: { status: 'ctx-status', wrapup: 'ctx-wrapup', flush: 'ctx-flush', recomp: 'ctx-recomp' } },
    ui: { exportImage: true },
    usage: { balance: { enabled: true, keySource: 'auto', provider: 'deepseek', refreshSec: 300 } },
    sessions: { manage: true, allowTombstonePurge: false, allowWorkspaceFix: false },
    ...overrides,
  };
}

export function seedLegacy(env, { config = baseV4Config(), secret = 'sk-legacy-1234567890' } = {}) {
  writeFileSync(join(env.legacy, 'config.json'), JSON.stringify(config, null, 2));
  writeFileSync(join(env.legacy, 'secrets.json'), JSON.stringify({ schemaVersion: 1, deepseekApiKey: secret }, null, 2));
}
