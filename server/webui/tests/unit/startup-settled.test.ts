import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	setStartupWallpaper,
	STARTUP_WINDOW_DELAY_MS,
	whenStartupSettled,
	whenStartupWindowMayOpen
} from '$lib/motion/startup';

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function harness(now = 0) {
	const fonts = deferred();
	const frames: FrameRequestCallback[] = [];
	const root = {
		ownerDocument: {
			fonts: { ready: fonts.promise },
			defaultView: {
				performance: { now: () => now },
				requestAnimationFrame: (callback: FrameRequestCallback) => frames.push(callback),
				cancelAnimationFrame: vi.fn()
			}
		}
	} as unknown as HTMLElement;
	const paint = async () => {
		frames.shift()?.(0);
		await flush();
	};
	return { root, fonts, frames, paint };
}

async function flush() {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('startup settled signal', () => {
	it('opens only after wallpaper preparation, fonts and two consecutive frames', async () => {
		const h = harness();
		const wallpaper = deferred();
		setStartupWallpaper(h.root, wallpaper.promise);
		const open = vi.fn();
		void whenStartupSettled(h.root).then(open);
		await flush();
		expect(open).not.toHaveBeenCalled();
		h.fonts.resolve();
		await flush();
		expect(h.frames).toHaveLength(0);
		wallpaper.resolve();
		await flush();
		expect(open).not.toHaveBeenCalled();
		await h.paint();
		expect(open).not.toHaveBeenCalled();
		await h.paint();
		expect(open).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('waits only for fonts and two frames without a wallpaper', async () => {
		const h = harness();
		const open = vi.fn();
		void whenStartupSettled(h.root).then(open);
		h.fonts.resolve();
		await flush();
		await h.paint();
		expect(open).not.toHaveBeenCalled();
		await h.paint();
		expect(open).toHaveBeenCalledOnce();
	});

	it('rechecks the current selection before publishing readiness', async () => {
		const h = harness();
		h.fonts.resolve();
		const open = vi.fn();
		void whenStartupSettled(h.root).then(open);
		await flush();
		const wallpaper = deferred();
		setStartupWallpaper(h.root, wallpaper.promise);
		await h.paint();
		await h.paint();
		expect(open).not.toHaveBeenCalled();
		wallpaper.resolve();
		await flush();
		await h.paint();
		await h.paint();
		expect(open).toHaveBeenCalledOnce();
	});

	it.each(['fonts', 'wallpaper', 'frames'])(
		'opens on the safety limit if %s stall',
		async (stall) => {
			const h = harness();
			if (stall !== 'fonts') h.fonts.resolve();
			if (stall === 'wallpaper') setStartupWallpaper(h.root, deferred().promise);
			const open = vi.fn();
			void whenStartupSettled(h.root).then(open);
			await vi.advanceTimersByTimeAsync(1499);
			expect(open).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(open).toHaveBeenCalledOnce();
			h.fonts.resolve();
			await flush();
			await h.paint();
			expect(open).toHaveBeenCalledOnce();
		}
	);
});

describe('startup window delay', () => {
	it('is one named 1500 ms value used by the About window', () => {
		expect(STARTUP_WINDOW_DELAY_MS).toBe(1500);
		const dialog = readFileSync(
			'src/lib/components/app/dialogs/DialogAboutLlampart.svelte',
			'utf8'
		);
		expect(dialog).toContain('whenStartupWindowMayOpen(document.documentElement)');
		expect(dialog).not.toMatch(/setTimeout|1500/);
	});

	it('does not open before 1500 ms from navigation start even when settled early', async () => {
		const h = harness(200);
		h.fonts.resolve();
		const open = vi.fn();
		void whenStartupWindowMayOpen(h.root).then(open);
		await flush();
		await h.paint();
		await h.paint();
		await vi.advanceTimersByTimeAsync(1299);
		expect(open).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(open).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('after 1500 ms waits for the settled signal and opens right after it', async () => {
		const h = harness(2000);
		const open = vi.fn();
		void whenStartupWindowMayOpen(h.root).then(open);
		await vi.advanceTimersByTimeAsync(0);
		expect(open).not.toHaveBeenCalled();
		h.fonts.resolve();
		await flush();
		await h.paint();
		expect(open).not.toHaveBeenCalled();
		await h.paint();
		expect(open).toHaveBeenCalledOnce();
	});

	it('still opens on the existing safety limit if startup never settles', async () => {
		const h = harness(1000);
		const open = vi.fn();
		void whenStartupWindowMayOpen(h.root).then(open);
		await vi.advanceTimersByTimeAsync(1499);
		expect(open).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(open).toHaveBeenCalledOnce();
	});
});
