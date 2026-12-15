export function tagPrefix(tagNumber) {
    return `§${tagNumber}§ `;
}
/** 为一个会话中的一个目标分配 tag（幂等）。 */
export function ensureTag(stores, sessionId, target, now = Date.now()) {
    return stores.allocateTag(sessionId, target, now);
}
