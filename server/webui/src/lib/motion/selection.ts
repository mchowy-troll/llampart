import type { TextLeaf } from '$lib/markdown/text-provenance';

export interface SourceSelection {
	anchor: number;
	focus: number;
}
export function captureSourceSelection(
	container: HTMLElement,
	leaves: ReadonlyMap<string, TextLeaf>
): SourceSelection | undefined {
	const selection = container.ownerDocument.getSelection();
	if (
		!selection ||
		selection.isCollapsed ||
		!selection.anchorNode ||
		!selection.focusNode ||
		!container.contains(selection.anchorNode) ||
		!container.contains(selection.focusNode)
	)
		return;
	function locate(node: Node, offset: number) {
		const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
		const wrapper = element?.closest<HTMLElement>('[data-motion-leaf]');
		const leaf = wrapper && leaves.get(wrapper.dataset.motionLeaf!);
		if (!wrapper || !leaf) return;
		const range = container.ownerDocument.createRange();
		range.setStart(wrapper, 0);
		range.setEnd(node, offset);
		const length = range.toString().length;
		let displayed = 0;
		for (const unit of leaf.ranges) {
			if (length <= displayed + unit.text.length)
				return length === displayed + unit.text.length ? unit.end : unit.start;
			displayed += unit.text.length;
		}
		return leaf.sourceEnd;
	}
	const anchor = locate(selection.anchorNode, selection.anchorOffset);
	const focus = locate(selection.focusNode, selection.focusOffset);
	return anchor === undefined || focus === undefined ? undefined : { anchor, focus };
}
export function restoreSourceSelection(
	container: HTMLElement,
	leaves: ReadonlyMap<string, TextLeaf>,
	saved?: SourceSelection
) {
	if (!saved) return;
	const markers: Comment[] = [];
	const comments = container.ownerDocument.createTreeWalker(container, 128 /* SHOW_COMMENT */);
	for (let node = comments.nextNode(); node; node = comments.nextNode()) {
		if (node.textContent?.startsWith('llampart-source:') || node.textContent === '/llampart-source')
			markers.push(node as Comment);
	}
	function locate(source: number) {
		for (const marker of markers) {
			const key = marker.textContent?.replace(/^llampart-source:/, '');
			const leaf = key ? leaves.get(key) : undefined;
			if (!leaf || source < leaf.sourceStart || source > leaf.sourceEnd) continue;
			const text = marker.nextSibling;
			if (text?.nodeType !== 3) continue;
			let offset = 0;
			for (const range of leaf.ranges) {
				if (source <= range.start) break;
				offset += range.text.length;
				if (source <= range.end) break;
			}
			return { node: text, offset: Math.min(offset, text.textContent?.length ?? 0) };
		}
		for (const wrapper of container.querySelectorAll<HTMLElement>('[data-motion-leaf]')) {
			const leaf = leaves.get(wrapper.dataset.motionLeaf!);
			if (!leaf || source < leaf.sourceStart || source > leaf.sourceEnd) continue;
			let offset = 0;
			for (const range of leaf.ranges) {
				if (source <= range.start) break;
				offset += range.text.length;
				if (source <= range.end) break;
			}
			const walker = container.ownerDocument.createTreeWalker(wrapper, 4 /* SHOW_TEXT */);
			for (let text = walker.nextNode(); text; text = walker.nextNode()) {
				if (offset <= (text.textContent?.length ?? 0)) return { node: text, offset };
				offset -= text.textContent?.length ?? 0;
			}
		}
	}
	const anchor = locate(saved.anchor),
		focus = locate(saved.focus);
	if (anchor && focus)
		container.ownerDocument
			.getSelection()
			?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
	// Markers stay: invisible, and they may be Svelte's {@html} start/end nodes.
}
