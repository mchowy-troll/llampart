import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { numberSlot } from '$lib/actions/number-slot';

afterEach(() => vi.unstubAllGlobals());

type Font = 'proportional' | 'tabular';
type Child = string | FakeElement;
interface FakeElement {
	children: Child[];
	textContent: string;
	style: { cssText: string; display: string; minInlineSize: string; textAlign?: string };
	setAttribute(name: string, value: string): void;
	append(child: FakeElement): void;
	replaceChildren(...children: Child[]): void;
	remove(): void;
}

/** Widths at 16px: a proportional font with narrow 1 and widest 8, or equal digits. */
function glyph(char: string, font: Font) {
	if (/\d/.test(char)) return font === 'tabular' ? 7 : char === '1' ? 4 : char === '8' ? 9 : 6;
	return char === ' ' ? 3 : 5;
}

function harness(initial: Font) {
	let font = initial;
	let size = 16;
	let observerCallback!: ResizeObserverCallback;
	const disconnect = vi.fn();
	vi.stubGlobal(
		'ResizeObserver',
		class {
			constructor(listener: ResizeObserverCallback) {
				observerCallback = listener;
			}
			observe() {}
			disconnect = disconnect;
		}
	);
	const frames = new Map<number, FrameRequestCallback>();
	let nextFrame = 0;
	const textWidth = (text: string) =>
		Array.from(text).reduce((sum, char) => sum + (glyph(char, font) * size) / 16, 0);
	const view = {
		requestAnimationFrame(callback: FrameRequestCallback) {
			frames.set(++nextFrame, callback);
			return nextFrame;
		},
		cancelAnimationFrame(id: number) {
			frames.delete(id);
		},
		getComputedStyle(element: FakeElement) {
			return { width: `${textWidth(element.textContent)}px` };
		}
	};
	const fonts = Object.assign(new EventTarget(), { ready: new Promise<void>(() => {}) });
	const document = { defaultView: view, fonts, createElement: () => element() };
	function element(): FakeElement {
		const self: FakeElement = {
			children: [],
			textContent: '',
			style: { cssText: '', display: '', minInlineSize: '' },
			setAttribute() {},
			append(child) {
				self.children.push(child);
			},
			replaceChildren(...children) {
				self.children = children;
			},
			remove: vi.fn()
		};
		return Object.assign(self, { ownerDocument: document });
	}
	const node = element();
	/** Visible content only (the hidden probe is absolutely positioned and last). */
	const visible = () => node.children.slice(0, -1);
	const slot = () => visible().find((child): child is FakeElement => typeof child === 'object');
	return {
		node: node as unknown as HTMLElement,
		fonts,
		disconnect,
		frames,
		visible,
		slot,
		/** Where the unit and everything after the number start. */
		boundary: () => Number.parseFloat(slot()?.style.minInlineSize ?? '') || 0,
		text: () =>
			visible()
				.map((child) => (typeof child === 'string' ? child : child.textContent))
				.join(''),
		frame() {
			const pending = [...frames.values()];
			frames.clear();
			for (const callback of pending) callback(0);
		},
		setFont(next: Font) {
			font = next;
			observerCallback([], {} as ResizeObserver);
		},
		setSize(next: number) {
			size = next;
			observerCallback([], {} as ResizeObserver);
		}
	};
}

function mount(font: Font, value: string) {
	const h = harness(font);
	const action = numberSlot(h.node, value);
	h.frame();
	return {
		...h,
		update(next: string) {
			action.update?.(next);
			h.frame();
		}
	};
}

describe('number slot with a virtual boundary', () => {
	it('renders the number as one right-aligned plain text node, the unit behind it', () => {
		const h = mount('proportional', '1068 tokens');
		const slot = h.slot()!;
		expect(h.visible()).toEqual([slot, ' tokens']);
		expect(slot.children).toEqual([]);
		expect(slot.textContent).toBe('1068');
		expect(slot.style.display).toBe('inline-block');
		expect(slot.style.textAlign).toBe('end');
		expect(slot.style.cssText).not.toMatch(/em;/);
		expect(h.text()).toBe('1068 tokens');
	});

	it('sets the boundary to the number written with the widest digit of a proportional font', () => {
		const h = mount('proportional', '1068 tokens');
		expect(h.boundary()).toBe(4 * 9);
		h.update('9999 tokens');
		expect(h.boundary()).toBe(4 * 9);
		h.update('34.19 t/s');
		const decimals = h.boundary();
		expect(decimals).toBe(4 * 9 + 5);
		h.update('81.81 t/s');
		expect(h.boundary()).toBe(decimals);
	});

	it('moves the boundary only when the character count changes', () => {
		const h = mount('proportional', '99');
		expect(h.boundary()).toBe(2 * 9);
		h.update('11');
		expect(h.boundary()).toBe(2 * 9);
		h.update('100');
		expect(h.boundary()).toBe(3 * 9);
		h.update('25s');
		expect(h.visible()).toEqual([h.slot(), 's']);
		expect(h.boundary()).toBe(2 * 9);
	});

	it('equals the text width in a font with equal digits', () => {
		const h = mount('tabular', '1068 tokens');
		expect(h.boundary()).toBe(4 * 7);
		h.update('9999 tokens');
		expect(h.boundary()).toBe(4 * 7);
	});

	it('leaves values without a leading number as plain text without a boundary', () => {
		const h = mount('proportional', '— t/s');
		expect(h.visible()).toEqual(['— t/s']);
		h.update('12.5');
		expect(h.boundary()).toBe(3 * 9 + 5);
		h.update('—');
		expect(h.visible()).toEqual(['—']);
	});

	it('measures again after a font change, a size change and a late font load', () => {
		const h = mount('tabular', '1068');
		expect(h.boundary()).toBe(4 * 7);
		h.setFont('proportional');
		h.frame();
		expect(h.boundary()).toBe(4 * 9);
		h.setSize(20);
		h.frame();
		expect(h.boundary()).toBe(4 * 9 * (20 / 16));
		h.setFont('tabular');
		h.frame();
		expect(h.boundary()).toBe(4 * 7 * (20 / 16));
		h.fonts.dispatchEvent(new Event('loadingdone'));
		expect(h.frames.size).toBe(1);
	});

	it('cleans up the observer, font listeners, probe and pending frame', () => {
		const h = harness('proportional');
		const action = numberSlot(h.node, '12');
		const probe = (h.node as unknown as FakeElement).children.at(-1) as FakeElement;
		action.destroy?.();
		expect(h.frames.size).toBe(0);
		expect(h.disconnect).toHaveBeenCalledOnce();
		expect(probe.remove).toHaveBeenCalledOnce();
		h.fonts.dispatchEvent(new Event('loadingdone'));
		expect(h.frames.size).toBe(0);
	});
});

describe('statistics wiring', () => {
	const bar = readFileSync(
		'src/lib/components/app/chat/ChatScreen/ChatScreenProcessingInfo.svelte',
		'utf8'
	);
	const badge = readFileSync('src/lib/components/app/badges/BadgeChatStatistic.svelte', 'utf8');

	it('uses the one mechanism in the bar and the message footer', () => {
		for (const source of [bar, badge]) {
			expect(source).toContain("import { numberSlot } from '$lib/actions/number-slot';");
			expect(source).toContain('<span use:numberSlot={value}></span>');
			expect(source).not.toMatch(/equalDigits|equal-digits|rememberWidth|statisticParts/);
		}
	});

	it('renders only the changing bar numbers through it; constant text stays plain', () => {
		expect(bar).toContain('{@render statisticNumber(composerProcessingStats.context.used)}');
		expect(bar).toContain('{composerProcessingStats.context.total}');
		expect(bar).toContain('({composerProcessingStats.context.percent}%)');
		expect(bar.match(/@render statisticNumber\(/g)).toHaveLength(3);
		expect(bar).toContain('tokensPerSecond))} t/s');
	});
});
