/** Stable projection of the existing flattened tree. Do not rebuild ancestry or
 * sort here: forks keep their original depth, parent links and relative order. */
export function projectConversationSections<T extends { conversation: { pinned?: boolean } }>(
	tree: readonly T[]
): { key: 'all' | 'pinned' | 'other'; items: T[] }[] {
	const pinned = tree.filter(({ conversation }) => conversation.pinned);
	if (!pinned.length) return [{ key: 'all', items: [...tree] }];
	const other = tree.filter(({ conversation }) => !conversation.pinned);
	return [
		{ key: 'pinned' as const, items: pinned },
		...(other.length ? [{ key: 'other' as const, items: other }] : [])
	];
}
