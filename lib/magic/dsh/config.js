/**
 * 旧版 `tags.retentionDays` 检测器。schema 已不再声明 `tags`，
 * 但 schemastery 会保留未声明的键，因此旧 profile 仍可能携带
 * 该块。它是数据而非设置：仅当值存在时
 * 返回警告，绝不为缺席或空块返回。每进程一次
 * 的锁存由挂载路径负责。
 */
export function legacyTagsRetentionWarning(config) {
    const legacy = config.tags;
    if (legacy?.retentionDays === undefined)
        return undefined;
    return 'magic-context dsh adapter: tags.retentionDays is deprecated and ignored; tag rows are no longer pruned by age. Remove the tags block from the profile.';
}
