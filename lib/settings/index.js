import { DEFAULT_CONFIG, defaultConfig, validateConfig, migrateConfig, clone, SCHEMA, BALANCE_PROVIDER_IDS } from '../stores/schema.js';
import { validateSecretValue } from '../stores/secret-store.js';
import { API_VERSION, ENGINE_VERSION } from '../api/capabilities.js';
import { PACKAGE_VERSION } from '../core/version.js';

export const SETTINGS_SCHEMA_VERSION = 5;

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
  balanceProvider: BALANCE_PROVIDER_IDS.map((value) => ({
    value,
    label: value === 'deepseek' ? 'DeepSeek 官方' : (value === 'kimi' ? 'Kimi（Moonshot）官方' : value),
  })),
};

export const SETTINGS_SECTIONS = [
  { id: 'compression', title: '压缩设置', description: '自动/手动压缩的触发、尾部保护、预算与摘要器' },
  { id: 'memory', title: '记忆设置', description: '自动提升阈值与检索条数' },
  { id: 'vector', title: '向量检索', description: '可选 Provider 与检索参数；未注册 Provider 时不可启用' },
  { id: 'commands', title: '命令与界面', description: '斜杠命令 canonical 名称与 PNG 导出开关' },
  { id: 'usage', title: '用量与余额', description: '仅支持 DeepSeek 与 Kimi（Moonshot）官方余额；密钥只存本机保险库' },
  { id: 'sessions', title: '会话管理', description: '安全删除接缝与已删除会话残留清理的危险操作授权' },
  { id: 'storage', title: '备份与存储', description: '设置保险库轮换备份数量与外部镜像开关' },
  { id: 'maintenance', title: '维护', description: '版本、设置保险库、备份与恢复默认设置' },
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
  field('usage.balance.provider', 'usage', '余额提供方', '仅支持 DeepSeek 官方与 Kimi（Moonshot）官方余额查询；其它来源会安全降级为不支持', 'enum', { options: OPT.balanceProvider }),
  field('usage.balance.relayName', 'usage', '中转站显示名', '可选显示名，留空使用 Provider 默认名称（最多 64 字符）', 'text', { maxLength: 64, allowEmpty: true }),
  field('usage.balance.refreshSec', 'usage', '自动刷新间隔（秒）', '两次自动余额查询的最短间隔（60..86400）', 'integer', { min: 60, max: 86400 }),
  field('usage.balance.apiKey', 'usage', '手动 API Key', '仅用于当前选中的官方余额提供方（DeepSeek 或 Kimi）。密钥只存本机保险库，只写不回显，留空保存会清除当前 Provider 密钥', 'text', { maxLength: 256, secret: true, writeOnly: true, allowEmpty: true }),
  // 会话管理授权
  field('sessions.manage', 'sessions', '启用会话管理', '在设置面板显示会话删除与残留清理区', 'boolean'),
  field('sessions.allowTombstonePurge', 'sessions', '允许清理墓碑槽', '删除墓碑槽会失去「已删会话 ID 不可复用」保证，需显式开启并二次确认', 'boolean'),
  field('sessions.allowWorkspaceFix', 'sessions', '允许修复 workspace.json', '清理 workspace.json 中指向不存在会话的孤儿 ID，DSH 运行时需强制确认', 'boolean'),
  // 备份与存储
  field('storage.backupKeep', 'storage', '轮换保留份数', '每个类别（config / secrets）保留最近多少份备份（1..20）', 'integer', { min: 1, max: 20 }),
  field('storage.mirrorBackup', 'storage', '外部镜像备份', '保存成功后同步到 $HOME/.dsh-ran-scope-backup/settings/，失败不影响主保存', 'boolean'),
  // 维护（只读）
  field('maintenance.version', 'maintenance', '版本', '当前插件版本', 'text', { readOnly: true }),
  field('maintenance.apiVersion', 'maintenance', 'API 版本', '公共 API 语义化版本', 'text', { readOnly: true }),
  field('maintenance.engineVersion', 'maintenance', '引擎版本', '核心引擎版本', 'text', { readOnly: true }),
  field('maintenance.configSchemaVersion', 'maintenance', '配置 schema', '当前配置 schema 版本', 'text', { readOnly: true }),
  field('maintenance.dataRoot', 'maintenance', '运行缓存目录', 'v5 运行缓存目录（可再生成的运行数据）', 'text', { readOnly: true }),
  field('maintenance.settingsVault', 'maintenance', '设置保险库', '持久配置与密钥保存位置状态（含修订号）', 'text', { readOnly: true }),
  field('maintenance.vaultDir', 'maintenance', '设置保险库目录', '配置与密钥的持久目录', 'text', { readOnly: true }),
  field('maintenance.mirrorStatus', 'maintenance', '镜像备份', '外部镜像目录同步状态', 'text', { readOnly: true }),
  field('maintenance.backupCount', 'maintenance', '备份数量', '保险库与镜像中的轮换备份总数', 'text', { readOnly: true }),
  field('maintenance.backupBytes', 'maintenance', '备份体积', '轮换备份占用空间', 'text', { readOnly: true }),
  field('maintenance.legacyBackupCount', 'maintenance', '旧路径遗留', '旧 cache 路径中可清理的遗留文件数', 'text', { readOnly: true }),
  field('maintenance.vaultNotice', 'maintenance', '备份提示', '恢复/镜像/损伤警告摘要', 'text', { readOnly: true }),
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
  const cfg = configInput?.version === 5 ? clone(configInput) : migrateConfig(configInput).config;
  const info = opts.maintenance ?? {};
  const embeddings = Array.isArray(opts.embeddings) ? opts.embeddings : [];
  const selectedProvider = cfg.usage?.balance?.provider ?? 'deepseek';
  const secretAll = opts.secrets && typeof opts.secrets === 'object' ? opts.secrets : {};
  const selectedSecret = secretAll[selectedProvider] ?? opts.secret ?? { configured: false, masked: '' };
  const secretInfo = {
    configured: Boolean(selectedSecret.configured),
    masked: typeof selectedSecret.masked === 'string' ? selectedSecret.masked : '',
    provider: selectedProvider,
  };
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
    sessionsManage: cfg.sessions?.manage !== false,
    secret: secretInfo,
  };
}

/** 严格 patch 校验与应用：拒绝未知路径、只读路径、类型/范围错误，整体不保存。密钥字段只收集不写 config。 */
export function validateSettingsPatch(currentInput, patch, opts = {}) {
  const errors = [];
  const secretUpdates = [];
  const current = currentInput?.version === 5 ? clone(currentInput) : migrateConfig(currentInput).config;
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
      // 动态 Provider 列表为空时 '' 表示“未选择”，是合法持久化值；不能让空列表阻断整份设置保存。
      const emptyDynamic = value === '' && f.dynamic === 'embeddings';
      if (!allowed.includes(value) && !emptyDynamic) { errors.push(`${path} 取值无效`); ok = false; }
    } else if (f.type === 'number' || f.type === 'integer') {
      if (typeof value !== 'number' || !Number.isFinite(value)) { errors.push(`${path} 不是有效数字`); ok = false; }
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
  next.version = SCHEMA.config;
  if ('apiKey' in (next.usage?.balance ?? {})) delete next.usage.balance.apiKey;
  const optsFull = { summarizers: ['default', ...(Array.isArray(opts.summarizers) ? opts.summarizers : [])], ...(Array.isArray(opts.embeddings) ? { embeddingProviders: opts.embeddings } : {}) };
  const checked = validateConfig(next, optsFull);
  if (!checked.ok) errors.push(...checked.errors);
  const selectedProvider = next.usage?.balance?.provider ?? 'deepseek';
  return {
    ok: errors.length === 0,
    config: errors.length === 0 ? next : current,
    errors: [...new Set(errors)],
    secrets: errors.length === 0 ? secretUpdates.map((u) => ({ ...u, provider: selectedProvider })) : [],
  };
}

/** 原生表单提交值 → 嵌套 patch（按字段目录强制类型）。 */
export function patchFromFlatValues(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  const raw = new Map();
  /** 允许任意提交包装层（data.settings / settings / values / fields / value…），按字段目录后缀匹配。 */
  const fieldPathOf = (path) => {
    const parts = String(path).split('.');
    for (let i = 0; i < parts.length; i += 1) {
      const suffix = parts.slice(i).join('.');
      if (FIELD_BY_PATH.has(suffix)) return suffix;
    }
    return undefined;
  };
  const visit = (v, prefix) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return;
    for (const [k, val] of Object.entries(v)) {
      const full = prefix ? `${prefix}.${k}` : String(k);
      if (val && typeof val === 'object' && !Array.isArray(val)) { visit(val, full); continue; }
      // 原生表单可能提交嵌套对象（data.settings.engine.enabled）、包装对象或扁平键。
      const hit = fieldPathOf(full) ?? fieldPathOf(String(k));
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

const formatBytes = (n) => {
  let value = Number(n) || 0;
  if (value < 0) value = 0;
  for (const unit of ['B', 'KiB', 'MiB', 'GiB']) {
    if (value < 1024 || unit === 'GiB') return unit === 'B' ? `${Math.round(value)} B` : `${value.toFixed(1)} ${unit}`;
    value /= 1024;
  }
  return `${value.toFixed(1)} GiB`;
};

export function maintenanceInfo({
  version = PACKAGE_VERSION, dataRoot = '', lastSavedAt = '', vault = {},
} = {}) {
  const vaultState = { ok: '正常', recovered: '已从备份恢复', warning: '有警告' }[vault.settingsVault] ?? '正常';
  const mirrorState = { ok: '正常', disabled: '已停用', missing: '缺失', error: '异常', stale: '落后' }[vault.mirrorStatus] ?? '—';
  const warnings = Array.isArray(vault.warnings) && vault.warnings.length > 0 ? vault.warnings.join('；') : '—';
  return {
    version, apiVersion: API_VERSION, engineVersion: ENGINE_VERSION, configSchemaVersion: String(SCHEMA.config), dataRoot,
    settingsVault: `${vaultState}（修订 ${Number(vault.revision) || 0}）`,
    vaultDir: vault.vaultDir || '—',
    mirrorStatus: mirrorState,
    backupCount: String(Number(vault.backupCount) || 0),
    backupBytes: formatBytes(vault.backupBytes || 0),
    legacyBackupCount: String(Number(vault.legacyBackupCount) || 0),
    vaultNotice: warnings,
    lastSavedAt: lastSavedAt ? new Date(lastSavedAt).toLocaleString('zh-CN', { hour12: false }) : '—',
  };
}

export { defaultConfig };
