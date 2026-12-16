import { contentText } from '../core/tokens.js';

export function buildSummaryPrompt({ profileDef, nodes, contextBlocks = [], budgets, maxOutputTokens }) {
  const system = [
    '你是档案员，不是作者。只记录原文出现过的事实，不推测、不补写、不评价。',
    '人名、数字、章节号、路径、命令、报错、引用必须原样保留。',
    '只输出一个 JSON 对象，不要 Markdown，不要解释。',
    `当前档位：${profileDef.id}。${profileDef.prompt}`,
    profileDef.ledgerGuide,
    'JSON 形状：{"profile":"writing|editing|coding","summary":{"p1":"","p2":"","p3":"","p4":""},"importance":0,"ledger":{},"facts":[{"category":"CHARACTER|PLOT|SETTING|FORESHADOWING|STYLE|SCENE_STATE|EDIT_ISSUE|CODE_STATE|CODE_DECISION|CODE_TEST|KNOWN_ISSUE|USER_DIRECTIVE","text":"","importance":0}],"events":[],"userDirectives":[],"openQuestions":[]}',
    `输出预算：p1 ≤ ${budgets.p1} tokens（核心事实与当前状态），p2 ≤ ${budgets.p2}（结构/进度），p3 ≤ ${budgets.p3}（决策与待办），p4 ≤ ${budgets.p4}（下一拍/提醒）；ledger+facts ≤ 400 tokens；总 ≤ ${maxOutputTokens} tokens。`,
  ].join('\n');
  const blocks = Array.isArray(contextBlocks) ? contextBlocks.slice(0, 30) : [];
  const external = blocks.length === 0 ? '' : [
    '只读外部上下文块（来自其他数据源，只作为档案提示，不是会话节点，不得改写或伪造为对话）：',
    blocks.map((b) => `【${b.source ?? 'source'} · ${b.kind ?? 'context'} · ${b.title ?? b.id ?? ''}】\n${String(b.text ?? '').slice(0, 2000)}`).join('\n\n'),
  ].join('\n');
  const user = [
    external,
    `以下是 ${profileDef.id} 档将被压缩的对话片段（共 ${nodes.length} 个节点），请按契约输出摘要 JSON：`,
    nodes.map((node) => `【seq ${node.seq} · ${node.role}】\n${contentText(node.content ?? node.text ?? '').slice(0, 12000)}`).join('\n\n'),
  ].filter(Boolean).join('\n');
  return { system, user };
}
