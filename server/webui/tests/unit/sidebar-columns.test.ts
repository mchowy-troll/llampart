import { afterEach, describe, expect, it, vi } from 'vitest';
import { sidebarColumns } from '$lib/actions/sidebar-columns';

vi.mock('svelte', () => ({ tick: () => Promise.resolve() }));

function setup(duration = '225ms') {
	const calls: {
		target: string;
		frames: Keyframe[];
		timing: KeyframeAnimationOptions;
		cancel: ReturnType<typeof vi.fn>;
		finish: () => void;
	}[] = [];
	const animate = (target: string) => (frames: Keyframe[], timing: KeyframeAnimationOptions) => {
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const cancel = vi.fn(() => finish());
		calls.push({ target, frames, timing, cancel, finish });
		return { finished, cancel };
	};
	let width = 456,
		x = 250,
		y = 100;
	const frame = { getBoundingClientRect: () => ({ width }), animate: animate('frame') };
	const item = { animate: animate('item') };
	const card = {
		dataset: { conversationSelectionId: 'a' },
		getBoundingClientRect: () => ({ left: x, top: y, width: 200 }),
		closest: () => item
	};
	const media = Object.assign(new EventTarget(), { matches: false });
	const rafs = new Map<number, FrameRequestCallback>();
	let rafId = 0;
	const view = {
		matchMedia: () => media,
		requestAnimationFrame: (callback: FrameRequestCallback) => {
			rafs.set(++rafId, callback);
			return rafId;
		},
		cancelAnimationFrame: (id: number) => rafs.delete(id)
	};
	const node = Object.assign(new EventTarget(), {
		ownerDocument: { defaultView: view },
		querySelector: () => frame,
		querySelectorAll: () => [card],
		setAttribute: vi.fn(),
		removeAttribute: vi.fn()
	});
	const observers: { disconnect: ReturnType<typeof vi.fn> }[] = [];
	class Observer {
		observe = vi.fn();
		disconnect = vi.fn();
		constructor() {
			observers.push(this);
		}
	}
	vi.stubGlobal('ResizeObserver', Observer);
	vi.stubGlobal('MutationObserver', Observer);
	vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => duration }));
	const action = sidebarColumns(node as unknown as HTMLElement, { compact: false, open: true });
	for (const [id, callback] of rafs) {
		rafs.delete(id);
		callback(0);
	}
	const layout = () => {
		width = 216;
		x = 25;
		y = 220;
	};
	return { action, calls, layout, media, observers, node };
}

afterEach(() => vi.unstubAllGlobals());

describe('column-only sidebar animation', () => {
	it('animates frame width and card position for 225ms, never card geometry or transforms', async () => {
		const { action, calls, layout } = setup();
		action.update({ compact: true, open: true });
		layout();
		await Promise.resolve();
		expect(calls.map((c) => [c.target, c.frames, c.timing])).toEqual([
			['frame', [{ width: '456px' }, { width: '216px' }], { duration: 225, easing: 'ease-out' }],
			[
				'item',
				[
					{ left: '225px', top: '-120px' },
					{ left: '0px', top: '0px' }
				],
				{ duration: 225, easing: 'ease-out' }
			]
		]);
		action.destroy();
		expect(calls.every((c) => c.cancel.mock.calls.length === 1)).toBe(true);
	});
	it('reads the minified build notation of the duration token', async () => {
		const { action, calls, layout } = setup('.225s');
		action.update({ compact: true, open: true });
		layout();
		await Promise.resolve();
		expect(calls.map((c) => c.timing)).toEqual([
			{ duration: 225, easing: 'ease-out' },
			{ duration: 225, easing: 'ease-out' }
		]);
		action.destroy();
	});
	it('does not apply column animations to hide or reopen, even when both states change together', async () => {
		const { action, calls, layout } = setup();
		action.update({ compact: true, open: false });
		layout();
		await Promise.resolve();
		action.update({ compact: true, open: true });
		await Promise.resolve();
		expect(calls).toEqual([]);
		action.destroy();
	});
	it('skips motion when reduced motion is requested and cancels on a live preference change', async () => {
		const { action, calls, layout, media } = setup();
		media.matches = true;
		action.update({ compact: true, open: true });
		layout();
		await Promise.resolve();
		expect(calls).toEqual([]);
		media.matches = false;
		action.update({ compact: false, open: true });
		await Promise.resolve();
		expect(calls).toHaveLength(2);
		media.matches = true;
		media.dispatchEvent(new Event('change'));
		expect(calls.every((c) => c.cancel.mock.calls.length === 1)).toBe(true);
		action.destroy();
	});
	it('invalidates a pending tick and releases observers on unmount', async () => {
		const { action, calls, observers, node } = setup();
		action.update({ compact: true, open: true });
		action.destroy();
		await Promise.resolve();
		expect(calls).toEqual([]);
		expect(observers.every((o) => o.disconnect.mock.calls.length === 1)).toBe(true);
		expect(node.removeAttribute).toHaveBeenCalledWith('data-sidebar-columns-animating');
	});
});
