import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WALLPAPER_ACCENT_LOCALSTORAGE_PREFIX } from '$lib/constants/localstorage-keys';

const WALLPAPER = '--llampart-theme-wallpaper';
const COLOR = '--llampart-frosted-glass-accent';
const source = (id: number) => `/wallpapers/frosted-glass/frosted-glass-0${id}.jpg`;
let storage: Map<string, string>;
let decode: ReturnType<typeof vi.fn>;
const cleanups: (() => void)[] = [];

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function harness() {
	const styles = new Map<string, string>();
	const writes: string[] = [];
	const classes = new Set<string>();
	const root = {
		dataset: { llampartMotion: 'on' },
		classList: {
			add: (...names: string[]) => names.forEach((name) => classes.add(name)),
			remove: (...names: string[]) => names.forEach((name) => classes.delete(name))
		},
		style: {
			getPropertyValue: (key: string) => styles.get(key) ?? '',
			setProperty: (key: string, value: string) => {
				if (key === WALLPAPER) writes.push(value);
				styles.set(key, value);
			},
			removeProperty: (key: string) => styles.delete(key)
		},
		setAttribute: vi.fn(),
		removeAttribute: vi.fn(),
		ownerDocument: {
			defaultView: {
				requestAnimationFrame: (callback: FrameRequestCallback) => {
					queueMicrotask(() => callback(0));
					return 1;
				},
				cancelAnimationFrame: vi.fn(),
				getComputedStyle: () => ({ getPropertyValue: (key: string) => styles.get(key) ?? '' })
			}
		},
		animate: vi.fn(() => ({
			finished: new Promise<void>(() => {}),
			cancel: vi.fn()
		}))
	} as unknown as HTMLElement;
	return { root, styles, writes };
}

// Warm Vite's transform cache outside individual test timeouts, including under load.
beforeAll(async () => {
	await import('$lib/themes/runtime');
	await import('$lib/motion/startup');
	await import('$lib/themes/frosted-glass/wallpaper-accent');
}, 30_000);

beforeEach(() => {
	vi.resetModules();
	storage = new Map();
	decode = vi.fn(async () => {});
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => storage.set(key, value)
	});
	vi.stubGlobal('window', {});
	vi.stubGlobal('caches', undefined);
	vi.stubGlobal(
		'Image',
		class {
			src = '';
			decode = decode;
		}
	);
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => new Response(new Blob(['image'])))
	);
	vi.stubGlobal('document', {
		createElement: () => ({
			getContext: () => ({
				drawImage: vi.fn(),
				getImageData: () => ({ data: new Uint8ClampedArray([10, 20, 30, 255]) })
			})
		})
	});
	let blob = 0;
	vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:ready-${++blob}`);
	vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	await Promise.resolve();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const config = (id: number) =>
	({
		theme: 'frosted-glass',
		frostedGlassWallpaper: `frosted-glass-0${id}`
	}) as SettingsConfigType;

describe('immediate Frosted Glass startup', () => {
	it('shares the existing decode and commit with the startup signal without another fetch', async () => {
		const pending = deferred();
		decode.mockImplementation(() => pending.promise);
		const { applyTheme } = await import('$lib/themes/runtime');
		const { whenStartupSettled } = await import('$lib/motion/startup');
		const h = harness();
		cleanups.push(applyTheme(h.root, config(3)));
		const open = vi.fn();
		void whenStartupSettled(h.root).then(open);
		await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
		expect(open).not.toHaveBeenCalled();
		pending.resolve();
		await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
		expect(h.styles.get(COLOR)).toBe('#0a141e');
		expect(fetch).toHaveBeenCalledOnce();
	});

	it('sets the selected URL synchronously even while persistent image storage is pending', async () => {
		vi.stubGlobal('caches', { open: () => new Promise(() => {}) });
		const { applyTheme } = await import('$lib/themes/runtime');
		const h = harness();
		cleanups.push(applyTheme(h.root, config(3)));
		expect(h.styles.get(WALLPAPER)).toBe(`url("${source(3)}?v=1")`);
		expect(h.writes).not.toContain('none');
		expect(fetch).not.toHaveBeenCalled();
		expect(h.root.animate).not.toHaveBeenCalled();
	});

	it('uses a previously calculated accent immediately after a fresh module load', async () => {
		const { prepareWallpaper } = await import('$lib/themes/frosted-glass/wallpaper-accent');
		const ready = await prepareWallpaper({
			id: 'frosted-glass-03',
			labelKey: '',
			src: source(3)
		});
		ready.release();
		expect(storage.has(WALLPAPER_ACCENT_LOCALSTORAGE_PREFIX + 'frosted-glass-03')).toBe(true);
		vi.resetModules();
		const pending = deferred();
		decode.mockImplementation(() => pending.promise);
		const { applyTheme } = await import('$lib/themes/runtime');
		const h = harness();
		cleanups.push(applyTheme(h.root, config(3)));
		expect(h.styles.get(COLOR)).toBe('#0a141e');
		expect(h.styles.get(WALLPAPER)).toBe(`url("${source(3)}?v=1")`);
		expect(h.root.animate).not.toHaveBeenCalled();
	});

	it('keeps the initial URL after decoding, but prepares and crossfades a later selection', async () => {
		const { applyTheme } = await import('$lib/themes/runtime');
		const h = harness();
		cleanups.push(applyTheme(h.root, config(3)));
		expect(h.styles.get(COLOR)).toBe('#899492');
		await vi.waitFor(() => expect(h.styles.get(COLOR)).toBe('#0a141e'));
		expect(h.styles.get(WALLPAPER)).toBe(`url("${source(3)}?v=1")`);
		expect(h.root.animate).not.toHaveBeenCalled();
		const pending = deferred();
		decode.mockImplementation(() => pending.promise);
		cleanups.push(applyTheme(h.root, config(2)));
		await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(2));
		expect(h.styles.get(WALLPAPER)).toBe(`url("${source(3)}?v=1")`);
		expect(h.root.animate).not.toHaveBeenCalled();
		pending.resolve();
		await vi.waitFor(() => expect(h.root.animate).toHaveBeenCalledOnce());
		expect(h.styles.get('--llampart-theme-wallpaper-previous')).toBe(`url("${source(3)}?v=1")`);
		expect(h.styles.get(WALLPAPER)).toBe('url("blob:ready-2")');
		expect(h.writes).not.toContain('none');
	});

	it('can crossfade away from the visible initial image before its accent is ready', async () => {
		const pending = deferred();
		decode.mockImplementationOnce(() => pending.promise);
		const { applyTheme } = await import('$lib/themes/runtime');
		const h = harness();
		cleanups.push(applyTheme(h.root, config(3)));
		await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
		cleanups.push(applyTheme(h.root, config(2)));
		await vi.waitFor(() => expect(h.root.animate).toHaveBeenCalledOnce());
		expect(h.styles.get('--llampart-theme-wallpaper-previous')).toBe(`url("${source(3)}?v=1")`);
		pending.resolve();
		await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ready-1'));
		expect(h.styles.get(WALLPAPER)).toBe('url("blob:ready-2")');
	});

	it('starts synchronously again after leaving the theme, without a fade', async () => {
		const { applyTheme } = await import('$lib/themes/runtime');
		const h = harness();
		applyTheme(h.root, config(3))();
		await Promise.resolve();
		cleanups.push(applyTheme(h.root, config(2)));
		expect(h.styles.get(WALLPAPER)).toBe(`url("${source(2)}?v=1")`);
		expect(h.root.animate).not.toHaveBeenCalled();
	});

	it('matches cached custom accents by content, not a temporary URL or just the wallpaper ID', async () => {
		const { prepareWallpaper, getCachedWallpaperAccent } =
			await import('$lib/themes/frosted-glass/wallpaper-accent');
		const selected = { id: 'custom', labelKey: '', src: 'data:first', isCustom: true };
		const ready = await prepareWallpaper({ ...selected, src: 'blob:temporary' }, selected);
		expect(getCachedWallpaperAccent(selected)).toBe('#0a141e');
		expect(getCachedWallpaperAccent({ ...selected, src: 'data:second' })).toBe('#899492');
		expect(storage.get(WALLPAPER_ACCENT_LOCALSTORAGE_PREFIX + 'custom')).not.toContain('data:');
		ready.release();
	});

	it('ignores malformed, obsolete or inaccessible accent storage', async () => {
		const { getCachedWallpaperAccent } = await import('$lib/themes/frosted-glass/wallpaper-accent');
		const selected = { id: 'test', labelKey: '', src: source(3) };
		for (const value of [
			'not JSON',
			'null',
			JSON.stringify({ source: `old:${source(3)}`, color: '#123456' }),
			JSON.stringify({ source: `1:${source(3)}`, color: 'red' })
		]) {
			storage.set(WALLPAPER_ACCENT_LOCALSTORAGE_PREFIX + 'test', value);
			expect(getCachedWallpaperAccent(selected)).toBe('#899492');
		}
		vi.stubGlobal('localStorage', {
			getItem: () => {
				throw new Error('denied');
			}
		});
		expect(getCachedWallpaperAccent(selected)).toBe('#899492');
	});
});
