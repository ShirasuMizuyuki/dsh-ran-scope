import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempEnv, silentLogger } from './helpers.mjs';
import { FileStore } from '../lib/stores/file-store.js';
import { applyDsh } from '../lib/adapters/dsh/index.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('设置面板上一页/下一页动作触发数据 feed 更新', async () => {
  const env = tempEnv();
  // 25 个活会话 → 会话列表 2 页
  for (let i = 0; i < 25; i += 1) {
    const dir = join(env.dshHome, 'sessions', 'ws', `session-live-${String(i).padStart(2, '0')}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', id: `session-live-${String(i).padStart(2, '0')}` })}\n`);
  }
  // 25 个 projcache 孤儿 → 残留列表 2 页
  const projDir = join(env.dshHome, 'storages', 'session_projcache', 'sessions');
  mkdirSync(projDir, { recursive: true });
  for (let i = 0; i < 25; i += 1) {
    writeFileSync(join(projDir, `session-orphan-${String(i).padStart(2, '0')}.json`), '{}');
  }

  const panels = new Map();
  const dshGo = {
    panel(id, def) { panels.set(id, def); },
    strip() {},
    turnNote() {},
  };
  const ctx = {
    logger: silentLogger,
    get() { return undefined; },
    provide() {},
    on() { return () => {}; },
    inject(names, cb) {
      if (Array.isArray(names) && names.includes('dshGo')) cb({ dshGo, sessionId: 'session-test' });
      if (Array.isArray(names) && names.includes('connection')) cb({ connection: { fetch: { register() { return () => {}; } } } });
    },
    effect() { return () => {}; },
    waterfall() { return Promise.resolve([]); },
    sessions: { get() { return undefined; } },
  };
  const store = new FileStore(env.legacy, silentLogger, { dshHome: env.dshHome, homeDir: env.homeDir });
  await applyDsh(ctx, { store, dshHome: env.dshHome, homeDir: env.homeDir });

  const panel = panels.get('TH-settings');
  assert.ok(panel?.data && panel?.actions);
  const scope = { sessionId: 'session-test' };
  const emitted = [];
  const stop = panel.data(scope, (payload) => emitted.push(payload));
  await wait(100);
  const first = emitted.at(-1);
  assert.ok(first, 'initial settings feed emitted');
  assert.match(first.sessions.pageText, /第 1\/2 页/);
  assert.equal(first.sessions.rows.length, 20);
  assert.match(first.residues.pageText, /第 1\/2 页/);
  assert.equal(first.residues.itemRows.length, 20);

  let effect = panel.actions['TH-action-session-page-next'](scope, {});
  assert.equal(effect.refresh, true);
  await wait(700);
  let latest = emitted.at(-1);
  assert.match(latest.sessions.pageText, /第 2\/2 页/);
  assert.equal(latest.sessions.rows.length, 5);

  effect = panel.actions['TH-action-session-residue-page-next'](scope, {});
  assert.equal(effect.refresh, true);
  await wait(700);
  latest = emitted.at(-1);
  assert.match(latest.residues.pageText, /第 2\/2 页/);
  assert.equal(latest.residues.itemRows.length, 5);

  panel.actions['TH-action-session-page-prev'](scope, {});
  panel.actions['TH-action-session-residue-page-prev'](scope, {});
  await wait(700);
  latest = emitted.at(-1);
  assert.match(latest.sessions.pageText, /第 1\/2 页/);
  assert.match(latest.residues.pageText, /第 1\/2 页/);
  stop();
});
