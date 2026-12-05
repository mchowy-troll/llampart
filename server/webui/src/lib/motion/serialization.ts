/** Preview/HTML clipboard must not freeze an in-flight text opacity. Work only
 * on a detached clone, never on selected/live renderer nodes. */
export function settleMotionClone<T extends HTMLElement>(clone: T): T {
	for (const span of clone.querySelectorAll<HTMLElement>(
		'[data-motion-reveal], [data-motion-leaf]'
	))
		span.replaceWith(...span.childNodes);
	return clone;
}
export function settledPresentationHtml(node: HTMLElement): string {
	return settleMotionClone(node.cloneNode(true) as HTMLElement).outerHTML;
}
