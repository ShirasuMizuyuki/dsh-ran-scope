/** 写作档：人物、伏笔、设定、文风与场景进度。 */
export const writing = {
  id: 'writing',
  label: '写作',
  tailProtect: 16,
  facts: ['CHARACTER', 'PLOT', 'SETTING', 'FORESHADOWING', 'STYLE', 'SCENE_STATE', 'USER_DIRECTIVE'],
  ledgerTemplate: () => ({
    work: '',
    chapter: '',
    sceneGoal: '',
    characters: [{ name: '', state: '', location: '', knows: '', relations: '' }],
    threads: { main: [], sub: [], open: [] },
    foreshadowing: [{ text: '', status: 'planted' }],
    settings: [{ text: '', locked: true }],
    style: { person: '', tense: '', tone: '', taboos: [] },
    sceneProgress: { done: [], nextBeat: '' },
  }),
  ledgerGuide: 'ledger 包含：work/chapter/sceneGoal；characters（name,state,location,knows,relations）；threads（main/sub/open）；foreshadowing（text,status=planted|open|paid）；settings（text,locked）；style（person,tense,tone,taboos）；sceneProgress（done,nextBeat）。',
  prompt: '写作档：保留人物状态、位置、知情与关系，主线/支线/未收线，伏笔 planted/open/paid，锁定设定，文风人称/时态/语气/禁忌，场景进度与下一拍。',
};
export default writing;
