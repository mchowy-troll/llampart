/** Material-aware projection within an explicitly supplied presentation owner.
 * Glass and every ancestor of glass are excluded. No clipping, DOM replacement
 * or foreign animations. Direct text in a glass control stays immediately
 * readable; safe icon/label descendants can enter. This is not a text fallback. */
export function safeMotionSurfaces(owner: HTMLElement): HTMLElement[] {
	const view = owner.ownerDocument?.defaultView;
	if (!view || !owner.children) return [owner];
	const glass = new WeakMap<Element, boolean>();
	const delegated = (node: Element) =>
		node !== owner &&
		(node.tagName === 'IMG' ||
			node.hasAttribute('data-motion-deferred-surface') ||
			node.hasAttribute('data-motion-content-id'));
	function classify(node: Element): boolean {
		if (delegated(node)) {
			glass.set(node, true);
			return true;
		}
		const css = view!.getComputedStyle(node);
		const prefixed = css.getPropertyValue('-webkit-backdrop-filter');
		const own =
			(!!css.backdropFilter && css.backdropFilter !== 'none') ||
			(!!prefixed && prefixed !== 'none');
		const nested =
			node.namespaceURI === 'http://www.w3.org/2000/svg'
				? false
				: [...node.children].map(classify).some(Boolean);
		glass.set(node, own || nested);
		return own || nested;
	}
	classify(owner);
	const targets: HTMLElement[] = [];
	function project(node: Element) {
		if (delegated(node)) return;
		if (!glass.get(node)) {
			targets.push(node as HTMLElement);
			return;
		}
		for (const child of node.children) project(child);
	}
	project(owner);
	return targets;
}
