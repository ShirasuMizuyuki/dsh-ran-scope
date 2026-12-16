/** 编辑档：编辑目标、问题清单、改动记录、约束与连续性。 */
export const editing = {
  id: 'editing',
  label: '编辑',
  tailProtect: 12,
  facts: ['EDIT_ISSUE', 'CHARACTER', 'PLOT', 'SETTING', 'FORESHADOWING', 'STYLE', 'SCENE_STATE', 'USER_DIRECTIVE'],
  ledgerTemplate: () => ({
    work: '',
    chapter: '',
    revision: '',
    goal: '',
    issues: [{ id: '', location: '', problem: '', status: 'open', fix: '' }],
    changes: [{ location: '', before: '', after: '', reason: '' }],
    constraints: { locked: [], style: [], taboos: [] },
    continuity: [{ subject: '', state: '', pending: '' }],
    decisions: [{ what: '', why: '' }],
    pending: [],
  }),
  ledgerGuide: 'ledger 包含：work/chapter/revision/goal；issues（id,location,problem,status=open|fixed|deferred,fix）；changes（location,before,after,reason）；constraints（locked,style,taboos）；continuity（subject,state,pending）；decisions（what,why）；pending。',
  prompt: '编辑档：保留 revision、编辑目标、issues 状态（open/fixed/deferred）与改法、changes 原文与改后、禁改与文风约束、连续性待核对、决定与待办。',
};
export default editing;
