import type { Root, RootContent, Element } from 'hast';
import type { VisibleTextSpan } from '$lib/motion/types';
import { remark } from 'remark';

export interface TextLeaf extends VisibleTextSpan {
	/** One source range per displayed grapheme; offsets never count bytes or code points. */
	ranges: readonly { start: number; end: number; text: string }[];
}

// The same source tape crosses mdast → HAST and survives text-node splitting.
declare module 'mdast' {
	interface TextData {
		llampartRanges?: TextLeaf['ranges'];
	}
}

declare module 'hast' {
	interface TextData {
		llampartRanges?: TextLeaf['ranges'];
	}
}

export interface TextTemplate {
	html: string;
	leaves: readonly TextLeaf[];
}
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const graphemes = (text: string) => [...segmenter.segment(text)];
export const escapeText = (text: string) =>
	text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Latest mapping only, not a cache of every unstable HTML/source revision. */
export class TextSourceCache {
	private leaves = new Map<
		string,
		{ raw: string; displayed: string; ranges: TextLeaf['ranges'] }
	>();
	map(raw: string, displayed: string, start: number, code: boolean, table = false) {
		const key = `${start}:${code}:${table}`;
		const previous = this.leaves.get(key);
		let ranges: TextLeaf['ranges'];
		if (
			previous &&
			raw.startsWith(previous.raw) &&
			displayed.startsWith(previous.displayed) &&
			previous.ranges.length
		) {
			// Re-segment the last unit: a newly appended combining/ZWJ character
			// may extend that grapheme. Never split the selected Unicode cluster.
			const last = previous.ranges.at(-1)!;
			const prefix = previous.ranges.slice(0, -1);
			const displayedOffset = previous.displayed.length - last.text.length;
			const suffix = mapText(
				raw.slice(last.start - start),
				displayed.slice(displayedOffset),
				last.start,
				code,
				table
			);
			ranges = suffix.length ? [...prefix, ...suffix] : mapText(raw, displayed, start, code, table);
		} else ranges = mapText(raw, displayed, start, code, table);
		if (!ranges.length) {
			// Unmapped leaf: never reuse it as a prefix for the next revision.
			this.leaves.delete(key);
			return ranges;
		}
		const consumed = (ranges.at(-1)?.end ?? start) - start;
		this.leaves.set(key, { raw: raw.slice(0, consumed), displayed, ranges });
		return ranges;
	}
	retain(starts: ReadonlySet<number>) {
		for (const key of this.leaves.keys())
			if (!starts.has(Number(key.split(':')[0]))) this.leaves.delete(key);
	}
	clear() {
		this.leaves.clear();
	}
}

const entityParser = remark();
// Pure decoding memo, bounded by the finite set of recognized HTML5 names.
// Unknown names and numeric references are not retained.
const namedReferences = new Map<string, string>();
function decodeReference(reference: string): string {
	const cached = namedReferences.get(reference);
	if (cached !== undefined) return cached;
	const paragraph = entityParser.parse(reference).children[0];
	const decoded =
		paragraph?.type === 'paragraph' &&
		paragraph.children.length === 1 &&
		paragraph.children[0].type === 'text'
			? paragraph.children[0].value
			: reference;
	if (reference[1] !== '#' && decoded !== reference) namedReferences.set(reference, decoded);
	return decoded;
}

/** Build a source/decoded tape using the SAME CommonMark parser, then group it
 * by displayed graphemes. A grapheme can span several entities; one entity can
 * produce several graphemes. Neither situation can be mapped by JS char counts.
 * Returns no ranges when the displayed text cannot be matched to its source:
 * the caller renders that leaf statically, never failing the whole render. */
export function mapText(
	raw: string,
	displayed: string,
	start: number,
	code = false,
	table = false
): TextLeaf['ranges'] {
	let cursor = 0,
		offset = 0;
	const tape: { start: number; end: number; from: number; to: number }[] = [];
	while (cursor < raw.length && offset < displayed.length) {
		const begin = cursor;
		let token = String.fromCodePoint(raw.codePointAt(cursor)!);
		let consumed = token.length;
		if (table && code && token === '\\' && /[\\|]/.test(raw[cursor + 1] ?? '')) {
			// mdast-util-gfm-table (exitCodeText): `\|` → `|`, `\\` stays two characters.
			token = raw[cursor + 1] === '|' ? '|' : '\\\\';
			consumed = 2;
		} else if (
			!code &&
			token === '\\' &&
			/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(raw[cursor + 1] ?? '')
		) {
			token = raw[cursor + 1];
			consumed = 2;
		} else if (!code && token === '&') {
			const reference = /^&(?:#[xX][\da-fA-F]+|#\d+|[A-Za-z][A-Za-z\d]+);/.exec(
				raw.slice(cursor)
			)?.[0];
			if (reference) {
				const decoded = decodeReference(reference);
				if (decoded !== reference) {
					token = decoded;
					consumed = reference.length;
				}
			}
		} else if (token === '\r') {
			token = '\n';
			consumed = raw[cursor + 1] === '\n' ? 2 : 1;
		} else if (token === '\0' && !displayed.startsWith(token, offset)) token = '\uFFFD';
		if (code && token === '\n' && displayed[offset] === ' ') token = ' ';
		if (!displayed.startsWith(token, offset)) {
			// Mapped mdast ranges can cross quote/list indentation stripped by
			// CommonMark. It is syntax, not a DOM position/text-content heuristic.
			if (/[ \t>]/.test(raw[cursor])) {
				cursor += consumed;
				continue;
			}
			return [];
		}
		tape.push({
			start: start + begin,
			end: start + cursor + consumed,
			from: offset,
			to: offset + token.length
		});
		cursor += consumed;
		offset += token.length;
	}
	// rehype appends a presentation newline to <code> at EOF.
	if (offset < displayed.length) {
		if (!code || !/^\n+$/.test(displayed.slice(offset))) return [];
		tape.push({ start: start + cursor, end: start + cursor, from: offset, to: displayed.length });
	}
	const units: { start: number; end: number; text: string }[] = [];
	let index = 0;
	for (const { segment, index: from } of graphemes(displayed)) {
		while (index < tape.length - 1 && tape[index].to <= from) index++;
		const first = tape[index];
		let last = index;
		while (last < tape.length - 1 && tape[last].to < from + segment.length) last++;
		const range = { start: first?.start ?? start, end: tape[last]?.end ?? start, text: segment };
		const previous = units.at(-1);
		if (previous && range.start < previous.end) {
			previous.end = Math.max(previous.end, range.end);
			previous.text += segment;
		} else units.push(range);
	}
	return units;
}

/** The ledger renders a leaf from its ranges, so they must spell its exact text. */
function coversText(ranges: TextLeaf['ranges'], text: string) {
	let offset = 0;
	for (const range of ranges) {
		if (!text.startsWith(range.text, offset)) return false;
		offset += range.text.length;
	}
	return offset === text.length;
}

/** Called on the owner's HAST before stringify. No TreeWalker, KaTeX/SVG/controls
 * traversal or parsing of arbitrary HTML. Placeholders are generated raw comments;
 * user source is always escaped by the existing renderer. */
export function textTemplate(
	tree: Root,
	source: string,
	stringify: (tree: Root) => string,
	annotateOnly = false,
	cache?: TextSourceCache
): TextTemplate {
	const leaves: TextLeaf[] = [];
	let mathIndex = 0;
	function focusScopes(node: Root | Element) {
		if (node.type === 'element') {
			if (node.tagName === 'a' && node.position)
				node.properties['data-source-focus'] = `link:${node.position.start.offset}`;
			const classes = node.properties.className;
			if (
				Array.isArray(classes) &&
				(classes.includes('code-block-wrapper') || classes.includes('table-block'))
			) {
				let surface: Element | undefined;
				const buttons: Element[] = [];
				const collect = (element: Element) => {
					if ((element.tagName === 'pre' || element.tagName === 'table') && element.position) {
						surface ??= element;
						return;
					}
					if (element.tagName === 'button') buttons.push(element);
					for (const child of element.children) if (child.type === 'element') collect(child);
				};
				collect(node);
				const anchor = surface as Element | undefined;
				if (anchor)
					for (const button of buttons)
						button.properties['data-source-focus'] =
							`${anchor.tagName}:${anchor.position!.start.offset}:${String(button.properties.className)}`;
			}
		}
		for (const child of node.children) if (child.type === 'element') focusScopes(child);
	}
	if (!annotateOnly) focusScopes(tree);
	function walk(
		parent: Root | Element,
		code?: { raw: string; start: number; offset: number; table: boolean },
		table = false
	) {
		if (parent.type === 'element') {
			table ||= parent.tagName === 'td' || parent.tagName === 'th';
			const classes = parent.properties.className;
			if (['table', 'pre'].includes(parent.tagName) && parent.position) {
				parent.properties['data-motion-content-id'] =
					`${parent.tagName}:${parent.position.start.offset}`;
				parent.properties['data-motion-content-kind'] = parent.tagName === 'pre' ? 'code' : 'table';
			}
			if (
				Array.isArray(classes) &&
				(classes.includes('katex') || classes.includes('katex-display'))
			) {
				parent.properties['data-motion-content-id'] =
					`math:${tree.children[0]?.position?.start.offset ?? 0}:${mathIndex++}`;
				parent.properties['data-motion-content-kind'] = 'math';
			}
			if (
				['button', 'svg', 'math', 'textarea', 'input', 'script', 'style'].includes(
					parent.tagName
				) ||
				(Array.isArray(classes) && classes.some((c) => String(c).startsWith('katex')))
			)
				return;
			if (parent.tagName === 'code' && parent.position) {
				const start = parent.position.start.offset ?? 0;
				const end = parent.position.end.offset ?? start;
				let raw = source.slice(start, end);
				let contentStart = start;
				const fence = /^(?:[ \t]*)(?:`{3,}|~{3,})[^\r\n]*(?:\r?\n|\r)/.exec(raw);
				if (fence) {
					raw = raw.slice(fence[0].length);
					contentStart += fence[0].length;
				} else {
					const ticks = /^`+/.exec(raw)?.[0].length ?? 0;
					raw = raw.slice(ticks, ticks ? -ticks : undefined);
					contentStart += ticks;
					if (raw.startsWith(' ') && raw.endsWith(' ') && /[^ ]/.test(raw)) {
						raw = raw.slice(1, -1);
						contentStart++;
					}
				}
				code = { raw, start: contentStart, offset: 0, table };
			}
		}
		for (let i = 0; i < parent.children.length; i++) {
			const child = parent.children[i];
			if (!annotateOnly && child.type === 'element' && child.tagName === 'img') {
				parent.children[i] = {
					type: 'element',
					tagName: 'span',
					properties: { className: ['llampart-image-frame'] },
					children: [child]
				};
				child.properties['data-motion-content-id'] =
					`image:${child.position?.start.offset ?? 0}:${child.properties.src ?? ''}`;
				continue;
			}
			if (child.type === 'element') {
				walk(child, code, table);
				continue;
			}
			if (child.type !== 'text' || (!child.position && !code && !child.data?.llampartRanges))
				continue;
			child.value = child.value.replace(/\r\n?/g, '\n');
			const mapped = child.data?.llampartRanges;
			if (!child.value) continue;
			const start =
				mapped?.[0]?.start ??
				(code ? code.start + code.offset : (child.position?.start.offset ?? 0));
			const end =
				mapped?.at(-1)?.end ??
				(code ? code.start + code.raw.length : (child.position?.end.offset ?? start));
			const raw = code ? code.raw.slice(code.offset) : source.slice(start, end);
			const ranges =
				mapped ??
				(cache
					? cache.map(raw, child.value, start, !!code, code?.table)
					: mapText(raw, child.value, start, !!code, code?.table));
			if (!coversText(ranges, child.value)) {
				// Unmapped leaf: keep the renderer's own text node. It renders exactly
				// as without provenance, only without a reveal; the rest of the code
				// element after it is left static too.
				if (code) code.offset = code.raw.length;
				continue;
			}
			if (code) code.offset = (ranges.at(-1)?.end ?? start) - code.start;
			if (annotateOnly) {
				child.data = { ...child.data, llampartRanges: ranges };
				continue;
			}
			const index = leaves.length;
			leaves.push({
				semanticId: `source:${start}`,
				sourceStart: start,
				sourceEnd: ranges.at(-1)?.end ?? end,
				displayedText: child.value,
				kind: code ? 'code' : 'text',
				ranges
			});
			parent.children[i] = { type: 'raw', value: `<!--llampart-text:${index}-->` } as RootContent;
		}
	}
	walk(tree);
	return { html: stringify(tree), leaves };
}
