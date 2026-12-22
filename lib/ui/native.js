/** DSH Go 原生视图：只做绑定渲染，数据来自 lib/ui/model.js 与 lib/settings 的同一设置目录。 */
export const bind = (path) => ({ $: `data.${path}` });
const panel = (children, title) => ({ v: 2, type: 'stack', title, children });
const keyValue = (items, limit = 24) => ({ type: 'keyValue', items: Array.isArray(items) ? items.slice(0, limit) : items });

/** TH-main 压缩功能区：手动压缩与重算摘要同组；设置按钮单独在面板最底部。 */
export const compressionActions = () => ({
  type: 'actions',
  items: [
    { label: '手动压缩', action: 'TH-action-compress', style: 'primary' },
    { label: '重算摘要', action: 'TH-action-recompress' },
  ],
});
export const settingsActionsRow = () => ({
  type: 'actions',
  items: [{ label: '设置', action: 'TH-action-settings' }],
});

const donutChart = (prefix) => ({
  type: 'chart', kind: 'donut',
  categories: bind(`${prefix}.breakdown.chart.categories`),
  series: [{ name: '上下文构成', values: bind(`${prefix}.breakdown.chart.values`) }],
  caption: '上下文构成（五项合计）',
});

export function mainView() {
  return panel([
    { type: 'metric', label: '上下文压力', value: bind('main.pressureText'), caption: bind('main.summaryText') },
    { type: 'text', text: bind('main.profileText') },
    { type: 'text', text: bind('main.stateText'), tone: 'muted' },
    compressionActions(),
    { type: 'text', text: '上下文构成', style: { weight: 'bold' } },
    keyValue(bind('main.breakdown.rows')),
    donutChart('main'),
    { type: 'text', text: '隔间', style: { weight: 'bold' } },
    { type: 'table', columns: ['隔间', '区间', '档位', '重要', '摘要', '节省', '状态'], rows: bind('main.compartmentRows') },
    { type: 'text', text: '记忆', style: { weight: 'bold' } },
    { type: 'text', text: bind('main.memoryText') },
    { type: 'text', text: '档位要点', style: { weight: 'bold' } },
    keyValue(bind('main.profileRows'), 12),
    settingsActionsRow(),
  ], '蓝镜');
}

export function usageView() {
  return panel([
    { type: 'metric', label: bind('usage.balance.titleText'), value: bind('usage.balance.valueText'), caption: bind('usage.balance.caption') },
    { type: 'text', text: bind('usage.balance.detailText'), tone: 'muted' },
    { type: 'actions', items: [
      { label: '刷新余额', action: 'TH-action-balance-refresh', style: 'primary' },
      { label: '设置', action: 'TH-action-settings' },
    ] },
    { type: 'text', text: bind('usage.updatedText'), tone: 'muted' },
    keyValue(bind('usage.totals'), 12),
    { type: 'text', text: '按模型', style: { weight: 'bold' } },
    { type: 'table', columns: ['模型', '调用', 'Token', '费用'], rows: bind('usage.modelRows') },
    { type: 'text', text: '按来源', style: { weight: 'bold' } },
    { type: 'table', columns: ['来源', '调用', 'Token', '费用'], rows: bind('usage.sourceRows') },
    { type: 'chart', kind: 'bar', categories: bind('usage.chart.categories'), series: [{ name: 'Token', values: bind('usage.chart.values') }] },
    { type: 'text', text: bind('usage.note'), tone: 'muted' },
    { type: 'text', text: bind('usage.balance.note'), tone: 'muted' },
    { type: 'text', text: bind('usage.ledgerText'), tone: 'muted' },
  ], '蓝镜用量');
}

export function contextView() {
  return panel([
    { type: 'metric', label: '上下文压力', value: bind('context.pressureText'), caption: bind('context.summaryText') },
    { type: 'text', text: bind('context.profileText') },
    { type: 'text', text: '构成', style: { weight: 'bold' } },
    keyValue(bind('context.breakdownRows')),
    donutChart('context'),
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

/** 设置保险库备份区：盘点/立即备份/清理/恢复（清理与恢复带确认节点）。 */
function backupNodes() {
  return [
    { type: 'text', text: bind('backups.summaryText'), tone: 'muted' },
    { type: 'keyValue', items: bind('backups.rows') },
    { type: 'actions', items: [{ label: '立即备份', action: 'TH-action-settings-backup-now' }] },
    { type: 'confirm', id: 'TH-action-settings-backup-clean', confirmLabel: '确认清理旧备份', cancelLabel: '取消' },
    { type: 'confirm', id: 'TH-action-settings-backup-restore', confirmLabel: '确认恢复最近备份', cancelLabel: '取消' },
  ];
}

/** 会话管理区：会话删除 + 已删除会话残留清理（仍在 TH-settings 面板内，不新增面板）。 */
function sessionManageNodes() {
  return [
    { type: 'callout', text: '删除不可恢复；仅由宿主安全接缝执行；运行中会话会被拒绝。', tone: 'warn' },
    { type: 'text', text: bind('sessions.statusText'), tone: 'muted' },
    { type: 'options', id: 'TH-action-session-select', multi: true, selected: bind('sessions.selected'), options: bind('sessions.options') },
    { type: 'table', columns: ['标题', 'ID', '工作区', '更新时间', '大小', '状态'], rows: bind('sessions.rows') },
    { type: 'actions', items: [
      { label: '上一页', action: 'TH-action-session-page-prev' },
      { label: '下一页', action: 'TH-action-session-page-next' },
      { label: '刷新列表', action: 'TH-action-session-scan' },
    ] },
    { type: 'text', text: bind('sessions.pageText'), tone: 'muted' },
    { type: 'text', text: bind('sessions.resultText'), tone: 'muted' },
    { type: 'keyValue', items: bind('sessions.resultRows') },
    { type: 'confirm', id: 'TH-action-session-delete', confirmLabel: '确认删除', cancelLabel: '取消' },
    { type: 'callout', text: '残留清理默认只检查不改文件；L2/L3 需先开启对应危险授权并二次确认，risky 项只报告不清理。', tone: 'info' },
    { type: 'text', text: bind('residues.statusText'), tone: 'muted' },
    { type: 'keyValue', items: bind('residues.summaryRows') },
    { type: 'table', columns: ['类别', '级别', '数量', '占用', '说明'], rows: bind('residues.itemRows') },
    { type: 'options', id: 'TH-action-session-residue-select', multi: true, selected: bind('residues.selected'), options: bind('residues.options') },
    { type: 'actions', items: [
      { label: '上一页', action: 'TH-action-session-residue-page-prev' },
      { label: '下一页', action: 'TH-action-session-residue-page-next' },
      { label: '重新体检', action: 'TH-action-session-residue-scan' },
    ] },
    { type: 'text', text: bind('residues.pageText'), tone: 'muted' },
    { type: 'confirm', id: 'TH-action-session-residue-clean', confirmLabel: '确认清理所选', cancelLabel: '取消' },
    { type: 'text', text: bind('residues.resultText'), tone: 'muted' },
    { type: 'keyValue', items: bind('residues.resultRows') },
  ];
}

/** 由 settingsModel() 生成的 TH-settings 视图；控件全部绑定 data.settings.*。 */
export function settingsView(model) {
  const sections = model?.sections ?? [];
  const editable = sections.filter((s) => s.id !== 'maintenance');
  const maintenance = sections.find((s) => s.id === 'maintenance');
  const secretFields = [];
  const formSections = editable.map((section) => {
    const children = [];
    const passive = [];
    for (const field of section.fields) {
      // 面板总输入控件上限 32：高级/只读字段在 Go 侧以只读 keyValue 展示（网页仍可编辑全部字段）。
      if (field.advanced || field.readOnly) {
        passive.push({ label: field.label, value: bind(`settings.${field.path}`) });
        continue;
      }
      if (field.section === 'maintenance') continue;
      // 密钥单独成表单，避免每次保存其它设置时把只写字段的空值误当成“清除密钥”。
      if (field.secret) { secretFields.push(field); continue; }
      children.push(fieldNode(field));
      children.push({ type: 'text', text: field.description, tone: 'muted' });
    }
    if (passive.length > 0) children.push({ type: 'keyValue', items: passive });
    return { type: 'collapsible', label: section.title, expanded: true, children };
  });
  const secretForm = secretFields.length === 0 ? [] : [
    { type: 'text', text: '余额 API Key（只写不回显）', style: { weight: 'bold' } },
    { type: 'form', label: '余额 API Key', submit: 'TH-action-settings-save', submitLabel: '保存密钥', children: secretFields.flatMap((field) => ([
      fieldNode(field),
      { type: 'text', text: field.description, tone: 'muted' },
      { type: 'text', text: field.configured ? `已配置 · ${field.masked || '已保存'}` : '未配置（留空保存会清除已存密钥）', tone: 'muted' },
    ])) },
  ];
  return panel([
    { type: 'text', text: '总体设置 · 压缩、记忆、向量检索、命令与界面、用量与余额、会话管理集中在这里', style: { weight: 'bold' } },
    { type: 'form', label: '总体设置', submit: 'TH-action-settings-save', submitLabel: '保存设置', children: formSections },
    ...secretForm,
    { type: 'text', text: '向量 Provider 状态', style: { weight: 'bold' } },
    { type: 'text', text: bind('vectorStatus.text'), tone: 'muted' },
    { type: 'actions', items: [
      { label: '测试向量', action: 'TH-action-vector-test' },
      { label: '重建索引', action: 'TH-action-vector-rebuild' },
    ] },
    ...(model?.sessionsManage === false ? [] : [{ type: 'collapsible', label: '会话管理', expanded: true, children: sessionManageNodes() }]),
    { type: 'collapsible', label: '设置备份', expanded: true, children: backupNodes() },
    ...(maintenance ? [
      { type: 'text', text: maintenance.title, style: { weight: 'bold' } },
      { type: 'keyValue', items: maintenance.fields.map((f) => ({ label: f.label, value: bind(`maintenance.${f.path.slice('maintenance.'.length)}`) })) },
    ] : []),
    { type: 'callout', text: '恢复默认会先备份当前配置，再恢复全部默认值。', tone: 'warn' },
    { type: 'confirm', id: 'TH-action-settings-reset', confirmLabel: '确认重置', cancelLabel: '取消' },
  ], '蓝镜设置');
}
