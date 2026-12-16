/** DSH Go 原生视图：只做绑定渲染，数据来自 lib/ui/model.js 与 lib/settings 的同一设置目录。 */
export const bind = (path) => ({ $: `data.${path}` });
const panel = (children, title) => ({ v: 2, type: 'stack', title, children });
const keyValue = (items, limit = 24) => ({ type: 'keyValue', items: Array.isArray(items) ? items.slice(0, limit) : items });

/** TH-main 动作条：唯一「设置」入口打开 TH-settings 总体设置面板。 */
export const nativeActions = () => ({
  type: 'actions',
  items: [
    { label: '手动压缩', action: 'TH-action-compress', style: 'primary' },
    { label: '重算摘要', action: 'TH-action-recompress' },
    { label: '设置', action: 'TH-action-settings' },
  ],
});

export function mainView() {
  return panel([
    nativeActions(),
    { type: 'metric', label: '上下文压力', value: bind('main.pressureText'), caption: bind('main.summaryText') },
    { type: 'text', text: bind('main.profileText') },
    { type: 'text', text: bind('main.stateText'), tone: 'muted' },
    { type: 'text', text: '上下文构成', style: { weight: 'bold' } },
    keyValue(bind('main.breakdown.rows')),
    { type: 'text', text: '隔间', style: { weight: 'bold' } },
    { type: 'table', columns: ['隔间', '区间', '档位', '重要', '摘要', '节省', '状态'], rows: bind('main.compartmentRows') },
    { type: 'text', text: '记忆', style: { weight: 'bold' } },
    { type: 'text', text: bind('main.memoryText') },
    { type: 'text', text: '档位要点', style: { weight: 'bold' } },
    keyValue(bind('main.profileRows'), 12),
  ], '蓝镜');
}

export function usageView() {
  return panel([
    { type: 'text', text: bind('usage.updatedText'), tone: 'muted' },
    keyValue(bind('usage.totals'), 12),
    { type: 'text', text: '按模型', style: { weight: 'bold' } },
    { type: 'table', columns: ['模型', '调用', 'Token', '费用'], rows: bind('usage.modelRows') },
    { type: 'text', text: '按来源', style: { weight: 'bold' } },
    { type: 'table', columns: ['来源', '调用', 'Token', '费用'], rows: bind('usage.sourceRows') },
    { type: 'chart', kind: 'bar', categories: bind('usage.chart.categories'), series: [{ name: 'Token', values: bind('usage.chart.values') }] },
    { type: 'text', text: bind('usage.note'), tone: 'muted' },
    { type: 'text', text: bind('usage.ledgerText'), tone: 'muted' },
  ], '蓝镜用量');
}

export function contextView() {
  return panel([
    { type: 'metric', label: '上下文压力', value: bind('context.pressureText'), caption: bind('context.summaryText') },
    { type: 'text', text: bind('context.profileText') },
    { type: 'text', text: '构成', style: { weight: 'bold' } },
    keyValue(bind('context.breakdownRows')),
    { type: 'text', text: '隔间（最近 50 条）', style: { weight: 'bold' } },
    { type: 'table', columns: ['隔间', '区间', '档位', '重要', '摘要', '节省', '状态'], rows: bind('context.compartmentRows') },
    { type: 'text', text: '记忆', style: { weight: 'bold' } },
    keyValue(bind('context.memoryRows')),
    { type: 'text', text: '当前档位要点', style: { weight: 'bold' } },
    keyValue(bind('context.profileRows'), 12),
  ], '蓝镜上下文');
}

function fieldNode(field) {
  if (field.section === 'maintenance') {
    const key = field.path.slice('maintenance.'.length);
    return { type: 'keyValue', items: [{ label: field.label, value: bind(`maintenance.${key}`) }] };
  }
  const base = { label: field.label, bind: `data.settings.${field.path}` };
  if (field.type === 'enum') {
    if (!Array.isArray(field.options) || field.options.length === 0) return { type: 'textField', ...base, readOnly: true };
    return { type: 'select', ...base, options: field.options };
  }
  if (field.type === 'boolean') return { type: 'toggle', ...base };
  if (field.type === 'number' || field.type === 'integer') {
    return { type: 'number', ...base, ...(field.min !== undefined ? { min: field.min } : {}), ...(field.max !== undefined ? { max: field.max } : {}), ...(field.step !== undefined ? { step: field.step } : { step: 1 }) };
  }
  return { type: 'textField', ...base, ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}) };
}

/** 由 settingsModel() 生成的 TH-settings 视图；控件全部绑定 data.settings.*。 */
export function settingsView(model) {
  const sections = model?.sections ?? [];
  const editable = sections.filter((s) => s.id !== 'maintenance');
  const maintenance = sections.find((s) => s.id === 'maintenance');
  const formSections = editable.map((section) => {
    const children = [];
    for (const field of section.fields) {
      children.push(fieldNode(field));
      children.push({ type: 'text', text: field.description, tone: 'muted' });
    }
    return { type: 'collapsible', label: section.title, expanded: true, children };
  });
  const vectorSection = model?.status?.vector ?? {};
  return panel([
    { type: 'text', text: '总体设置 · 压缩、记忆、向量检索、命令与界面集中在这里', style: { weight: 'bold' } },
    { type: 'form', label: '总体设置', submit: 'TH-action-settings-save', submitLabel: '保存设置', children: formSections },
    { type: 'text', text: '向量 Provider 状态', style: { weight: 'bold' } },
    { type: 'text', text: bind('vectorStatus.text'), tone: 'muted' },
    { type: 'actions', items: [
      { label: '测试向量', action: 'TH-action-vector-test' },
      { label: '重建索引', action: 'TH-action-vector-rebuild' },
    ] },
    ...(maintenance ? [{ type: 'text', text: maintenance.title, style: { weight: 'bold' } }, ...maintenance.fields.map((f) => fieldNode(f))] : []),
    { type: 'callout', text: '恢复默认会先备份当前配置，再恢复全部默认值。', tone: 'warn' },
    { type: 'confirm', id: 'TH-action-settings-reset', confirmLabel: '确认重置', cancelLabel: '取消' },
  ], '蓝镜设置');
}
