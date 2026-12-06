/** Preview/HTML clipboard must not freeze an in-flight text opacity. Work only
 * on a detached clone, never on selected/live renderer nodes. */
export function settleMotionClone<T extends HTMLElement>(clone: T): T {
	for (const span of clone.querySelectorAll<HTMLElement>(
		'[data-motion-reveal], [data-motion-settled], [data-motion-leaf]'
	))
		span.replaceWith(...span.childNodes);
	const comments = clone.ownerDocument.createTreeWalker(clone, 128 /* SHOW_COMMENT */);
	const sourceMarkers: Comment[] = [];
	while (comments.nextNode()) {
		const comment = comments.currentNode as Comment;
		if (comment.data.startsWith('llampart-source:') || comment.data === '/llampart-source')
			sourceMarkers.push(comment);
	}
	for (const comment of sourceMarkers) comment.remove();
	return clone;
}
export function settledPresentationHtml(node: HTMLElement): string {
	return settleMotionClone(node.cloneNode(true) as HTMLElement).outerHTML;
}
