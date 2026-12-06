import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	WallpaperTransition,
	type WallpaperFrame,
	type WallpaperRequest
} from '$lib/motion/wallpaper';
import { prepareWallpaper } from '$lib/themes/frosted-glass/wallpaper-accent';

const WALLPAPER = '--llampart-theme-wallpaper';
const PREVIOUS = '--llampart-theme-wallpaper-previous';
const PROGRESS = '--llampart-theme-wallpaper-progress';
const COLOR = '--test-wallpaper-color';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

function frame(src: string): WallpaperFrame {
	return { src, color: `#${src}`, image: {} as HTMLImageElement, release: vi.fn() };
}

function harness() {
	const styles = new Map<string, string>();
	const attributes = new Set<string>();
	const media = Object.assign(new EventTarget(), { matches: false });
	const animations: {
		cancel: ReturnType<typeof vi.fn>;
		pause: ReturnType<typeof vi.fn>;
		play: ReturnType<typeof vi.fn>;
		finished: Promise<void>;
		complete: () => void;
	}[] = [];
	const animate = vi.fn(() => {
		const done = deferred<void>();
		const animation = {
			cancel: vi.fn(),
			pause: vi.fn(),
			play: vi.fn(),
			finished: done.promise,
			complete: () => done.resolve()
		};
		animations.push(animation);
		return animation;
	});
	const root = {
		dataset: { llampartMotion: 'on' },
		style: {
			getPropertyValue: (key: string) => styles.get(key) ?? '',
			setProperty: (key: string, value: string) => styles.set(key, value),
			removeProperty: (key: string) => styles.delete(key)
		},
		setAttribute: (name: string) => attributes.add(name),
		removeAttribute: (name: string) => attributes.delete(name),
		ownerDocument: {
			defaultView: {
				matchMedia: () => media,
				getComputedStyle: () => ({ getPropertyValue: (key: string) => styles.get(key) ?? '' })
			}
		},
		animate
	} as unknown as HTMLElement;
	const snapshot = vi.fn(async () => frame('composite'));
	const transition = new WallpaperTransition(root, snapshot);
	const request = (key: string, value = frame(key), source = key): WallpaperRequest => ({
		key,
		source,
		colorProperty: COLOR,
		prepare: vi.fn(async () => value)
	});
	const flush = async () => {
		for (let i = 0; i < 12; i++) await Promise.resolve();
	};
	return {
		transition,
		root,
		styles,
		attributes,
		media,
		animations,
		animate,
		snapshot,
		request,
		flush
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('shared wallpaper presentation', () => {
	it('keeps the old image until preparation finishes and never fades the initial application', async () => {
		const h = harness();
		h.transition.update(h.request('a'));
		await h.flush();
		expect(h.styles.get(WALLPAPER)).toBe('url("a")');
		expect(h.animate).not.toHaveBeenCalled();
		const ready = deferred<WallpaperFrame>();
		h.transition.update({ ...h.request('b'), prepare: () => ready.promise });
		await h.flush();
		expect(h.styles.get(WALLPAPER)).toBe('url("a")');
		expect(h.styles.get(COLOR)).toBe('#a');
		ready.resolve(frame('b'));
		await h.flush();
		expect(h.styles.get(WALLPAPER)).toBe('url("b")');
		expect(h.styles.get(PREVIOUS)).toBe('url("a")');
		expect(h.animate).toHaveBeenCalledExactlyOnceWith(
			[
				{ [PROGRESS]: '1', [COLOR]: '#a' },
				{ [PROGRESS]: '0', [COLOR]: '#b' }
			],
			{ duration: 600, easing: 'ease-in-out', fill: 'forwards' }
		);
		h.animations[0].complete();
		await h.flush();
		expect(h.styles.has(PREVIOUS)).toBe(false);
		expect(h.attributes.size).toBe(0);
		h.transition.destroy();
	});

	it('lets the last selection win and releases obsolete preparations', async () => {
		const h = harness();
		h.transition.update(h.request('a'));
		await h.flush();
		const slow = deferred<WallpaperFrame>();
		const obsolete = frame('b');
		h.transition.update({ ...h.request('b'), prepare: () => slow.promise });
		h.transition.update(h.request('c'));
		await h.flush();
		slow.resolve(obsolete);
		await h.flush();
		expect(h.styles.get(WALLPAPER)).toBe('url("c")');
		expect(obsolete.release).toHaveBeenCalledOnce();
		h.transition.destroy();
	});

	it('ignores a cache blob URL replacement of the same content and retains an in-flight fade', async () => {
		const h = harness();
		h.transition.update(h.request('a'));
		await h.flush();
		h.transition.update(h.request('b'));
		await h.flush();
		const cached = h.request('b', frame('blob:b'), 'blob:b');
		h.transition.update(cached);
		await h.flush();
		expect(cached.prepare).not.toHaveBeenCalled();
		expect(h.animate).toHaveBeenCalledOnce();
		expect(h.styles.get(PREVIOUS)).toBe('url("a")');
		h.transition.destroy();
	});

	it.each(['off', 'reduced'] as const)(
		'waits for readiness but switches without fading for %s',
		async (mode) => {
			const h = harness();
			h.transition.update(h.request('a'));
			await h.flush();
			if (mode === 'off') h.root.dataset.llampartMotion = 'off';
			else h.media.matches = true;
			h.transition.update(h.request('b'));
			await h.flush();
			expect(h.styles.get(WALLPAPER)).toBe('url("b")');
			expect(h.animate).not.toHaveBeenCalled();
			h.transition.destroy();
		}
	);

	it('settles an active fade when reduced motion changes', async () => {
		const h = harness();
		h.transition.update(h.request('a'));
		await h.flush();
		h.transition.update(h.request('b'));
		await h.flush();
		h.media.matches = true;
		h.media.dispatchEvent(new Event('change'));
		expect(h.animations[0].cancel).toHaveBeenCalledOnce();
		expect(h.styles.get(WALLPAPER)).toBe('url("b")');
		expect(h.styles.has(PREVIOUS)).toBe(false);
		h.transition.destroy();
	});

	it('retargets from the currently visible composite, not from either endpoint', async () => {
		const h = harness();
		h.transition.update(h.request('a'));
		await h.flush();
		h.transition.update(h.request('b'));
		await h.flush();
		h.styles.set(PROGRESS, '0.5');
		h.styles.set(COLOR, '#mixed');
		h.transition.update(h.request('c'));
		await h.flush();
		expect(h.snapshot).toHaveBeenCalledOnce();
		expect(h.snapshot.mock.calls[0]).toMatchObject([
			h.root,
			{ src: 'b' },
			{ src: 'a' },
			0.5,
			'#mixed'
		]);
		expect(h.styles.get(PREVIOUS)).toBe('url("composite")');
		expect(h.styles.get(WALLPAPER)).toBe('url("c")');
		expect(h.animations[0].pause).toHaveBeenCalledOnce();
		h.animations[0].complete();
		await h.flush();
		expect(h.styles.get(PREVIOUS)).toBe('url("composite")');
		h.transition.destroy();
	});

	it('keeps a ready wallpaper during cache lookup, errors and disposal of a stale load', async () => {
		const h = harness();
		h.transition.update(h.request('a'));
		await h.flush();
		h.transition.update(h.request('pending', frame('pending'), ''));
		await h.flush();
		expect(h.styles.get(WALLPAPER)).toBe('url("a")');
		h.transition.update({
			...h.request('bad'),
			prepare: async () => {
				throw new Error('broken');
			}
		});
		await h.flush();
		expect(h.styles.get(WALLPAPER)).toBe('url("a")');
		const ready = deferred<WallpaperFrame>();
		const late = frame('late');
		h.transition.update({ ...h.request('late'), prepare: () => ready.promise });
		h.transition.destroy();
		ready.resolve(late);
		await h.flush();
		expect(late.release).toHaveBeenCalledOnce();
		expect(h.styles.has(WALLPAPER)).toBe(false);
	});
});

describe('wallpaper readiness', () => {
	it('waits for image decoding and computes the accent before publishing a frame', async () => {
		const decoded = deferred<void>();
		const image = { src: '', decode: vi.fn(() => decoded.promise) };
		vi.stubGlobal(
			'Image',
			class {
				constructor() {
					return image;
				}
			}
		);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response(new Blob(['image'])))
		);
		vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ready');
		const release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
		const drawImage = vi.fn();
		vi.stubGlobal('document', {
			createElement: () => ({
				width: 0,
				height: 0,
				getContext: () => ({
					drawImage,
					getImageData: () => ({ data: new Uint8ClampedArray([10, 20, 30, 255]) })
				})
			})
		});
		const result = prepareWallpaper({ id: 'a', src: '/a.jpg', labelKey: 'a' });
		let published = false;
		void result.then(() => {
			published = true;
		});
		for (let i = 0; i < 12; i++) await Promise.resolve();
		expect(published).toBe(false);
		expect(drawImage).not.toHaveBeenCalled();
		decoded.resolve();
		const ready = await result;
		expect(image.decode).toHaveBeenCalledOnce();
		expect(drawImage).toHaveBeenCalled();
		expect(ready.color).toBe('#0a141e');
		ready.release();
		expect(release).toHaveBeenCalledWith('blob:ready');
	});
});
