import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentEntrance, imageEntrance } from '$lib/motion/content-entrance';
import { safeMotionSurfaces } from '$lib/motion/safe-surfaces';
import { textReveal } from '$lib/motion/text-reveal';
import type { MotionPolicy } from '$lib/motion/types';
import { RenderedTextLedger } from '$lib/motion/rendered-text';
import { AutoScrollController } from '$lib/hooks/use-auto-scroll.svelte';
import { settleMotionClone } from '$lib/motion/serialization';

afterEach(() => vi.unstubAllGlobals());

function policy() {
	let enabled = true;
	const listeners = new Set<() => void>();
	const value: MotionPolicy = {
		get enabled() {
			return enabled;
		},
		allows: () => enabled,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}
	};
	return {
		value,
		off() {
			enabled = false;
			for (const listener of listeners) listener();
		},
		listeners
	};
}
describe('owned motion handles', () => {
	function exitHarness() {
		const motion = policy();
		const properties = new Map<string, string>([['opacity', '0.8']]);
		let resolve!: () => void;
		const cancel = vi.fn();
		const animate = vi.fn<
			(
				frames: Keyframe[],
				options: KeyframeAnimationOptions
			) => {
				cancel: typeof cancel;
				finished: Promise<void>;
			}
		>(() => ({
			cancel,
			finished: new Promise<void>((r) => {
				resolve = r;
			})
		}));
		const node = {
			dataset: {},
			animate,
			style: {
				getPropertyValue: (key: string) => properties.get(key) ?? '',
				getPropertyPriority: () => '',
				setProperty: (key: string, value: string) => properties.set(key, value),
				removeProperty: (key: string) => properties.delete(key)
			},
			ownerDocument: {
				defaultView: { getComputedStyle: () => ({ opacity: '0.25', getPropertyValue: () => '' }) }
			}
		} as unknown as HTMLElement;
		const options = {
			policy: motion.value,
			identity: 'out',
			ready: true,
			kind: 'dialog',
			direction: 'out' as const
		};
		return { node, motion, animate, cancel, options, complete: () => resolve() };
	}
	it.each(['finish', 'off', 'destroy'])(
		'holds exit zero BEFORE cancelling on %s while still mounted',
		async (ending) => {
			const h = exitHarness();
			const action = contentEntrance(h.node, h.options);
			h.cancel.mockImplementation(() => expect(h.node.style.getPropertyValue('opacity')).toBe('0'));
			if (ending === 'finish') {
				h.complete();
				await Promise.resolve();
				await Promise.resolve();
			}
			if (ending === 'off') h.motion.off();
			if (ending === 'destroy') action.destroy();
			expect(h.node.style.getPropertyValue('opacity')).toBe('0');
			action.destroy();
			expect(h.motion.listeners.size).toBe(0);
		}
	);
	it('releases its endpoint on reopen, preserving the visible in/out continuity', () => {
		const h = exitHarness();
		const action = contentEntrance(h.node, h.options);
		action.update({ ...h.options, identity: 'in', direction: 'in' });
		expect(h.node.style.getPropertyValue('opacity')).toBe('0.8');
		expect(h.animate.mock.calls.at(-1)?.[0]?.[0]).toEqual({ opacity: '0.25' });
		action.destroy();
	});
	it('fades a dialog root even when it contains glass, retaining its zero through presence', async () => {
		const h = exitHarness();
		// If projected, this delegated child would be excluded and the full frame
		// would remain visible. Dialogs must not inspect/project their descendants.
		Object.assign(h.node, {
			children: [{ tagName: 'IMG', hasAttribute: () => true }],
			namespaceURI: 'http://www.w3.org/1999/xhtml'
		});
		const action = contentEntrance(h.node, { ...h.options, duration: 300 });
		expect(h.node.dataset.motionProjection).toBe('surface');
		expect(h.animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0.25 }, { opacity: 0 }]);
		expect(h.animate.mock.calls[0]?.[1]).toMatchObject({
			duration: 300,
			fill: 'forwards'
		});
		h.complete();
		await Promise.resolve();
		await Promise.resolve();
		expect(h.node.style.getPropertyValue('opacity')).toBe('0');
		action.destroy();
		expect(h.node.style.getPropertyValue('opacity')).toBe('0');
	});
	it('moves only explicit inset-safe surfaces; historical/repeated receipts do not replay', () => {
		const h = exitHarness();
		const options = { ...h.options, direction: 'in' as const, insetSafe: true };
		const action = contentEntrance(h.node, options);
		expect(h.animate.mock.calls[0]?.[0]).toEqual([
			{ opacity: 0, transform: 'translateY(4px)' },
			{ opacity: 0.25, transform: 'translateY(0)' }
		]);
		action.update(options);
		expect(h.animate).toHaveBeenCalledOnce();
		action.destroy();
		contentEntrance(h.node, { ...options, historical: true }).destroy();
		expect(h.animate).toHaveBeenCalledOnce();
	});
	it('settles an entrance on the resting opacity instead of flashing to 1', () => {
		const animate = vi.fn((frames: Keyframe[]) => {
			void frames;
			return { cancel: vi.fn(), finished: new Promise<void>(() => {}) };
		});
		const node = {
			dataset: {},
			animate,
			ownerDocument: {
				defaultView: { getComputedStyle: () => ({ opacity: '0.7', getPropertyValue: () => '' }) }
			}
		} as unknown as HTMLElement;
		const action = contentEntrance(node, {
			policy: policy().value,
			identity: 'close',
			ready: true,
			kind: 'dialog'
		});
		expect(animate.mock.calls[0]?.[0]).toEqual([{ opacity: 0 }, { opacity: 0.7 }]);
		action.destroy();
	});
	it('excludes glass and every glass ancestor, plus delegated async content', () => {
		function element(glass = false, children: HTMLElement[] = [], delegated = false) {
			return {
				children,
				namespaceURI: 'http://www.w3.org/1999/xhtml',
				tagName: 'DIV',
				hasAttribute: () => delegated,
				ownerDocument: {
					defaultView: {
						getComputedStyle: () => ({
							backdropFilter: glass ? 'blur(10px)' : 'none',
							getPropertyValue: () => ''
						})
					}
				}
			} as unknown as HTMLElement;
		}
		const label = element(),
			asynchronous = element(false, [], true);
		const glass = element(true, [label, asynchronous]);
		const plain = element(),
			parent = element(false, [plain, glass]);
		expect(safeMotionSurfaces(parent)).toEqual([plain, label]);
	});
	it('reveals decoded image pixels once and ignores an obsolete decode after source replacement', async () => {
		const motion = policy();
		const decodes: (() => void)[] = [];
		const animate = vi.fn(() => ({ cancel: vi.fn(), finished: new Promise(() => {}) }));
		class Image extends EventTarget {
			dataset = {};
			src = 'a.png';
			isConnected = true;
			complete = true;
			naturalWidth = 100;
			getAttribute() {
				return this.src;
			}
			decode() {
				return new Promise<void>((resolve) => decodes.push(resolve));
			}
			animate = animate;
		}
		const node = new Image();
		const options = {
			policy: motion.value,
			identity: 'message:image:A',
			ready: false,
			kind: 'image'
		};
		const action = imageEntrance(node as unknown as HTMLImageElement, options);
		expect(animate).not.toHaveBeenCalled();
		node.src = 'b.png';
		action.update({ ...options, identity: 'message:image:B' });
		decodes[0]();
		await Promise.resolve();
		expect(animate).not.toHaveBeenCalled();
		decodes[1]();
		await Promise.resolve();
		expect(animate).toHaveBeenCalledOnce();
		action.update({ ...options, identity: 'message:image:B', ready: true });
		expect(animate).toHaveBeenCalledOnce();
		motion.off();
		action.destroy();
		expect(motion.listeners.size).toBe(0);
	});
	it('waits for readiness, runs once, does not replay on resize/tooltip and settles live OFF', () => {
		const motion = policy();
		const cancel = vi.fn();
		const animate = vi.fn(() => ({ cancel, finished: new Promise(() => {}) }));
		const node = { dataset: {}, animate } as unknown as HTMLElement;
		const seen = new Set<string>();
		const options = {
			policy: motion.value,
			identity: 'message:chart:source',
			ready: false,
			kind: 'chart',
			seen
		};
		const action = contentEntrance(node, options);
		expect(animate).not.toHaveBeenCalled();
		action.update({ ...options, ready: true });
		action.update({ ...options, ready: true });
		expect(animate).toHaveBeenCalledExactlyOnceWith([{ opacity: 0 }, { opacity: 1 }], {
			duration: 180,
			easing: 'ease-out'
		});
		motion.off();
		expect(cancel).toHaveBeenCalledOnce();
		action.destroy();
		expect(motion.listeners.size).toBe(0);
		// A recreated owner with the same accepted receipt cannot replay.
		contentEntrance(node, { ...options, ready: true }).destroy();
		expect(animate).toHaveBeenCalledOnce();
	});
	it('lets CSS finish terminal text clocks, settles OFF immediately and schedules no animation frames', async () => {
		const motion = policy();
		const rafs = new Map<number, FrameRequestCallback>();
		let id = 0;
		const span = {
			dataset: { motionReveal: '1' },
			style: { opacity: '0', animation: '' },
			isConnected: true
		};
		const ledger = new RenderedTextLedger();
		ledger.records.set('1', { key: '1', startedAt: 0, durationMs: 550 });
		const node = {
			ownerDocument: {
				defaultView: {
					performance: { now: () => 100 },
					requestAnimationFrame: (fn: FrameRequestCallback) => {
						rafs.set(++id, fn);
						return id;
					},
					cancelAnimationFrame: (key: number) => rafs.delete(key)
				}
			},
			querySelectorAll: () => [span]
		} as unknown as HTMLElement;
		const options = { policy: motion.value, ledger, active: true, revision: 1 };
		const action = textReveal(node, options);
		await Promise.resolve();
		expect(span.style.animation).toBe('llampart-text-reveal 550ms ease-in-out -100ms both');
		expect(rafs.size).toBe(0);
		action.update({ ...options, active: false, revision: 2 });
		await Promise.resolve();
		expect(ledger.records.size).toBe(1);
		motion.off();
		expect(span.style.opacity).toBe('1');
		expect(rafs.size).toBe(0);
		expect(ledger.records.size).toBe(0);
		action.destroy();
		expect(motion.listeners.size).toBe(0);
	});
	it('rebases only its own CSS animation to a shorter inherited clock without restarting at zero opacity', async () => {
		const motion = policy();
		const ledger = new RenderedTextLedger();
		const updateTiming = vi.fn();
		const animation = {
			animationName: 'llampart-text-reveal',
			effect: { updateTiming },
			currentTime: 0
		};
		let now = 200;
		const span = {
			dataset: { motionReveal: '1' },
			style: { animation: '', opacity: '' },
			getAnimations: () => [animation]
		};
		ledger.records.set('1', { key: '1', startedAt: 100, durationMs: 550 });
		const node = {
			ownerDocument: { defaultView: { performance: { now: () => now } } },
			querySelectorAll: () => [span]
		} as unknown as HTMLElement;
		const options = { policy: motion.value, ledger, active: true, revision: 1 };
		const action = textReveal(node, options);
		await Promise.resolve();
		expect(updateTiming).toHaveBeenLastCalledWith({
			duration: 550,
			delay: -100,
			fill: 'both'
		});
		now = 250;
		ledger.records.get('1')!.durationMs = 300;
		action.update({ ...options, revision: 2 });
		await Promise.resolve();
		expect(updateTiming).toHaveBeenLastCalledWith({
			duration: 300,
			delay: -150,
			fill: 'both'
		});
		expect(animation.currentTime).toBe(0);
		expect(span.style.opacity).toBe('');
		action.destroy();
	});
	it('strips active and settled CSS wrappers only from the detached serialization clone', () => {
		const active = { childNodes: ['active'], replaceWith: vi.fn() };
		const settled = { childNodes: ['settled'], replaceWith: vi.fn() };
		const querySelectorAll = vi.fn(() => [active, settled]);
		const open = { data: 'llampart-source:leaf', remove: vi.fn() };
		const close = { data: '/llampart-source', remove: vi.fn() };
		const svelte = { data: '[', remove: vi.fn() };
		const comments = [open, close, svelte];
		let index = -1;
		const clone = {
			querySelectorAll,
			ownerDocument: {
				createTreeWalker: () => ({
					nextNode: () => comments[++index],
					get currentNode() {
						return comments[index];
					}
				})
			}
		} as unknown as HTMLElement;
		expect(settleMotionClone(clone)).toBe(clone);
		expect(querySelectorAll).toHaveBeenCalledWith(
			'[data-motion-reveal], [data-motion-settled], [data-motion-leaf]'
		);
		expect(active.replaceWith).toHaveBeenCalledWith('active');
		expect(settled.replaceWith).toHaveBeenCalledWith('settled');
		expect(open.remove).toHaveBeenCalledOnce();
		expect(close.remove).toHaveBeenCalledOnce();
		expect(svelte.remove).not.toHaveBeenCalled();
	});
});

describe('one layout-driven follow owner per scrollport', () => {
	function harness(reverse = false) {
		const rafs = new Map<number, FrameRequestCallback>();
		let id = 0;
		const observations: {
			callback: (
				records: { type: string; addedNodes?: unknown[]; removedNodes?: unknown[] }[]
			) => void;
			disconnect: ReturnType<typeof vi.fn>;
			observe: ReturnType<typeof vi.fn>;
		}[] = [];
		class Observer {
			disconnect = vi.fn();
			observe = vi.fn();
			unobserve = vi.fn();
			constructor(
				public callback: (
					records: { type: string; addedNodes?: unknown[]; removedNodes?: unknown[] }[]
				) => void
			) {
				observations.push(this);
			}
		}
		vi.stubGlobal('MutationObserver', Observer);
		vi.stubGlobal('ResizeObserver', Observer);
		class Element extends EventTarget {
			scrollTop = 0;
			scrollHeight = 400;
			clientHeight = 100;
			clientWidth = 100;
			overflowY = 'auto';
			overscrollBehaviorY = 'auto';
			flexDirection = 'column';
			ownerDocument = {
				defaultView: {
					requestAnimationFrame: (fn: FrameRequestCallback) => {
						rafs.set(++id, fn);
						return id;
					},
					cancelAnimationFrame: (key: number) => rafs.delete(key),
					getComputedStyle: (element: Element) => element
				}
			};
			querySelectorAll() {
				return [];
			}
			getBoundingClientRect() {
				return { left: 0, top: 0 };
			}
			closest() {
				return null;
			}
		}
		vi.stubGlobal('HTMLElement', Element);
		vi.stubGlobal('Element', Element);
		const element = new Element();
		const controller = new AutoScrollController({ isColumnReverse: reverse });
		controller.setContainer(element as unknown as HTMLElement);
		controller.startObserving();
		const frame = () => {
			for (const [key, fn] of [...rafs]) {
				rafs.delete(key);
				fn(16);
			}
		};
		return { controller, element, observations, rafs, frame, Element };
	}
	it.each([false, true])(
		'coalesces mutations, observes decoded/layout growth, suspends manual up and resumes only at bottom (reverse=%s)',
		(reverse) => {
			const h = harness(reverse);
			const resize = h.observations[0],
				mutation = h.observations[1];
			mutation.callback([{ type: 'characterData' }]);
			mutation.callback([{ type: 'characterData' }]);
			expect(h.rafs.size).toBe(1);
			h.frame();
			expect(h.element.scrollTop).toBe(reverse ? 0 : 300);
			const wheel = Object.assign(new Event('wheel'), { deltaY: -10 });
			h.element.dispatchEvent(wheel);
			h.element.scrollTop = reverse ? -50 : 250;
			h.controller.handleScroll();
			h.element.scrollHeight = 500;
			resize.callback([]);
			h.frame();
			expect(h.element.scrollTop).toBe(reverse ? -50 : 250);
			h.element.scrollTop = reverse ? 0 : 400;
			h.controller.handleScroll();
			h.element.scrollHeight = 600;
			resize.callback([]);
			h.frame();
			expect(h.element.scrollTop).toBe(reverse ? 0 : 500);
			h.controller.destroy();
			expect(h.observations.every((observer) => observer.disconnect.mock.calls.length)).toBe(true);
		}
	);
	it('invalidates queued frames AND observer deliveries on branch rebind/destroy', () => {
		const h = harness();
		const oldResize = h.observations[0],
			oldMutation = h.observations[1];
		oldMutation.callback([{ type: 'childList' }]);
		expect(h.rafs.size).toBe(1);
		h.controller.reset('branch-B');
		h.frame();
		expect(h.rafs.size).toBe(0);
		h.element.scrollTop = 10;
		oldResize.callback([]);
		oldMutation.callback([{ type: 'childList' }]);
		expect(h.element.scrollTop).toBe(10);
		expect(h.rafs.size).toBe(0);
		h.controller.destroy();
		h.observations.at(-1)!.callback([{ type: 'childList' }]);
		expect(h.rafs.size).toBe(0);
	});
	it('rejects a second writer rather than silently fighting it', () => {
		const h = harness();
		const second = new AutoScrollController();
		expect(() => second.setContainer(h.element as unknown as HTMLElement)).toThrow('already has');
		second.destroy();
		h.controller.destroy();
	});
	it('does not rescan the conversation for character commits or added subtrees', () => {
		const h = harness();
		const whole = vi.spyOn(h.element, 'querySelectorAll');
		const child = new h.Element();
		Object.assign(child, { matches: () => true });
		const subtree = vi.spyOn(child, 'querySelectorAll');
		h.observations[1].callback([{ type: 'characterData' }]);
		h.observations[1].callback([{ type: 'childList', addedNodes: [child] }]);
		expect(whole).not.toHaveBeenCalled();
		expect(subtree).toHaveBeenCalledOnce();
		expect(h.observations[0].observe).toHaveBeenCalledWith(child);
		h.controller.destroy();
	});
	it('accumulates manual input and does not reattach when pointer-up precedes the queued write', () => {
		const h = harness(true);
		h.controller.beginScrollbarDrag();
		h.controller.scrollToProgress(0.5);
		h.controller.endScrollbarDrag();
		h.frame();
		expect(h.element.scrollTop).toBe(-150);
		expect(h.controller.autoScrollEnabled).toBe(false);
		h.controller.scrollByPixels(-10);
		h.controller.scrollByPixels(-10);
		h.frame();
		expect(h.element.scrollTop).toBe(-170);
		h.controller.scrollToProgress(1);
		h.frame();
		expect(h.element.scrollTop).toBe(0);
		expect(h.controller.autoScrollEnabled).toBe(true);
		h.controller.destroy();
	});
	it('settles restored entry at bottom despite disabled follow and preserves branch anchors under its lock', () => {
		const h = harness(true);
		h.controller.setDisabled(true);
		h.element.scrollTop = -150;
		h.controller.setEntryLocked(true);
		const bottom = h.controller.prepareEntryPosition();
		expect(h.element.scrollTop).toBe(-150);
		bottom.write();
		expect(h.element.scrollTop).toBe(0);
		h.element.scrollTop = -150;
		const anchor = new h.Element();
		anchor.getBoundingClientRect = () => ({ top: 50, left: 0 });
		h.controller.setEntryLocked(true, true);
		h.controller.prepareEntryPosition({ node: anchor as unknown as HTMLElement, top: 100 }).write();
		expect(h.element.scrollTop).toBe(-200);
		h.observations[0].callback([]);
		h.frame();
		expect(h.element.scrollTop).toBe(-200);
		h.controller.destroy();
	});
	function wheelFrom(
		h: ReturnType<typeof harness>,
		target: InstanceType<typeof h.Element>,
		options = {}
	) {
		const event = Object.assign(new Event('wheel'), { deltaY: -10, deltaX: 0, ...options });
		event.composedPath = () => [target, h.element] as unknown as EventTarget[];
		h.element.dispatchEvent(event);
	}
	it('does not mistake an owned horizontal-only surface for a vertical scrollport', () => {
		const h = harness();
		const nested = new h.Element();
		nested.scrollHeight = nested.clientHeight;
		const local = new AutoScrollController();
		local.setContainer(nested as unknown as HTMLElement);
		wheelFrom(h, nested);
		expect(h.controller.userScrolledUp).toBe(true);
		local.destroy();
		h.controller.destroy();
	});
	it.each([false, true])(
		'respects nested vertical range and chains only at its edge (reverse=%s)',
		(reverse) => {
			const h = harness();
			const nested = new h.Element();
			nested.flexDirection = reverse ? 'column-reverse' : 'column';
			nested.scrollTop = reverse ? -100 : 100;
			wheelFrom(h, nested);
			expect(h.controller.userScrolledUp).toBe(false);
			nested.scrollTop = reverse ? -300 : 0;
			wheelFrom(h, nested);
			expect(h.controller.userScrolledUp).toBe(true);
			h.controller.enable();
			nested.overscrollBehaviorY = 'contain';
			wheelFrom(h, nested);
			expect(h.controller.userScrolledUp).toBe(false);
			h.controller.destroy();
		}
	);
	it.each([{ deltaX: 20 }, { shiftKey: true }, { ctrlKey: true }])(
		'does not pause vertical follow for horizontal/zoom gestures: %j',
		(options) => {
			const h = harness();
			wheelFrom(h, h.element, options);
			expect(h.controller.userScrolledUp).toBe(false);
			h.controller.destroy();
		}
	);
});
