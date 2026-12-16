import { newId } from '../core/ids.js';
import { sha256, plainJSON } from '../core/json.js';
import { validateMemoryRecord } from '../core/validate.js';
import { isMemoryCategory } from './categories.js';
import { searchRecords } from './search.js';

const fileKey = (scope, sessionId, workspace) => {
  if (scope === 'project') return `project-${sha256(String(workspace ?? 'default')).slice(0, 16)}`;
  return `session-${String(sessionId ?? 'default').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100)}`;
};

/** 记忆存储：session / project 两个 scope 的 JSONL 追加，带去重与关键词检索。 */
export class Memory {
  constructor({ store, clock, logger }) { this.store = store; this.clock = clock; this.logger = logger; this.seen = new Map(); }
  recordsFor(key) {
    if (!this.seen.has(key)) this.seen.set(key, this.store.readMemory(key));
    return this.seen.get(key);
  }
  async propose(input, { workspace } = {}) {
    const scope = input?.scope === 'project' ? 'project' : 'session';
    const record = {
      schemaVersion: 1,
      id: typeof input?.id === 'string' && input.id.startsWith('rm_') ? input.id : newId('rm'),
      scope,
      category: input?.category,
      text: typeof input?.text === 'string' ? input.text.trim() : '',
      source: typeof input?.source === 'string' ? input.source : '',
      importance: Number.isFinite(input?.importance) ? Math.max(0, Math.min(100, Math.round(input.importance))) : 50,
      createdAt: Number.isFinite(input?.createdAt) ? input.createdAt : this.clock.now(),
    };
    if (!isMemoryCategory(record.category)) throw new Error(`invalid memory category: ${record.category}`);
    if (record.text === '') throw new Error('memory text is empty');
    const checked = validateMemoryRecord(record);
    if (!checked.ok) throw new Error(checked.errors.join('; '));
    const key = fileKey(scope, input?.sessionId, workspace);
    const list = this.recordsFor(key);
    const dedupe = `${record.category}\u0000${record.text}`;
    const existing = list.find((r) => `${r.category}\u0000${r.text}` === dedupe);
    if (existing) return { ...existing, duplicate: true };
    this.store.appendMemory(key, record);
    list.push(record);
    return record;
  }
  allRecords() {
    const out = [];
    for (const file of this.store.listMemoryFiles()) {
      const key = file.split(/[\\/]/).pop().replace(/\.jsonl$/, '');
      out.push(...this.recordsFor(key));
    }
    return out;
  }
  search(query, { limit = 20, category, scope } = {}) {
    let records = this.allRecords();
    if (scope === 'session' || scope === 'project') records = records.filter((r) => r.scope === scope);
    return searchRecords(records, query, { limit, category });
  }
  stats() {
    const all = this.allRecords();
    return { total: all.length, session: all.filter((r) => r.scope === 'session').length, project: all.filter((r) => r.scope === 'project').length };
  }
  forSession(sessionId, workspace) {
    const sessionKey = fileKey('session', sessionId);
    const projectKey = fileKey('project', sessionId, workspace);
    return [...this.recordsFor(sessionKey), ...this.recordsFor(projectKey)].map(plainJSON);
  }
}
