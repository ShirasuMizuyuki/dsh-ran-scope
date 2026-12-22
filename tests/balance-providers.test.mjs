import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempEnv, baseV4Config, seedLegacy, silentLogger } from './helpers.mjs';
import {
  BALANCE_PROVIDER_IDS, defaultConfig, migrateConfig, validateConfig,
} from '../lib/stores/schema.js';
import { BALANCE_PROVIDERS } from '../lib/ledger/classify.js';
import { settingsModel } from '../lib/settings/index.js';
import { create } from '../lib/api/v1.js';
import { resolveHostBalanceKey } from '../lib/adapters/dsh/host.js';

const EXPECTED = ['deepseek', 'kimi'];
const REMOVED = ['siliconflow', '302ai', 'ohmygpt', 'codaapi', 'aihubmix', 'openrouter'];

test('余额 Provider 枚举严格只保留 DeepSeek 与 Kimi 官方', () => {
  assert.deepEqual([...BALANCE_PROVIDER_IDS], EXPECTED);
  assert.deepEqual([...BALANCE_PROVIDERS], EXPECTED);
  const cfg = defaultConfig();
  assert.equal(cfg.usage.balance.provider, 'deepseek');
  for (const provider of EXPECTED) {
    const next = JSON.parse(JSON.stringify(cfg));
    next.usage.balance.provider = provider;
    const checked = validateConfig(next, { allowUnconfiguredVector: true });
    assert.equal(checked.ok, true, `${provider} should be accepted`);
  }
  for (const provider of REMOVED) {
    const bad = JSON.parse(JSON.stringify(cfg));
    bad.usage.balance.provider = provider;
    const rejected = validateConfig(bad, { allowUnconfiguredVector: true });
    assert.equal(rejected.ok, false, `${provider} should be rejected`);
    assert.ok(rejected.errors.some((e) => e.includes('usage.balance.provider')));
  }
});

test('旧配置里的中转站/已删除 Provider 加载后回落 deepseek 且保留其它设置', () => {
  const env = tempEnv();
  const legacy = baseV4Config();
  legacy.usage = { balance: { enabled: true, keySource: 'manual', provider: 'siliconflow', refreshSec: 900 } };
  legacy.memory = { autoPromote: true, promoteThreshold: 60, searchLimit: 33 };
  seedLegacy(env, { config: legacy });
  const api = create({ storage: env.legacy, dshHome: env.dshHome, homeDir: env.homeDir, logger: silentLogger });
  const cfg = api.config.get();
  assert.equal(cfg.version, 5);
  assert.equal(cfg.usage.balance.provider, 'deepseek');
  assert.equal(cfg.usage.balance.keySource, 'manual');
  assert.equal(cfg.usage.balance.refreshSec, 900);
  assert.equal(cfg.memory.searchLimit, 33);
  assert.equal(cfg.storage.backupKeep, 5);

  for (const provider of ['siliconflow', 'openrouter', '302ai']) {
    const v5 = {
      ...defaultConfig(),
      usage: { balance: { ...defaultConfig().usage.balance, provider } },
    };
    const migrated = migrateConfig(v5);
    assert.equal(migrated.config.usage.balance.provider, 'deepseek');
    assert.equal(migrated.invalid, undefined);
  }
});

test('设置下拉只包含 DeepSeek 官方与 Kimi 官方', () => {
  const model = settingsModel(defaultConfig(), { embeddings: [], summarizers: [], maintenance: {}, secret: { configured: false, masked: '' } });
  const field = model.sections.find((s) => s.id === 'usage').fields.find((f) => f.path === 'usage.balance.provider');
  assert.deepEqual(field.options.map((o) => o.value), EXPECTED);
  for (const removed of REMOVED) assert.equal(field.options.some((o) => o.value === removed), false);
  assert.match(field.description, /DeepSeek/);
  assert.match(field.description, /Kimi/);
});

test('手动密钥按 Provider 独立存储，清空只清当前 Provider', () => {
  const env = tempEnv();
  const api = create({ storage: env.legacy, dshHome: env.dshHome, homeDir: env.homeDir, logger: silentLogger });
  let res = api.settings.update({ usage: { balance: { provider: 'kimi', keySource: 'manual', apiKey: 'sk-kimi-1234567890' } } });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  res = api.settings.update({ usage: { balance: { provider: 'deepseek', keySource: 'manual', apiKey: 'sk-ds-1234567890' } } });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  const secFile = join(env.vault, 'secrets.json');
  let saved = JSON.parse(readFileSync(secFile, 'utf8'));
  assert.equal(saved.keys.kimi, 'sk-kimi-1234567890');
  assert.equal(saved.keys.deepseek, 'sk-ds-1234567890');
  res = api.settings.update({ usage: { balance: { provider: 'kimi', apiKey: '' } } });
  assert.equal(res.ok, true);
  saved = JSON.parse(readFileSync(secFile, 'utf8'));
  assert.equal(saved.keys.kimi, undefined);
  assert.equal(saved.keys.deepseek, 'sk-ds-1234567890');
  const cfgText = readFileSync(join(env.vault, 'config.json'), 'utf8');
  assert.equal(cfgText.includes('sk-kimi'), false);
  assert.equal(cfgText.includes('sk-ds'), false);
});

test('host 凭据映射仅保留 DeepSeek/Kimi，移除中转站凭据 id', async () => {
  const calls = [];
  const values = {
    DEEPSEEK_API_KEY: 'sk-ds-host',
    MOONSHOT_API_KEY: 'sk-kimi-host',
    KIMI_API_KEY: 'sk-kimi-alt',
    OPENROUTER_API_KEY: 'sk-or-host',
    OHMYGPT_API_KEY: 'sk-ohmy-host',
    CODAAPI_API_KEY: 'sk-coda-host',
    AIHUBMIX_MANAGE_KEY: 'fd-manage-host',
    '302AI_API_KEY': 'sk-302-host',
  };
  const ctx = {
    get(name) {
      if (name !== 'credentials') return undefined;
      return { async resolve(id) { calls.push(id); return values[id] ? { value: values[id] } : undefined; } };
    },
  };
  assert.equal(await resolveHostBalanceKey(ctx, 'deepseek'), 'sk-ds-host');
  assert.equal(await resolveHostBalanceKey(ctx, 'kimi'), 'sk-kimi-host');
  for (const removed of ['openrouter', 'ohmygpt', 'codaapi', 'aihubmix', '302ai', 'siliconflow']) {
    calls.length = 0;
    assert.equal(await resolveHostBalanceKey(ctx, removed), '');
    assert.equal(calls.length, 0);
    assert.equal(calls.some((id) => /OPENROUTER|OHMYGPT|CODAAPI|AIHUBMIX|302AI|SILICONFLOW/.test(id)), false);
  }
});
