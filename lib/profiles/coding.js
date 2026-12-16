/** 编程档：任务状态、改动文件、命令、报错、决策、测试与环境。 */
export const coding = {
  id: 'coding',
  label: '编程',
  tailProtect: 8,
  facts: ['CODE_STATE', 'CODE_DECISION', 'CODE_TEST', 'KNOWN_ISSUE', 'USER_DIRECTIVE'],
  ledgerTemplate: () => ({
    goal: '',
    state: { done: [], doing: [], blocked: [] },
    files: [{ path: '', change: '', reason: '' }],
    commands: [{ cmd: '', exit: 0, note: '' }],
    errors: [{ text: '', tried: '', resolved: false }],
    decisions: [{ what: '', why: '', alternative: '' }],
    tests: [{ what: '', result: '' }],
    env: { deps: [], config: [] },
    nextSteps: [],
    knownIssues: [],
  }),
  ledgerGuide: 'ledger 严格使用：goal；state（done/doing/blocked 数组）；files（path,change,reason）；commands（cmd,exit,note）；errors（text,tried,resolved）；decisions（what,why,alternative）；tests（what,result）；env（deps,config）；nextSteps；knownIssues。路径、命令、报错原文、标识符、版本号必须原样保留，不得改写。',
  prompt: '编程档：保留当前任务目标、done/doing/blocked、改动文件 path/change/reason、命令 cmd/exit/note、报错原文 text/tried/resolved、决策 what/why/alternative、测试结果、依赖配置、下一步与已知问题。路径、命令、报错原文、标识符、版本号不得改写。',
};
export default coding;
