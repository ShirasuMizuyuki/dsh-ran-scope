import { DEFAULT_CONFIG, defaultConfig, validateConfig, migrateConfig, clone, SCHEMA } from '../stores/schema.js';
import { validateSecretValue } from '../stores/secret-store.js';
import { API_VERSION, ENGINE_VERSION } from '../api/capabilities.js';

export const SETTINGS_SCHEMA_VERSION = 4;

const OPT = {
  enabled: [
    { label: '关闭', value: 'off' }, { label: '影子模式（只计划）', value: 'shadow' }, { label: '开启（写会话）', value: 'on' },
  ],
  profile: [
    { label: '自动', value: 'auto' }, { label: '写作', value: 'writing' }, { label: '编辑', value: 'editing' }, { label: '编程', value: 'coding' },
  ],
  vectorEnabled: [{ label: '关闭', value: 'off' }, { label: '自动', value: 'auto' }],
  keySource: [
    { label: '自动（宿主凭据）', value: 'auto' },
    { label: '手动填写密钥', value: 'manual' },
    { label: '关闭', value: 'off' },
  ],
};

export const SETTINGS_SECTIONS = [
  { id: 'compression', title: '压缩设置', description: '自动/手动压缩的触发、尾部保护、预算与摘要器' },
  { id: 'memory', title: '记忆设置', description: '自动提升阈值与检索条数' },
  { id: 'vector', title: '向量检索', description: '可选 Provider 与检索参数；未注册 Provider 时不可启用' },
  { id: 'commands', title: '命令与界面', description: '斜杠命令 canonical 名称与 PNG 导出开关' },
  { id: 'usage', title: '用量与余额', description: '仅支持 DeepSeek 官方账号余额；密钥只存本机' },
  { id: 'sessions', title: '会话管理', description: '安全删除接缝与已删除会话残留清理的危险操作授权' },
  { id: 'maintenance', title: '维护', description: '版本、数据目录与恢复默认设置' },
];

const field = (path, section, label, description, type, extra = {}) => ({
  path, section, label, description, type, advanced: false, secret: false, readOnly: false, ...extra,
});

export const SETTINGS_FIELDS = [
  // 压缩设置
  field('engine.enabled', 'compression', '压缩模式', '影子模式只计划不写会话，开启后才会压缩写会话', 'enum', { options: OPT.enabled }),
  field('engine.profile', 'compression', '档位', '自动按最近工具与输入判定写作/编辑/编程', 'enum', { options: OPT.profile }),
  field('engine.executeThreshold', 'compression', '自动压缩阈值', '上下文压力达到该百分比时自动压缩', 'number', { min: 0, max: 100, step: 1 }),
  field('engine.forceThreshold', 'compression', '强制压缩阈值', '压力更高时强制触发，必须不低于自动阈值', 'number', { min: 0, max: 100, step: 1 }),
  field('engine.cooldownSec', 'compression', '冷却秒数', '两次自动压缩之间的最短间隔，手动忽略', 'integer', { min: 0, max: 86400 }),
  field('engine.protectTail.writing', 'compression', '保护尾部·写作', '写作档保留的尾部节点数', 'integer', { min: 0, max: 1000, advanced: true }),
  field('engine.protectTail.editing', 'compression', '保护尾部·编辑', '编辑档保留的尾部节点数', 'integer', { min: 0, max: 1000, advanced: true }),
  field('engine.protectTail.coding', 'compression', '保护尾部·编程', '编程档保留的尾部节点数', 'integer', { min: 0, max: 1000, advanced: true }),
  field('engine.maxInputTokens', 'compression', '最大输入 tokens', '单次压缩输入前缀的上限', 'integer', { min: 1, max: 200000, advanced: true }),
  field('engine.maxOutputTokens', 'compression', '最大输出 tokens', '摘要输出的总预算，需在 128..8192', 'integer', { min: 128, max: 8192, advanced: true }),
  field('engine.deadlineMs', 'compression', '摘要超时毫秒', '单次摘要调用的截止时间', 'integer', { min: 100, max: 120000, advanced: true }),
  field('engine.summaryBudget.p1', 'compression', '摘要预算 P1', '核心事实段的 token 预算', 'integer', { min: 1, max: 8192, advanced: true }),
  field('engine.summaryBudget.p2', 'compression', '摘要预算 P2', '结构与进度段的 token 预算', 'integer', { min: 1, max: 8192, advanced: true }),
  field('engine.summaryBudget.p3', 'compression', '摘要预算 P3', '决策与待办段的 token 预算', 'integer', { min: 1, max: 8192, advanced: true }),
  field('engine.summaryBudget.p4', 'compression', '摘要预算 P4', '下一拍与提醒段的 token 预算', 'integer', { min: 1, max: 8192, advanced: true }),
  field('engine.summarizer', 'compression', '摘要器', 'default 或已注册的摘要器 id', 'enum', { options: [{ label: '默认摘要器', value: 'default' }], dynamic: 'summarizers', advanced: true }),
  // 记忆设置
  field('memory.autoPromote', 'memory', '自动提升记忆', '压缩提取的事实达到阈值时自动写入记忆', 'boolean'),
  field('memory.promoteThreshold', 'memory', '记忆提升阈值', 'importance 达到该值才自动提升（0..100）', 'integer', { min: 0, max: 100 }),
  field('memory.searchLimit', 'memory', '记忆检索条数', 'ctx_memory 与记忆搜索的默认返回上限', 'integer', { min: 1, max: 50 }),
  // 向量检索设置
  field('vector.enabled', 'vector', '向量检索', '关闭或自动；启用需要已注册的 Provider', 'enum', { options: OPT.vectorEnabled }),
  field('vector.provider', 'vector', '向量 Provider', '已注册的 embedding provider id；无 Provider 时保持只读空缺', 'enum', { dynamic: 'embeddings' }),
  field('vector.model', 'vector', '嵌入模型', 'Provider 使用的模型名称，可留空', 'text', { maxLength: 128 }),
  field('vector.dimensions', 'vector', '向量维度', '0 表示由 Provider 自行决定', 'integer', { min: 0, max: 16384 }),
  field('vector.topK', 'vector', '检索条数 TopK', '每次向量检索返回的条数（1..50）', 'integer', { min: 1, max: 50 }),
  field('vector.minScore', 'vector', '最低相似度', '低于该分数的结果会被过滤（0..1）', 'number', { min: 0, max: 1, step: 0.05 }),
  field('vector.batchSize', 'vector', '索引批大小', '重建索引时每批处理的条目数（1..128）', 'integer', { min: 1, max: 128 }),
  field('vector.apiKeyEnv', 'vector', 'API Key 环境变量', '只填环境变量名（如 MY_KEY），禁止写明文密钥', 'text', { maxLength: 64, pattern: '^[A-Z_][A-Z0-9_]{0,63}$', allowEmpty: true }),
  // 命令与界面
  field('commands.canonical.status', 'commands', '状态命令', '斜杠命令名：小写字母、数字、下划线、连字符，四项互不相同', 'text', { maxLength: 40, pattern: '^[a-z0-9_-]+$' }),
  field('commands.canonical.wrapup', 'commands', '手动压缩命令', '斜杠命令名，需与其他命令不同', 'text', { maxLength: 40, pattern: '^[a-z0-9_-]+$' }),
  field('commands.canonical.flush', 'commands', '落盘命令', '斜杠命令名，需与其他命令不同', 'text', { maxLength: 40, pattern: '^[a-z0-9_-]+$' }),
  field('commands.canonical.recomp', 'commands', '重算命令', '斜杠命令名，需与其他命令不同', 'text', { maxLength: 40, pattern: '^[a-z0-9_-]+$' }),
  field('ui.exportImage', 'commands', '导出 PNG', '是否显示导出用量 PNG 功能', 'boolean'),
  // 用量与余额
  field('usage.balance.enabled', 'usage', '显示余额', '关闭后用量面板不显示余额模块，也不查询余额', 'boolean'),
  field('usage.balance.keySource', 'usage', '密钥来源', '自动：经宿主公开凭据服务读取；手动：使用本机密钥；关闭：不查询余额', 'enum', { options: OPT.keySource }),
  field('usage.balance.provider', 'usage', '余额提供方', '当前内置余额提供方（DeepSeek 官方）', 'text', { readOnly: true }),
  field('usage.balance.refreshSec', 'usage', '自动刷新间隔（秒）', '两次自动余额查询的最短间隔（60..86400）', 'integer', { min: 60, max: 86400 }),
  field('usage.balance.apiKey', 'usage', '手动 API Key', '仅支持 DeepSeek 官方账号余额；密钥只存本机。只写不回显，留空并保存会清除已存密钥', 'text', { maxLength: 256, secret: true, writeOnly: true, allowEmpty: true }),
  // 会话管理授权
  field('sessions.manage', 'sessions', '启用会话管理', '在设置面板显示会话删除与残留清理区', 'boolean'),
  field('sessions.allowTombstonePurge', 'sessions', '允许清理墓碑槽', '删除墓碑槽会失去「已删会话 ID 不可复用」保证，需显式开启并二次确认', 'boolean'),
  field('sessions.allowWorkspaceFix', 'sessions', '允许修复 workspace.json', '清理 workspace.json 中指向不存在会话的孤儿 ID，DSH 运行时需强制确认', 'boolean'),
  // 维护（只读）
  field('maintenance.version', 'maintenance', '版本', '当前插件版本', 'text', { readOnly: true }),
  field('maintenance.apiVersion', 'maintenance', 'API 版本', '公共 API 语义化版本', 'text', { readOnly: true }),
  field('maintenance.engineVersion', 'maintenance', '引擎版本', '核心引擎版本', 'text', { readOnly: true }),
  field('maintenance.configSchemaVersion', 'maintenance', '配置 schema', '当前配置 schema 版本', 'text', { readOnly: true }),
  field('maintenance.dataRoot', 'maintenance', '数据目录', 'v4 配置与缓存所在目录', 'text', { readOnly: true }),
  field('maintenance.lastSavedAt', 'maintenance', '上次保存时间', '最近一次配置保存时间', 'text', { readOnly: true }),
];

export const FIELD_BY_PATH = new Map(SETTINGS_FIELDS.map((f) => [f.path, f]));

export function getByPath(obj, path) {
  let cur = obj;
  for (const part of String(path).split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}
export function setByPath(obj, path, value) {
  const parts = String(path).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

function resolveOptions(f, opts = {}) {
  if (f.dynamic === 'summarizers') {
    const ids = Array.isArray(opts.summarizers) ? opts.summarizers : [];
    return [{ label: '默认摘要器', value: 'default' }, ...ids.filter((id) => id !== 'default').map((id) => ({ label: id, value: id }))];
  }
  if (f.dynamic === 'embeddings') {
    const ids = Array.isArray(opts.embeddings) ? opts.embeddings : [];
    // 视图 schema 的 select 选项值必须非空：无 Provider 时返回空列表，界面显示只读「未配置 Provider」。
    return ids.map((id) => ({ label: id, value: id }));
  }
  return f.options ? f.options.map((o) => ({ ...o })) : undefined;
}

export function settingsModel(configInput, opts = {}) {
  const cfg = configInput?.version === 4 ? clone(configInput) : migrateConfig(configInput).config;
  const info = opts.maintenance ?? {};
  const embeddings = Array.isArray(opts.embeddings) ? opts.embeddings : [];
  const secretInfo = opts.secret ?? { configured: false, masked: '' };
  const sections = SETTINGS_SECTIONS.map((section) => ({
    id: section.id,
    title: section.title,
    description: section.description,
    fields: SETTINGS_FIELDS.filter((f) => f.section === section.id).map((f) => {
      const maintenanceValue = f.section === 'maintenance' ? (info[f.path.slice('maintenance.'.length)] ?? '') : undefined;
      const isSecret = Boolean(f.secret);
      const value = isSecret
        ? ''
        : (f.section === 'maintenance' ? maintenanceValue : getByPath(cfg, f.path));
      return {
        path: f.path, section: f.section, label: f.label, description: f.description, type: f.type,
        value,
        default: isSecret ? '' : (f.section === 'maintenance' ? '' : getByPath(DEFAULT_CONFIG, f.path)),
        ...(f.options || f.dynamic ? { options: resolveOptions(f, opts) } : {}),
        ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}),
        ...(f.step !== undefined ? { step: f.step } : {}), ...(f.maxLength !== undefined ? { maxLength: f.maxLength } : {}),
        advanced: Boolean(f.advanced), secret: isSecret, readOnly: Boolean(f.readOnly),
        ...(isSecret ? {
          writeOnly: true,
          configured: Boolean(secretInfo.configured),
          masked: typeof secretInfo.masked === 'string' ? secretInfo.masked : '',
        } : {}),
      };
    }),
  }));
  const enabled = cfg.vector?.enabled === 'auto';
  const provider = cfg.vector?.provider || '';
  const providerRegistered = provider !== '' && embeddings.includes(provider);
  const active = enabled && providerRegistered;
  const vectorStatus = {
    enabled, mode: cfg.vector?.enabled ?? 'off', provider, providerRegistered, active,
    providers: [...embeddings], available: embeddings.length > 0,
    text: embeddings.length === 0
      ? '未配置 Provider（向量检索不可用）'
      : (enabled ? (providerRegistered ? `已启用 · ${provider}` : '已启用但 Provider 未注册') : `已关闭 · 可用 Provider ${embeddings.length} 个`),
  };
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION, sections, status: { vector: vectorStatus },
    secret: { configured: Boolean(secretInfo.configured), masked: typeof secretInfo.masked === 'string' ? secretInfo.masked : '' },
  };
}

/** 严格 patch 校验与应用：拒绝未知路径、只读路径、类型/范围错误，整体不保存。密钥字段只收集不写 config。 */
export function validateSettingsPatch(currentInput, patch, opts = {}) {
  const errors = [];
  const secretUpdates = [];
  const current = currentInput?.version === 4 ? clone(currentInput) : migrateConfig(currentInput).config;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, config: current, errors: ['patch 必须是对象'], secrets: [] };
  const leaves = [];
  const walk = (obj, prefix) => {
    for (const [key, value] of Object.entries(obj)) {
      const path = prefix ? `${prefix}.${key}` : key;
      const f = FIELD_BY_PATH.get(path);
      if (f) {
        if (value !== null && typeof value === 'object') { errors.push(`${path} 类型错误`); continue; }
        if (f.readOnly) { errors.push(`只读设置不可修改: ${path}`); continue; }
        leaves.push({ field: f, path, value });
      } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walk(value, path);
      } else {
        errors.push(`未知设置路径: ${path}`);
      }
    }
  };
  walk(patch, '');
  const next = clone(current);
  for (const { field: f, path, value } of leaves) {
    let ok = true;
    if (f.secret) {
      const checkedSecret = validateSecretValue(value, { allowEmpty: true });
      if (!checkedSecret.ok) { errors.push(`${path} 格式无效：${checkedSecret.reason}`); ok = false; }
      else secretUpdates.push({ path, value: checkedSecret.value });
      continue;
    }
    if (f.type === 'enum') {
      const allowed = resolveOptions(f, opts).map((o) => o.value);
      if (!allowed.includes(value)) { errors.push(`${path} 取值无效`); ok = false; }
    } else if (f.type === 'number' || f.type === 'integer') {
      if (typeof value !== 'number' || !Number.isFinite(value)) { errors.push(`${path} 必须是数字`); ok = false; }
      else if (f.type === 'integer' && !Number.isInteger(value)) { errors.push(`${path} 必须是整数`); ok = false; }
      else if (f.min !== undefined && value < f.min) { errors.push(`${path} 不能小于 ${f.min}`); ok = false; }
      else if (f.max !== undefined && value > f.max) { errors.push(`${path} 不能大于 ${f.max}`); ok = false; }
    } else if (f.type === 'boolean') {
      if (typeof value !== 'boolean') { errors.push(`${path} 必须是布尔值`); ok = false; }
    } else if (f.type === 'text') {
      if (typeof value !== 'string') { errors.push(`${path} 必须是字符串`); ok = false; }
      else if (f.maxLength !== undefined && value.length > f.maxLength) { errors.push(`${path} 过长`); ok = false; }
      else if (f.pattern && !(f.allowEmpty && value === '') && !new RegExp(f.pattern).test(value)) { errors.push(`${path} 格式无效`); ok = false; }
    }
    if (ok) setByPath(next, path, value);
  }
  next.version = 4;
  if ('apiKey' in (next.usage?.balance ?? {})) delete next.usage.balance.apiKey;
  const optsFull = { summarizers: ['default', ...(Array.isArray(opts.summarizers) ? opts.summarizers : [])], ...(Array.isArray(opts.embeddings) ? { embeddingProviders: opts.embeddings } : {}) };
  const checked = validateConfig(next, optsFull);
  if (!checked.ok) errors.push(...checked.errors);
  return { ok: errors.length === 0, config: errors.length === 0 ? next : current, errors: [...new Set(errors)], secrets: errors.length === 0 ? secretUpdates : [] };
}

/** 原生表单提交值 → 嵌套 patch（按字段目录强制类型）。 */
export function patchFromFlatValues(value) {
  const raw = new Map();
  const visit = (v, prefix) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return;
    for (const [k, val] of Object.entries(v)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) { visit(val, prefix ? `${prefix}.${k}` : k); continue; }
      const candidates = [prefix ? `${prefix}.${k}` : k, k, String(k).replace(/^data\.settings\./, '').replace(/^settings\./, '').replace(/^data\./, '')];
      const hit = candidates.find((c) => FIELD_BY_PATH.has(c));
      if (hit) raw.set(hit, val);
    }
  };
  visit(value, '');
  const patch = {};
  for (const [path, rawValue] of raw.entries()) {
    const f = FIELD_BY_PATH.get(path);
    if (!f || f.readOnly) continue;
    let v = rawValue;
    if (f.type === 'number' || f.type === 'integer') v = rawValue === '' || rawValue === null || rawValue === undefined ? rawValue : Number(rawValue);
    else if (f.type === 'boolean') {
      if (typeof rawValue !== 'boolean') v = ['true', '1', 'on', 'yes'].includes(String(rawValue).toLowerCase());
    } else v = rawValue === null || rawValue === undefined ? rawValue : String(rawValue);
    setByPath(patch, path, v);
  }
  return patch;
}

/** 从完整 config 生成 patch（只含可编辑字段，类型来自字段目录；密钥字段永不包含）。 */
export function patchFromConfig(configInput) {
  const cfg = configInput?.version === 4 ? configInput : migrateConfig(configInput).config;
  const patch = {};
  for (const f of SETTINGS_FIELDS) {
    if (f.readOnly || f.secret) continue;
    setByPath(patch, f.path, clone(getByPath(cfg, f.path)));
  }
  return patch;
}

export function maintenanceInfo({ version = '0.2.1', dataRoot = '', lastSavedAt = '' } = {}) {
  return {
    version, apiVersion: API_VERSION, engineVersion: ENGINE_VERSION, configSchemaVersion: String(SCHEMA.config), dataRoot,
    lastSavedAt: lastSavedAt ? new Date(lastSavedAt).toLocaleString('zh-CN', { hour12: false }) : '—',
  };
}

export { defaultConfig };
