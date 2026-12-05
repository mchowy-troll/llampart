import type { Root, Text, PhrasingContent } from 'mdast';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';
import { mapText, type TextSourceCache } from './text-provenance';

/** Same newline→break semantics as remark-breaks. Its generated text nodes lose
 * positions; carry the source tape through the split instead of repairing DOM. */
export const remarkSourceBreaks: Plugin<[{ source: string; cache?: TextSourceCache }], Root> =
	({ source, cache }) =>
	(tree) => {
		visit(tree, 'text', (node: Text, index, parent) => {
			if (
				!parent ||
				index === undefined ||
				node.position?.start.offset === undefined ||
				node.position.end.offset === undefined
			)
				return;
			const start = node.position.start.offset;
			const raw = source.slice(start, node.position.end.offset);
			const value = node.value.replace(/\r\n?/g, '\n');
			const ranges = cache ? cache.map(raw, value, start, false) : mapText(raw, value, start);
			const children: PhrasingContent[] = [];
			let cursor = 0;
			function text(from: number, to: number) {
				if (from === to) return;
				let offset = 0;
				const selected = ranges.filter((range) => {
					const begin = offset;
					offset += range.text.length;
					return begin >= from && offset <= to;
				});
				children.push({
					type: 'text',
					value: value.slice(from, to),
					data: { llampartRanges: selected }
				} as Text);
			}
			for (const match of value.matchAll(/\n/g)) {
				text(cursor, match.index);
				children.push({ type: 'break' });
				cursor = match.index! + 1;
			}
			text(cursor, value.length);
			if (!children.length) return;
			(parent.children as PhrasingContent[]).splice(index, 1, ...children);
			return index + children.length;
		});
	};
