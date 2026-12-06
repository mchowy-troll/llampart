import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationEntry, entryImage } from '$lib/motion/conversation-entry.svelte';
import { holdLayout, scheduleLayout } from '$lib/motion/layout-frame';
import { CONVERSATION_ENTRY } from '$lib/motion/timing';
import { AutoScrollController } from '$lib/hooks/use-auto-scroll.svelte';
import type { MotionPolicy } from '$lib/motion/types';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function harness(enabled = true) {
	const frames = new Map<number, FrameRequestCallback>();
	let id = 0;
	const listeners = new Set<() => void>();
	const policy: MotionPolicy = {
		get enabled() {
			return enabled;
		},
		allows: () => enabled,
		subscribe(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		}
	};
	const view = {
		requestAnimationFrame: (fn: FrameRequestCallback) => {
			frames.set(++id, fn);
			return id;
		},
		cancelAnimationFrame: (id: number) => frames.delete(id),
		getComputedStyle: () => ({ getPropertyValue: () => '' })
	};
	const document = { defaultView: view, fonts: { ready: Promise.resolve(), status: 'loaded' } };
	function element() {
		const properties = new Map<string, string>();
		return Object.assign(new EventTarget(), {
			ownerDocument: document,
			parentElement: null,
			clientHeight: 600,
			inert: false,
			hidden: true,
			style: {
				opacity: '',
				willChange: '',
				minHeight: '',
				removeProperty: (key: string) => properties.delete(key),
				setProperty: (key: string, value: string) => properties.set(key, value)
			},
			getBoundingClientRect: () => ({ top: 120, height: 300 }),
			querySelector: vi.fn<HTMLElement['querySelector']>(() => null)
		}) as unknown as HTMLElement;
	}
	const intersections: {
		callback: IntersectionObserverCallback;
		options: IntersectionObserverInit;
		disconnect: ReturnType<typeof vi.fn>;
	}[] = [];
	class Intersection {
		disconnect = vi.fn();
		observe = vi.fn();
		unobserve = vi.fn();
		constructor(
			public callback: IntersectionObserverCallback,
			public options: IntersectionObserverInit
		) {
			intersections.push(this);
		}
	}
	class Resize {
		observe = vi.fn();
		unobserve = vi.fn();
		disconnect = vi.fn();
	}
	vi.stubGlobal('IntersectionObserver', Intersection);
	vi.stubGlobal('ResizeObserver', Resize);
	const root = element(),
		content = element(),
		cover = element();
	const animations: { cancel: ReturnType<typeof vi.fn>; complete: () => void }[] = [];
	const animate = vi.fn(() => {
		let complete!: () => void;
		const finished = new Promise<void>((resolve) => {
			complete = resolve;
		});
		const animation = { cancel: vi.fn(), complete, finished };
		animations.push(animation);
		return animation;
	});
	cover.animate = animate as unknown as typeof cover.animate;
	const position = vi.fn<AutoScrollController['prepareEntryPosition']>(() => ({
		changed: false,
		write: vi.fn()
	}));
	const scroll = {
		setEntryLocked: vi.fn<AutoScrollController['setEntryLocked']>(),
		prepareEntryPosition: position
	};
	const entry = new ConversationEntry(policy, scroll as unknown as AutoScrollController);
	entry.bind(root, content, cover);
	function frame() {
		for (const [id, fn] of [...frames]) {
			frames.delete(id);
			fn(16);
		}
	}
	function intersect(node: HTMLElement, visible: boolean) {
		const observer = intersections.at(-1)!;
		observer.callback(
			[
				{
					target: node,
					isIntersecting: visible,
					boundingClientRect: node.getBoundingClientRect(),
					intersectionRatio: visible ? 1 : 0,
					intersectionRect: node.getBoundingClientRect(),
					rootBounds: root.getBoundingClientRect(),
					time: 0
				}
			],
			observer as unknown as IntersectionObserver
		);
	}
	async function flush() {
		for (let i = 0; i < 5; i++) {
			frame();
			await Promise.resolve();
		}
	}
	return {
		entry,
		root,
		content,
		cover,
		element,
		frame,
		flush,
		intersect,
		intersections,
		animate,
		animations,
		scroll,
		position,
		off() {
			enabled = false;
			for (const fn of listeners) fn();
		}
	};
}

describe('conversation curtain', () => {
	it('waits only for visible work plus half a viewport, then removes inert before one fade', async () => {
		const h = harness();
		const visible = h.element(),
			distant = h.element();
		const ready = h.entry.register(visible, false);
		h.entry.register(distant, false);
		h.entry.begin({ key: 'A', origin: 'restored' });
		h.frame();
		expect(h.intersections.at(-1)?.options).toMatchObject({
			root: h.root,
			rootMargin: '300px 0px 0px 0px'
		});
		h.intersect(visible, true);
		h.intersect(distant, false);
		await h.flush();
		expect(h.content.inert).toBe(true);
		expect(h.animate).not.toHaveBeenCalled();
		ready.update(true);
		await h.flush();
		expect(h.content.inert).toBe(false);
		expect(h.entry.phase).toBe('revealing');
		expect(h.animate).toHaveBeenCalledExactlyOnceWith([{ opacity: 1 }, { opacity: 0 }], {
			duration: 700,
			easing: 'ease-out',
			fill: 'forwards'
		});
		h.animations[0].complete();
		await Promise.resolve();
		expect(h.cover.hidden).toBe(true);
		expect(h.entry.phase).toBe('idle');
		h.entry.destroy();
	});
	it.each([true, false])(
		'uses one 3000ms safety limit, including motion OFF (%s)',
		async (enabled) => {
			vi.useFakeTimers();
			const h = harness(enabled);
			const node = h.element();
			h.entry.register(node, false);
			h.entry.begin({ key: 'A', origin: 'restored' });
			h.frame();
			h.intersect(node, true);
			await h.flush();
			vi.advanceTimersByTime(CONVERSATION_ENTRY.safetyMs - 1);
			expect(h.entry.phase).toBe('preparing');
			vi.advanceTimersByTime(1);
			await h.flush();
			expect(h.content.inert).toBe(false);
			expect(h.entry.phase).toBe(enabled ? 'revealing' : 'idle');
			h.entry.destroy();
		}
	);
	it('created never covers; interrupted fades and stale completion cannot uncover a newer entry', async () => {
		const h = harness();
		h.entry.begin({ key: 'new', origin: 'created' });
		expect(h.entry.phase).toBe('idle');
		h.entry.begin({ key: 'A', origin: 'restored' });
		await h.flush();
		expect(h.entry.phase).toBe('revealing');
		h.entry.begin({ key: 'B', origin: 'restored' });
		expect(h.animations[0].cancel).toHaveBeenCalledOnce();
		h.animations[0].complete();
		await Promise.resolve();
		expect(h.entry.phase).toBe('preparing');
		expect(h.cover.hidden).toBe(false);
		await h.flush();
		h.off();
		expect(h.entry.phase).toBe('idle');
		h.entry.destroy();
	});
	it('anchors the branch control, never the message top or bottom for a missing control', async () => {
		const h = harness();
		const from = h.element(),
			to = h.element();
		const oldControl = h.element(),
			newControl = h.element();
		from.getBoundingClientRect = () => ({ top: -1800 }) as DOMRect;
		from.querySelector = vi.fn(() => oldControl) as HTMLElement['querySelector'];
		to.querySelector = vi.fn(() => newControl) as HTMLElement['querySelector'];
		h.entry.message(from, 'old');
		h.entry.message(to, 'next');
		h.entry.captureBranch('old', 'next');
		h.entry.begin({ key: 'branch', origin: 'branch' });
		await h.flush();
		expect(h.position).toHaveBeenCalledWith({ node: newControl, top: 120 });
		expect(from.querySelector).toHaveBeenCalledWith('[data-conversation-branch-anchor]');
		expect(h.scroll.setEntryLocked).toHaveBeenCalledWith(true, true);
		h.entry.captureBranch('missing', 'next');
		h.entry.begin({ key: 'missing', origin: 'branch' });
		await h.flush();
		expect(h.position.mock.calls.at(-1)).toEqual([{ node: h.root, top: 120 }]);
		h.entry.destroy();
	});
	it('treats a failed image as ready without waiting for the safety limit', async () => {
		const h = harness();
		const image = h.element() as HTMLImageElement;
		image.decode = vi.fn().mockRejectedValue(new Error('broken'));
		const action = entryImage(image, h.entry);
		h.entry.begin({ key: 'A', origin: 'restored' });
		h.frame();
		h.intersect(image, true);
		image.dispatchEvent(new Event('error'));
		await h.flush();
		expect(h.entry.phase).toBe('revealing');
		action.destroy();
		h.entry.destroy();
	});
	it.each([true, false])(
		'reveals by the safety deadline even when position never stabilizes (motion=%s)',
		async (enabled) => {
			vi.useFakeTimers();
			const h = harness(enabled);
			const write = vi.fn();
			h.position.mockReturnValue({ changed: true, write });
			h.entry.begin({ key: 'unstable', origin: 'branch' });
			await h.flush();
			expect(write).toHaveBeenCalled();
			vi.advanceTimersByTime(CONVERSATION_ENTRY.safetyMs - 1);
			await h.flush();
			expect(h.entry.phase).toBe('preparing');
			vi.advanceTimersByTime(1);
			h.frame();
			expect(h.content.inert).toBe(false);
			expect(h.entry.phase).toBe(enabled ? 'revealing' : 'idle');
			expect(h.content.style.minHeight).toBe('');
			if (enabled) {
				h.animations[0].complete();
				await Promise.resolve();
			}
			expect(h.cover.hidden).toBe(true);
			h.entry.destroy();
		}
	);
	it.each(
		[
			{ name: 'last, control preserved', height: 800, control: 750, expected: 200 },
			{ name: 'last, clamped to start', height: 650, control: 450, expected: 0 },
			{ name: 'last, clamped to end', height: 800, control: 790, expected: 200 },
			{ name: 'last, no scroll range', height: 450, control: 400, expected: 0 },
			{ name: 'middle, suffix remains', height: 2400, control: 1100, expected: 550 }
		].flatMap((test) => [false, true].map((reverse) => ({ ...test, reverse })))
	)(
		'reveals a shorter branch without reserving space ($name, reverse=$reverse)',
		async ({ height, control, expected, reverse }) => {
			const h = harness();
			const controller = new AutoScrollController({ isColumnReverse: reverse });
			let scrollHeight = 3000;
			const range = () => Math.max(0, scrollHeight - h.root.clientHeight);
			let scrollTop = reverse ? -200 : 2200;
			Object.defineProperties(h.root, {
				scrollHeight: { get: () => scrollHeight },
				scrollTop: {
					get: () => scrollTop,
					set: (value: number) => {
						scrollTop = Math.max(reverse ? -range() : 0, Math.min(reverse ? 0 : range(), value));
					}
				}
			});
			controller.setContainer(h.root);
			h.scroll.setEntryLocked.mockImplementation((...args) => controller.setEntryLocked(...args));
			h.position.mockImplementation((anchor) => controller.prepareEntryPosition(anchor));
			const from = h.element(),
				to = h.element(),
				oldControl = h.element(),
				newControl = h.element();
			// The message's top is far above the screen; only its footer is under the cursor.
			from.getBoundingClientRect = () => ({ top: -1800 }) as DOMRect;
			oldControl.getBoundingClientRect = () => ({ top: 550 }) as DOMRect;
			newControl.getBoundingClientRect = () =>
				({ top: control - scrollTop - (reverse ? range() : 0) }) as DOMRect;
			from.querySelector = vi.fn(() => oldControl) as HTMLElement['querySelector'];
			to.querySelector = vi.fn(() => newControl) as HTMLElement['querySelector'];
			h.entry.message(from, 'old');
			h.entry.message(to, 'next');
			h.entry.captureBranch('old', 'next');
			scrollHeight = height;
			h.root.scrollTop = scrollTop; // Native clamping when the long version disappears.
			h.entry.begin({ key: 'short', origin: 'branch' });
			await h.flush();
			expect(h.root.scrollTop + 0).toBe(expected - (reverse ? range() : 0) + 0);
			expect(newControl.getBoundingClientRect().top).toBe(control - expected);
			if (control - 550 >= 0 && control - 550 <= height - h.root.clientHeight)
				expect(newControl.getBoundingClientRect().top).toBe(550);
			expect(h.content.style.minHeight).toBe('');
			expect(h.root.scrollHeight).toBe(height);
			expect(h.content.inert).toBe(false);
			expect(h.entry.phase).toBe('revealing');
			h.animations[0].complete();
			await h.flush();
			expect(h.cover.hidden).toBe(true);
			expect(h.root.scrollTop + 0).toBe(expected - (reverse ? range() : 0) + 0);
			h.entry.destroy();
			controller.destroy();
		}
	);
	it('keeps rapid branch changes covered, ignores stale fades and deadlines, then restores at bottom', async () => {
		vi.useFakeTimers();
		const h = harness();
		const message = h.element(),
			control = h.element();
		message.querySelector = vi.fn(() => control) as HTMLElement['querySelector'];
		h.entry.message(message, 'A');
		h.entry.message(message, 'B');
		h.entry.captureBranch('A', 'B');
		h.entry.begin({ key: 'B1', origin: 'branch' });
		await h.flush();
		expect(h.entry.phase).toBe('revealing');
		vi.advanceTimersByTime(1000);
		h.entry.captureBranch('B', 'A');
		h.entry.begin({ key: 'A2', origin: 'branch' });
		h.entry.captureBranch('A', 'B');
		h.entry.begin({ key: 'B3', origin: 'branch' });
		expect(h.cover.style.opacity).toBe('1');
		expect(h.content.inert).toBe(true);
		h.animations[0].complete();
		await Promise.resolve();
		expect(h.entry.phase).toBe('preparing');
		h.position.mockReturnValue({ changed: true, write: vi.fn() });
		await h.flush();
		vi.advanceTimersByTime(2000);
		await h.flush();
		expect(h.entry.phase).toBe('preparing');
		expect(h.cover.hidden).toBe(false);
		h.position.mockReturnValue({ changed: false, write: vi.fn() });
		h.entry.begin({ key: 'sidebar', origin: 'restored' });
		await h.flush();
		expect(h.position.mock.calls.at(-1)).toEqual([undefined]);
		expect(h.scroll.setEntryLocked).toHaveBeenLastCalledWith(true, false);
		expect(h.entry.phase).toBe('revealing');
		h.animations.at(-1)!.complete();
		await Promise.resolve();
		expect(h.cover.hidden).toBe(true);
		h.entry.destroy();
	});
});

describe('shared layout frame', () => {
	it('reads all owners before writing, coalesces jobs, and defers footer geometry during fade', () => {
		const h = harness();
		const order: string[] = [];
		const a = {},
			b = {};
		const read = (name: string) => () => {
			order.push(`read:${name}`);
			return () => {
				order.push(`write:${name}`);
			};
		};
		scheduleLayout(h.root, a, read('discarded'));
		scheduleLayout(h.root, a, read('A'));
		scheduleLayout(h.root, b, read('B'));
		h.frame();
		expect(order).toEqual(['read:A', 'read:B', 'write:A', 'write:B']);
		holdLayout(h.root, true);
		scheduleLayout(h.root, a, read('footer'), true);
		h.frame();
		expect(order).toHaveLength(4);
		holdLayout(h.root, false);
		h.frame();
		expect(order.slice(-2)).toEqual(['read:footer', 'write:footer']);
		h.entry.destroy();
	});
});
