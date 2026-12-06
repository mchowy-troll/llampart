import { describe, expect, it } from 'vitest';
import { createMarkdownProcessor } from '$lib/markdown/markdown-runtime';
import { textTemplate, mapText, graphemes, TextSourceCache } from '$lib/markdown/text-provenance';
import { RenderedTextLedger, sameTextTemplate } from '$lib/motion/rendered-text';
import { RevealTiming, revealOpacity } from '$lib/motion/timing';
import { restoreSourceSelection } from '$lib/motion/selection';
import type { Root } from 'hast';
import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';

async function template(source: string) {
	const processor = await createMarkdownProcessor({ disableMath: true, source });
	return textTemplate((await processor.run(processor.parse(source))) as Root, source, (root) =>
		processor.stringify(root)
	);
}
describe('renderer-owned adaptive motion', () => {
	it('uses 550ms ease-in-out for small commits and recovers after a burst/long frame', () => {
		const timing = new RevealTiming();
		expect(timing.next(100, 8)).toBe(550);
		expect(timing.next(150, 8)).toBe(550);
		expect(timing.next(170, 4000)).toBeLessThan(550);
		expect(timing.next(9000, 5)).toBe(550);
		expect(revealOpacity(0)).toBe(0);
		expect(revealOpacity(1)).toBe(1);
		expect(revealOpacity(0.5)).toBeCloseTo(0.5, 4);
	});
	it.each([
		['hello', 'hello\n===\nnew'],
		['# hello', '# hello world'],
		['- hello', '- hello world\n- next'],
		['> hello', '> hello world'],
		['**hello', '**hello** world'],
		['a | b', 'a | b\n---|---\nc | d'],
		['```js\nconst a = 1;\n', '```js\nconst a = 1;\n```\nnew']
	])('retains accepted graphemes through structural replacement: %s', async (first, next) => {
		const ledger = new RenderedTextLedger();
		const initial = await template(first);
		ledger.begin(100, true, 10);
		ledger.render(initial);
		const firstKey = [...ledger.records.keys()][0];
		ledger.begin(200, true, 10);
		const html = ledger.render(await template(next));
		if (firstKey) expect(ledger.records.get(firstKey)?.startedAt).toBe(100);
		expect(html).not.toContain('<!--llampart-text:');
		if (first.includes('hello')) expect(html).toContain('hello');
		const original = initial.leaves
			.flatMap((leaf) => leaf.ranges)
			.filter((range) => range.text.trim() && !/[*`|]/.test(range.text));
		for (const range of original) {
			// A repeated source grapheme must never be assigned the new clock.
			expect(html).not.toContain(
				`data-motion-reveal="2" data-motion-source-start="${range.start}" data-motion-source-end="${range.end}"`
			);
		}
	});
	it.each([10000, 50000, 100000])(
		'does not impose a total response length cutoff (%i)',
		async (size) => {
			const ledger = new RenderedTextLedger();
			const source = 'x'.repeat(size);
			ledger.begin(100, false, size);
			ledger.render(await template(source));
			ledger.begin(1000, true, 4);
			const html = ledger.render(await template(source + ' now'));
			expect(html).toContain('data-motion-reveal');
			expect([...ledger.records.values()].at(-1)?.durationMs).toBe(550);
			ledger.finish();
			expect(ledger.records.size).toBe(0);
		}
	);
	it('bounds a 256+ wrapper burst but still animates the next small commit', async () => {
		const ledger = new RenderedTextLedger();
		const source = Array.from({ length: 320 }, (_, i) => `**leaf${i}**`).join(' ');
		ledger.begin(100, true, 2500);
		const burst = ledger.render(await template(source));
		expect((burst.match(/data-motion-reveal=/g) ?? []).length).toBeLessThanOrEqual(256);
		expect(burst.replace(/<[^>]*>/g, '')).toContain('leaf319');
		ledger.begin(1000, true, 4);
		const tail = ledger.render(await template(source + '\n\nnext'));
		expect(tail).toContain('data-motion-reveal=');
		expect([...ledger.records.values()].at(-1)?.durationMs).toBe(550);
	});
	it.each([
		['e', 'é'],
		['prefix e', 'prefix é'],
		['👩', '👩‍👩‍👧‍👦'],
		['prefix 👩', 'prefix 👩‍👩‍👧‍👦'],
		['🇵', '🇵🇱'],
		['prefix &amp', 'prefix &amp;']
	])(
		'extends an already visible grapheme without duplicating/dimming its prefix: %s',
		async (first, next) => {
			const ledger = new RenderedTextLedger();
			ledger.begin(100, false, 0);
			ledger.render(await template(first));
			ledger.begin(200, true, 1);
			const output = ledger.render(await template(next));
			const expected = (await template(next)).leaves.map((leaf) => leaf.displayedText).join('');
			const text = output.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&');
			expect(text).toBe(expected);
			expect(output).not.toContain('data-motion-reveal');
		}
	);
	it('maps UTF-16 grapheme boundaries, escapes, entities and CRLF, not bytes/code points', () => {
		const displayed = '👩‍👩‍👧‍👦🇵🇱é𝄞 & *\nend';
		const raw = '👩‍👩‍👧‍👦🇵🇱é𝄞 &amp; \\*\r\nend';
		const ranges = mapText(raw, displayed, 7);
		expect(ranges.map((range) => range.text)).toEqual(
			graphemes(displayed).map((unit) => unit.segment)
		);
		expect(ranges.at(-1)?.end).toBe(raw.length + 7);
		expect(ranges.find((range) => range.text === '&')).toMatchObject({
			end: 7 + raw.indexOf('&amp;') + 5
		});
	});
	it.each([
		['&amp; &fjlig; &#x1F1F5;&#x1F1F1; e&#769; &NotEqualTilde; &unknown;', '& fj 🇵🇱 é ≂̸ &unknown;'],
		['> one\n> two', 'onetwo'],
		['- first\n  continuation\n- second', 'firstcontinuationsecond'],
		['` a\nb ` and \\*literal\\*', 'a b and *literal*'],
		[
			'| head | cells |\n|---|---|\n| A<br>B | <ul><li>C</li><li>D<br>E</li></ul> |',
			'headcellsABCDE'
		],
		['```\n👩‍👩‍👧‍👦\r\n🇵🇱\r\n```\n', '👩‍👩‍👧‍👦\n🇵🇱\n'],
		['**strong** *em* ~~strike~~ [link](https://example.test) `code`', 'strong em strike link code']
	])('retains the parser-confirmed visible leaves for %s', async (source, expected) => {
		const result = await template(source);
		const text = result.leaves.map((leaf) => leaf.displayedText).join('');
		expect(text).toBe(expected);
		for (const leaf of result.leaves)
			expect(leaf.ranges.map((range) => range.text).join('')).toBe(leaf.displayedText);
	});
	it('maps GFM table code escapes like mdast-util-gfm-table', async () => {
		const source = '| a | b |\n|---|---|\n| `x \\| y` | `a \\\\ b` |';
		const result = await template(source);
		const pipe = result.leaves.find((leaf) => leaf.displayedText === 'x | y');
		const slash = result.leaves.find((leaf) => leaf.displayedText === 'a \\\\ b');
		expect(pipe?.ranges.find((range) => range.text === '|')).toMatchObject({
			start: source.indexOf('\\|'),
			end: source.indexOf('\\|') + 2
		});
		expect(slash?.ranges.map((range) => range.text).join('')).toBe('a \\\\ b');
		const ledger = new RenderedTextLedger();
		ledger.begin(100, true, 16);
		const html = ledger.render(result);
		expect(html).toMatch(/<code[\s>]/);
		expect(html).toContain('data-motion-reveal');
		expect(html.replace(/<[^>]+>/g, '')).toContain('x | y');
		expect(html.replace(/<[^>]+>/g, '')).toContain('a \\\\ b');
	});
	it('renders an unmapped leaf statically instead of failing the render', async () => {
		expect(mapText('abc', 'xyz', 0)).toEqual([]);
		expect(new TextSourceCache().map('abc', 'xyz', 0, false)).toEqual([]);
		const processor = await createMarkdownProcessor({ disableMath: true });
		const position = (start: number, end: number) => ({
			start: { line: 1, column: start + 1, offset: start },
			end: { line: 1, column: end + 1, offset: end }
		});
		const tree: Root = {
			type: 'root',
			children: [
				{
					type: 'element',
					tagName: 'p',
					properties: {},
					children: [
						{ type: 'text', value: 'mapped ', position: position(0, 7) },
						{ type: 'text', value: 'unmapped', position: position(7, 15) }
					]
				}
			]
		};
		const result = textTemplate(tree, 'mapped elsewhere', (root) => processor.stringify(root));
		expect(result.leaves.map((leaf) => leaf.displayedText)).toEqual(['mapped ']);
		const ledger = new RenderedTextLedger();
		ledger.begin(100, true, 16);
		const html = ledger.render(result);
		expect(html).toMatch(/^<p><span data-motion-leaf="source:0">.*<\/span>unmapped<\/p>$/);
		expect(html.replace(/<[^>]+>/g, '')).toBe('mapped unmapped');
	});
	it('keeps unchanged block HTML identical when streaming ends', async () => {
		const source = 'See [link](https://example.test) and ![alt](https://example.test/a.png) here';
		const streamed = await template(source);
		const ledger = new RenderedTextLedger();
		ledger.begin(100, true, 64, 'active');
		const streamingHtml = ledger.settleHtml(ledger.render(streamed));
		expect(streamingHtml).toContain('data-motion-leaf');
		// isStreaming true → false re-transforms every block into new template objects.
		const finished = await template(source);
		expect(finished).not.toBe(streamed);
		expect(sameTextTemplate(streamed, finished)).toBe(true);
		ledger.begin(5000, false, 0, 'static');
		const staticHtml = ledger.render(finished);
		expect(staticHtml).not.toBe(streamingHtml);
		// MarkdownContent.publishSnapshot reuses the committed block instead.
		const committed = sameTextTemplate(streamed, finished) ? streamingHtml : staticHtml;
		expect(committed).toBe(streamingHtml);
		expect(sameTextTemplate(streamed, await template(`${source}!`))).toBe(false);
		// Never-streamed history keeps its plain static HTML.
		const history = new RenderedTextLedger();
		history.begin(100, false, 0, 'static');
		const historyHtml = history.render(finished);
		expect(historyHtml).not.toContain('data-motion-leaf');
		expect(history.render(await template(source))).toBe(historyHtml);
	});
	it('keeps the tail clock and source DOM at stream end, without starting a second reveal', async () => {
		const ledger = new RenderedTextLedger();
		const tail = await template('last paragraph');
		ledger.begin(100, true, 14);
		const html = ledger.render(tail);
		const key = [...ledger.records.keys()][0];
		expect(html).toContain('animation:llampart-text-reveal 550ms ease-in-out -0ms both');
		ledger.begin(250, false, 0, 'static', true);
		expect(ledger.records.get(key)?.startedAt).toBe(100);
		expect(ledger.render(await template('last paragraph'))).toContain(
			'animation:llampart-text-reveal 550ms ease-in-out -150ms both'
		);
		expect(ledger.records.size).toBe(1);
		// The same-template tail is reused verbatim by publishSnapshot, just like
		// stable blocks; changing transport state does not replace selected nodes.
		expect(sameTextTemplate(tail, await template('last paragraph'))).toBe(true);
		ledger.begin(1000, false, 0, 'static', true);
		expect(ledger.records.size).toBe(0);
	});
	it('restores a plain-text selection without removing {@html} boundary nodes', () => {
		const displayedText = 'thinking about it';
		const ledger = new RenderedTextLedger();
		ledger.begin(100, false, 0, 'selection');
		const html = ledger.render({
			html: '<!--llampart-text:0-->',
			leaves: [
				{
					semanticId: 'source:0',
					sourceStart: 0,
					sourceEnd: displayedText.length,
					displayedText,
					kind: 'reasoning',
					ranges: mapText(displayedText, displayedText, 0, true)
				}
			]
		});
		// plainText: the whole {@html} fragment starts and ends with a marker comment.
		expect(html).toBe(`<!--llampart-source:source:0-->${displayedText}<!--/llampart-source-->`);
		type FakeNode = { nodeType: number; textContent: string; nextSibling: FakeNode | null };
		const fragment: FakeNode[] = [];
		const node = (nodeType: number, textContent: string): FakeNode => {
			const created = {
				nodeType,
				textContent,
				get nextSibling(): FakeNode | null {
					return fragment[fragment.indexOf(created) + 1] ?? null;
				},
				remove() {
					fragment.splice(fragment.indexOf(created), 1);
				}
			};
			return created;
		};
		const start = node(8, 'llampart-source:source:0');
		const text = node(3, displayedText);
		const end = node(8, '/llampart-source');
		fragment.push(start, text, end);
		let selected: unknown[] = [];
		const container = {
			ownerDocument: {
				createTreeWalker: (_root: unknown, show: number) => {
					const list = fragment.filter((item) => item.nodeType === (show === 128 ? 8 : 3));
					let index = -1;
					return { nextNode: () => list[++index] ?? null };
				},
				getSelection: () => ({
					setBaseAndExtent: (...args: unknown[]) => {
						selected = args;
					}
				})
			},
			querySelectorAll: () => []
		} as unknown as HTMLElement;
		restoreSourceSelection(container, ledger.leaves, { anchor: 0, focus: 8 });
		expect(selected).toEqual([text, 0, text, 8]);
		// Svelte's remembered start/end nodes for the {@html} block stay in the DOM.
		expect(fragment).toEqual([start, text, end]);
	});
	it('keeps content escaped and excludes controls from text provenance', async () => {
		const result = await template('<script>alert("x")</script>\n\n```js\nconst a = "<img>";\n```');
		const ledger = new RenderedTextLedger();
		ledger.begin(100, true, 16);
		const html = ledger.render(result);
		expect(html).not.toContain('<script>');
		expect(html).toContain('&lt;img&gt;');
		expect(result.leaves.some((leaf) => leaf.displayedText.includes('Copy'))).toBe(false);
	});
	it.each([
		'> one\n> two\n>\n> **three**',
		'1. one\n   continuation\n   - nested\n2. two',
		'- [x] first\n\n  loose paragraph\n- [ ] next',
		'| a<br>b | <ul><li>c</li></ul> |\n|---|---|\n| `code` | &amp; |',
		'    indented\n    code\n\n\tanother line',
		'<div>\n  literal &amp; <b>HTML</b>\n</div>',
		'```js\n// ż🙂\r\nconst x = "&amp;";\r\n```\n',
		'[label](https://example.test "title") and ` a\nb `',
		'![alt text](https://example.test/image.png)'
	])('preserves baseline Markdown presentation semantics with provenance: %s', async (source) => {
		const baseline = await createMarkdownProcessor({ disableMath: true });
		const mapped = await createMarkdownProcessor({ disableMath: true, source });
		const original = baseline.stringify(await baseline.run(baseline.parse(source)));
		const actual = mapped.stringify(await mapped.run(mapped.parse(source)));
		// The processor's annotation pass must not alter Markdown itself.
		const normalize = (html: string) =>
			html
				.replace(/\sdata-motion-content-(?:id|kind)="[^"]*"/g, '')
				.replace(/data-code-id="[^"]*"/g, 'data-code-id="generated-code-id"')
				.replace(/\r\n?/g, '\n');
		expect(normalize(actual)).toBe(normalize(original));
		const rendered = await template(source);
		for (const leaf of rendered.leaves)
			expect(leaf.ranges.map((range) => range.text).join('')).toBe(leaf.displayedText);
	});
});

describe('modified Svelte presentation owners compile in isolation', () => {
	it.each([
		'src/routes/+layout.svelte',
		'src/lib/components/app/content/MarkdownContent.svelte',
		'src/lib/components/app/content/ReasoningContent.svelte',
		'src/lib/components/app/content/CollapsibleContentBlock.svelte',
		'src/lib/components/app/content/ChartBlock.svelte',
		'src/lib/components/app/content/ChartFrame.svelte',
		'src/lib/components/app/content/ChartSlice.svelte',
		'src/lib/components/app/content/DiagramBlock.svelte',
		'src/lib/components/app/content/SyntaxHighlightedCode.svelte',
		'src/lib/components/app/forms/InteractiveFormView.svelte',
		'src/lib/components/app/chat/ChatMessages/ChatMessageAgenticContent.svelte',
		'src/lib/components/app/chat/ChatMessages/ChatMessages.svelte',
		'src/lib/components/app/chat/ChatMessages/ChatMessageStatistics.svelte',
		'src/lib/components/app/chat/ChatScreen/ChatScreenProcessingInfo.svelte',
		'src/lib/components/app/chat/ChatScreen/ChatScreen.svelte',
		'src/lib/components/app/chat/ChatForm/ChatFormTextarea.svelte',
		'src/lib/components/ui/dialog/dialog-content.svelte',
		'src/lib/components/ui/alert-dialog/alert-dialog-content.svelte',
		'src/lib/components/ui/sheet/sheet-content.svelte',
		'src/lib/components/ui/tooltip/tooltip-content.svelte',
		'src/lib/components/ui/popover/popover-content.svelte',
		'src/lib/components/ui/dropdown-menu/dropdown-menu-content.svelte',
		'src/lib/components/ui/dropdown-menu/dropdown-menu-sub-content.svelte',
		'src/lib/components/ui/select/select-content.svelte',
		'src/lib/components/ui/scrollbar/ScrollportScrollbar.svelte',
		'tests/browser/adaptive-motion-harness.svelte'
	])('%s', (file) => {
		expect(() =>
			compile(readFileSync(file, 'utf8'), { filename: file, generate: false })
		).not.toThrow();
	});
});
