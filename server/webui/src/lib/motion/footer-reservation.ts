import { scheduleLayout } from './layout-frame';

/** Reserve the measured, naturally wrapping absolute footer before paint. This
 * does not animate/set the bubble's height or clip content, focus or tooltips. */
export function reserveFooter(node: HTMLElement, selector = '.agentic-footer-slot') {
	let footer: HTMLElement | undefined;
	const previous = node.style.getPropertyValue('--llampart-message-footer-reservation');
	let cancel = () => {};
	const observer = new ResizeObserver(([entry]) => {
		const height = entry.borderBoxSize?.[0]?.blockSize;
		cancel();
		cancel = scheduleLayout(
			node,
			node,
			() => {
				const reservation = Math.ceil((height ?? footer?.getBoundingClientRect().height ?? 0) + 20);
				return () =>
					node.style.setProperty('--llampart-message-footer-reservation', `${reservation}px`);
			},
			true
		);
	});
	const bind = () => {
		const next = Array.from(node.children).find((child) => child.matches(selector)) as
			HTMLElement | undefined;
		if (next === footer) return;
		cancel();
		observer.disconnect();
		footer = next;
		if (footer) {
			observer.observe(footer);
		} else
			cancel = scheduleLayout(
				node,
				node,
				() => () => node.style.removeProperty('--llampart-message-footer-reservation'),
				true
			);
	};
	const children = new MutationObserver(bind);
	children.observe(node, { childList: true });
	bind();
	return {
		destroy() {
			cancel();
			observer.disconnect();
			children.disconnect();
			if (previous) node.style.setProperty('--llampart-message-footer-reservation', previous);
			else node.style.removeProperty('--llampart-message-footer-reservation');
		}
	};
}
