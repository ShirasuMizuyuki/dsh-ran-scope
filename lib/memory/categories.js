export const MEMORY_CATEGORIES = ['CHARACTER', 'PLOT', 'SETTING', 'FORESHADOWING', 'STYLE', 'SCENE_STATE', 'EDIT_ISSUE', 'CODE_STATE', 'CODE_DECISION', 'CODE_TEST', 'KNOWN_ISSUE', 'USER_DIRECTIVE'];
export const isMemoryCategory = (category) => typeof category === 'string' && MEMORY_CATEGORIES.includes(category);
