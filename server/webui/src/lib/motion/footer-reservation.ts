/** Reserve the measured, naturally wrapping absolute footer before paint. This
 * does not animate/set the bubble's height or clip content, focus or tooltips. */
export function reserveFooter(node: HTMLElement, selector = '.agentic-footer-slot') {
	let footer: HTMLElement | undefined;
	const previous = node.style.getPropertyValue('--llampart-message-footer-reservation');
	const measure = () => {
		if (footer)
			node.style.setProperty(
				'--llampart-message-footer-reservation',
				`${Math.ceil(footer.getBoundingClientRect().height + 20)}px`
			);
	};
	const observer = new ResizeObserver(measure);
	const bind = () => {
		const next = Array.from(node.children).find((child) => child.matches(selector)) as
			HTMLElement | undefined;
		if (next === footer) return;
		observer.disconnect();
		footer = next;
		if (footer) {
			observer.observe(footer);
			measure();
		} else node.style.removeProperty('--llampart-message-footer-reservation');
	};
	const children = new MutationObserver(bind);
	children.observe(node, { childList: true });
	bind();
	return {
		destroy() {
			observer.disconnect();
			children.disconnect();
			if (previous) node.style.setProperty('--llampart-message-footer-reservation', previous);
			else node.style.removeProperty('--llampart-message-footer-reservation');
		}
	};
}
