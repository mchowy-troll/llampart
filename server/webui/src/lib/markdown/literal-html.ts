import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';
import type { Break, Content, Paragraph, PhrasingContent, Root, Text } from 'mdast';
import { LINE_BREAK, NBSP, PHRASE_PARENTS, TAB_AS_SPACES } from '$lib/constants';
import { mapText } from './text-provenance';

declare module 'mdast' {
	interface ParagraphData {
		literalHtml?: boolean;
	}
}

/**
 * remark plugin that rewrites raw HTML nodes into plain-text equivalents.
 *
 * remark parses inline HTML into `html` nodes even when we do not want to render
 * them. We turn each of those nodes into regular text (plus `<br>` break markers)
 * so the downstream rehype pipeline escapes the characters instead of executing
 * them. Leading spaces and tab characters are converted to non‑breaking spaces to
 * keep indentation identical to the original author input.
 */

function preserveIndent(line: string): string {
	let index = 0;
	let output = '';

	while (index < line.length) {
		const char = line[index];

		if (char === ' ') {
			output += NBSP;
			index += 1;
			continue;
		}

		if (char === '\t') {
			output += TAB_AS_SPACES;
			index += 1;
			continue;
		}

		break;
	}

	return output + line.slice(index);
}

function createLiteralChildren(value: string, sourceStart?: number): PhrasingContent[] {
	const lines = value.split(LINE_BREAK);
	const nodes: PhrasingContent[] = [];
	let sourceOffset = sourceStart ?? 0;
	const separators = [...value.matchAll(new RegExp(LINE_BREAK.source, 'g'))];

	for (const [lineIndex, rawLine] of lines.entries()) {
		if (lineIndex > 0) {
			nodes.push({ type: 'break' } as Break as unknown as PhrasingContent);
		}

		const displayed = preserveIndent(rawLine).replace(/\r/g, '\n');
		const ranges = [];
		let prefix = 0;
		while (prefix < rawLine.length && /[ \t]/.test(rawLine[prefix])) {
			ranges.push({
				start: sourceOffset + prefix,
				end: sourceOffset + prefix + 1,
				text: rawLine[prefix] === '\t' ? TAB_AS_SPACES : NBSP
			});
			prefix++;
		}
		ranges.push(
			...mapText(
				rawLine.slice(prefix),
				rawLine.slice(prefix).replace(/\r/g, '\n'),
				sourceOffset + prefix,
				true
			)
		);
		nodes.push({
			type: 'text',
			value: displayed,
			...(sourceStart !== undefined ? { data: { llampartRanges: ranges } } : {})
		} as Text as unknown as PhrasingContent);
		sourceOffset += rawLine.length + (separators[lineIndex]?.[0].length ?? 0);
	}

	if (!nodes.length) {
		nodes.push({ type: 'text', value: '' } as Text as unknown as PhrasingContent);
	}

	return nodes;
}

export const remarkLiteralHtml: Plugin<[], Root> = () => {
	return (tree) => {
		visit(tree, 'html', (node, index, parent) => {
			if (!parent || typeof index !== 'number') {
				return;
			}

			const replacement = createLiteralChildren(node.value, node.position?.start.offset);

			if (!PHRASE_PARENTS.has(parent.type as string)) {
				const paragraph: Paragraph = {
					type: 'paragraph',
					children: replacement as Paragraph['children'],
					data: { literalHtml: true }
				};

				const siblings = parent.children as unknown as Content[];
				siblings.splice(index, 1, paragraph as unknown as Content);

				if (index > 0) {
					const previous = siblings[index - 1] as Paragraph | undefined;

					if (
						previous?.type === 'paragraph' &&
						(previous.data as { literalHtml?: boolean } | undefined)?.literalHtml
					) {
						const prevChildren = previous.children as unknown as PhrasingContent[];

						if (prevChildren.length) {
							const lastChild = prevChildren[prevChildren.length - 1];

							if (lastChild.type !== 'break') {
								prevChildren.push({
									type: 'break'
								} as Break as unknown as PhrasingContent);
							}
						}

						prevChildren.push(...(paragraph.children as unknown as PhrasingContent[]));

						siblings.splice(index, 1);

						return index;
					}
				}

				return index + 1;
			}

			(parent.children as unknown as PhrasingContent[]).splice(
				index,
				1,
				...(replacement as unknown as PhrasingContent[])
			);

			return index + replacement.length;
		});
	};
};
