import writing from './writing.js';
import editing from './editing.js';
import coding from './coding.js';
import { PROFILE_IDS } from '../core/validate.js';

const BUILTIN = { writing, editing, coding };
const PRIORITY = ['editing', 'coding', 'writing'];
const EDITING_TOOLS = /^(cuigengji[-_]revise|revise|proofread)$/i;
const WRITING_TOOLS = /^(cuigengji[-_]write|write_novel|novel_write)$/i;
const CODING_TOOLS = /^(apply_patch|patch|edit|write|write_file|bash|bash_local|shell|terminal|powershell|run|test|git|npm|pnpm|yarn|node|python|pytest|cargo|make|tsc|build)$/i;

const EDITING_TEXT = /cuigengji[-_]revise|审稿|改稿|校对|润色|一致性|修订/;
const CODING_TEXT = /文件读写|文件夹|shell|命令行|命令|测试|报错|编译|构建|\bgit\b|重构|依赖|接口|代码|函数|脚本|bug|异常|堆栈|实现|补丁|测试用例/i;
const WRITING_TEXT = /cuigengji[-_]write|续写|新章|下一章|写一章|正文|写作|场景|章节|小说|人物|伏笔/;

function ledgerDefaults(template, actual) {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return template;
  if (Array.isArray(template)) {
    if (!Array.isArray(actual)) return template;
    // 空数组是有效状态；模板里的示例对象仅在需要结构提示时给出首个元素结构。
    if (actual.length === 0 || template.length === 0) return actual;
    const exemplar = template[0];
    if (exemplar && typeof exemplar === 'object' && !Array.isArray(exemplar)) {
      return actual.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const merged = { ...exemplar };
        for (const [k, v] of Object.entries(item)) if (k in exemplar) merged[k] = v;
        return merged;
      });
    }
    return actual;
  }
  const out = { ...template };
  for (const [key, value] of Object.entries(actual)) {
    if (!(key in template)) { out[key] = value; continue; }
    if (value && typeof value === 'object' && !Array.isArray(value) && template[key] && typeof template[key] === 'object' && !Array.isArray(template[key])) out[key] = ledgerDefaults(template[key], value);
    else if (Array.isArray(template[key])) out[key] = Array.isArray(value) ? ledgerDefaults(template[key], value) : template[key];
    else out[key] = value;
  }
  return out;
}

export function createProfiles() {
  const map = new Map(Object.entries(BUILTIN));
  return {
    register(def) {
      if (!def || typeof def.id !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(def.id)) throw new Error('invalid profile id');
      if (['writing', 'editing', 'coding'].includes(def.id)) throw new Error(`built-in profile ${def.id} cannot be replaced`);
      if (map.has(def.id)) throw new Error(`profile ${def.id} already registered`);
      map.set(def.id, { id: def.id, label: def.label ?? def.id, tailProtect: def.tailProtect ?? 12, facts: def.facts ?? ['USER_DIRECTIVE'], ledgerTemplate: typeof def.ledgerTemplate === 'function' ? def.ledgerTemplate : () => ({}), ledgerGuide: def.ledgerGuide ?? '', prompt: def.prompt ?? '' });
      return () => { if (!['writing', 'editing', 'coding'].includes(def.id)) map.delete(def.id); };
    },
    get(id) { return map.get(id); },
    has(id) { return map.has(id); },
    list() { return [...map.values()].map((p) => ({ id: p.id, label: p.label, tailProtect: p.tailProtect, facts: p.facts })); },
    normalizeLedger(id, ledger) {
      const def = map.get(id) ?? map.get('writing');
      return ledgerDefaults(def.ledgerTemplate(), ledger ?? {});
    },
    ids() { return [...map.keys()]; },
  };
}

export function detectProfile({ tools = [], userText = '', previous, textOnly = false } = {}) {
  const toolSignals = new Set();
  if (!textOnly) {
    for (const tool of tools.slice(-6)) {
      const name = typeof tool === 'string' ? tool : tool?.name;
      if (typeof name !== 'string') continue;
      if (EDITING_TOOLS.test(name)) toolSignals.add('editing');
      else if (WRITING_TOOLS.test(name)) toolSignals.add('writing');
      else if (CODING_TOOLS.test(name)) toolSignals.add('coding');
    }
  }
  const pick = (set) => PRIORITY.find((id) => set.has(id));
  const byTools = pick(toolSignals);
  if (byTools) return { profile: byTools, basis: 'tool' };
  const textSignals = new Set();
  const text = typeof userText === 'string' ? userText : '';
  if (EDITING_TEXT.test(text)) textSignals.add('editing');
  if (CODING_TEXT.test(text)) textSignals.add('coding');
  if (WRITING_TEXT.test(text)) textSignals.add('writing');
  const byText = pick(textSignals);
  if (byText) return { profile: byText, basis: 'text' };
  if (typeof previous === 'string' && PROFILE_IDS.has(previous)) return { profile: previous, basis: 'previous' };
  return { profile: 'writing', basis: 'default' };
}

export { writing, editing, coding, PRIORITY };
