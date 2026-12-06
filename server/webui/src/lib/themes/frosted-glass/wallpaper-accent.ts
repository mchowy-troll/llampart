import type { FrostedGlassWallpaper } from './wallpapers';
import type { WallpaperFrame } from '$lib/motion/wallpaper';
import { WALLPAPER_ACCENT_LOCALSTORAGE_PREFIX } from '$lib/constants/localstorage-keys';
import { BUNDLED_WALLPAPER_CACHE_VERSION } from './bundled-wallpaper-cache';

export const WALLPAPER_ACCENT_EVENT = 'llampart:frosted-glass:wallpaper-accent-change';
export const FALLBACK_WALLPAPER_ACCENT = '#899492';

// Alpha-weighted, 5–95% winsorized channel means limit isolated highlights/dark pixels.
// The caller samples just 32×32 pixels; the shared material palette mixes this
// representative color into a near-white, low-saturation tint independently of alpha.
export function averageWallpaperColor(pixels: Uint8ClampedArray): string {
	const histograms = Array.from({ length: 3 }, () => new Float64Array(256));
	let total = 0;
	for (let i = 0; i < pixels.length; i += 4) {
		const alpha = pixels[i + 3] / 255;
		for (let channel = 0; channel < 3; channel++) histograms[channel][pixels[i + channel]] += alpha;
		total += alpha;
	}
	if (total === 0) return FALLBACK_WALLPAPER_ACCENT;
	const channels = histograms.map((histogram) => {
		const quantile = (fraction: number) => {
			let count = 0;
			for (let value = 0; value < 256; value++) {
				count += histogram[value];
				if (count >= total * fraction) return value;
			}
			return 255;
		};
		const low = quantile(0.05),
			high = quantile(0.95);
		let sum = 0;
		for (let value = 0; value < 256; value++)
			sum += Math.max(low, Math.min(high, value)) * histogram[value];
		return Math.round(sum / total)
			.toString(16)
			.padStart(2, '0');
	});
	return `#${channels.join('')}`;
}

// One entry per wallpaper ID: replacing a custom image does not retain its data URL.
const cache = new Map<string, { src: string; color: string }>();

// Fingerprint custom content, not its temporary blob URL; never duplicate a large
// Data URL in localStorage. Keep only the most recent source fingerprint in memory.
let fingerprint: { src: string; key: string } | undefined;
function accentSource(wallpaper: FrostedGlassWallpaper): string {
	if (!wallpaper.isCustom) return `${BUNDLED_WALLPAPER_CACHE_VERSION}:${wallpaper.src}`;
	if (fingerprint?.src === wallpaper.src) return fingerprint.key;
	let first = 2166136261;
	let second = 5381;
	for (let i = 0; i < wallpaper.src.length; i++) {
		const code = wallpaper.src.charCodeAt(i);
		first = Math.imul(first ^ code, 16777619);
		second = Math.imul(second, 33) ^ code;
	}
	const key = `${wallpaper.src.length}:${first >>> 0}:${second >>> 0}`;
	fingerprint = { src: wallpaper.src, key };
	return key;
}

export function getCachedWallpaperAccent(wallpaper: FrostedGlassWallpaper): string {
	try {
		const stored = globalThis.localStorage?.getItem(
			WALLPAPER_ACCENT_LOCALSTORAGE_PREFIX + wallpaper.id
		);
		const entry = stored ? JSON.parse(stored) : undefined;
		if (entry?.source === accentSource(wallpaper) && /^#[\da-f]{6}$/i.test(entry.color))
			return entry.color;
	} catch {
		// Storage is optional; an unknown accent is computed after loading as before.
	}
	return FALLBACK_WALLPAPER_ACCENT;
}

function rememberWallpaperAccent(wallpaper: FrostedGlassWallpaper, color: string): void {
	try {
		globalThis.localStorage?.setItem(
			WALLPAPER_ACCENT_LOCALSTORAGE_PREFIX + wallpaper.id,
			JSON.stringify({ source: accentSource(wallpaper), color })
		);
	} catch {
		// Quota/security failures must not prevent wallpaper presentation.
	}
}

function sampleWallpaper(image: HTMLImageElement): string | undefined {
	const canvas = document.createElement('canvas');
	try {
		canvas.width = canvas.height = 32;
		const context = canvas.getContext('2d', { willReadFrequently: true });
		if (!context) return undefined;
		context.drawImage(image, 0, 0, 32, 32);
		return averageWallpaperColor(context.getImageData(0, 0, 32, 32).data);
	} catch {
		return undefined;
	} finally {
		canvas.width = canvas.height = 0;
	}
}

/** Keep a presentation-owned URL alive even when the asset cache changes selection. */
export async function prepareWallpaper(
	wallpaper: FrostedGlassWallpaper,
	identity = wallpaper
): Promise<WallpaperFrame> {
	const response = await fetch(wallpaper.src);
	if (!response.ok) throw new Error('Wallpaper request failed');
	const src = URL.createObjectURL(await response.blob());
	try {
		const image = new Image();
		image.src = src;
		await image.decode();
		const sampled = sampleWallpaper(image);
		if (sampled !== undefined) rememberWallpaperAccent(identity, sampled);
		return {
			src,
			image,
			color: sampled ?? getCachedWallpaperAccent(identity),
			release: () => URL.revokeObjectURL(src)
		};
	} catch (error) {
		URL.revokeObjectURL(src);
		throw error;
	}
}

export function resolveWallpaperAccent(wallpaper: FrostedGlassWallpaper): string {
	const cached = cache.get(wallpaper.id);
	if (cached?.src === wallpaper.src) return cached.color;
	if (typeof document === 'undefined' || typeof Image === 'undefined')
		return FALLBACK_WALLPAPER_ACCENT;
	const entry = { src: wallpaper.src, color: FALLBACK_WALLPAPER_ACCENT };
	cache.set(wallpaper.id, entry);
	const image = new Image();
	const release = () => {
		image.onload = image.onerror = null;
	};
	image.onerror = release;
	image.onload = () => {
		release();
		if (cache.get(wallpaper.id) !== entry) return;
		const color = sampleWallpaper(image);
		if (color === undefined) return;
		entry.color = color;
		globalThis.dispatchEvent(new CustomEvent(WALLPAPER_ACCENT_EVENT));
	};
	image.src = wallpaper.src;
	return entry.color;
}
