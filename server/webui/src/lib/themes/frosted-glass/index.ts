import { Sparkles } from '@lucide/svelte';
import { ColorMode } from '$lib/enums/ui';
import type { ThemeDefinition } from '../types';
import { FROSTED_GLASS_CONFIG_DEFAULT, FROSTED_GLASS_CONFIG_INFO } from './config';
import {
	beginWallpaperSettingsPreview,
	CUSTOM_FROSTED_GLASS_WALLPAPER_EVENT,
	getFrostedGlassWallpaper,
	resolveCustomWallpaperDisplaySrc
} from './wallpapers';
import {
	GLASS_STYLE_PROPERTIES,
	VISUALIZATION_STYLE_PROPERTIES,
	resolveGlassMaterials,
	resolveVisualizationFill
} from './materials';
import { getCachedWallpaperAccent, prepareWallpaper } from './wallpaper-accent';
import { WALLPAPER_PROPERTIES } from '$lib/motion/wallpaper';
import { CHART_STYLE_PROPERTIES, resolveChartPalette } from './chart-palette';
import {
	BUNDLED_WALLPAPER_CACHE_EVENT,
	BUNDLED_WALLPAPER_CACHE_VERSION,
	resolveBundledWallpaperSrc
} from './bundled-wallpaper-cache';

export const frostedGlassTheme = {
	id: ColorMode.FROSTED_GLASS,
	labelKey: 'settings.themeFrostedGlass',
	icon: Sparkles,
	colorScheme: 'light',
	rootClass: 'has-frosted-glass-theme',
	ownedClasses: ['has-frosted-glass-theme', 'has-frosted-glass-opaque'],
	ownedStyleProperties: [
		'--llampart-theme-wallpaper',
		...WALLPAPER_PROPERTIES,
		'--llampart-frosted-glass-accent',
		...CHART_STYLE_PROPERTIES,
		...VISUALIZATION_STYLE_PROPERTIES,
		...GLASS_STYLE_PROPERTIES
	],
	runtimeRefreshEvents: [CUSTOM_FROSTED_GLASS_WALLPAPER_EVENT, BUNDLED_WALLPAPER_CACHE_EVENT],
	beginSettingsPreview: beginWallpaperSettingsPreview,
	motion: {
		textReveal: true,
		contentEntrance: true,
		conversationEntry: true,
		dialogEntry: true,
		navigation: true,
		messageEntry: false,
		screenTransitions: false
	},
	configDefaults: FROSTED_GLASS_CONFIG_DEFAULT,
	configInfo: FROSTED_GLASS_CONFIG_INFO,
	resolveRuntime: (config, revision) => {
		const selected = getFrostedGlassWallpaper(config.frostedGlassWallpaper, revision);
		const wallpaper = {
			...selected,
			src: selected.isCustom
				? resolveCustomWallpaperDisplaySrc(selected.src)
				: resolveBundledWallpaperSrc(selected.src)
		};
		// Initial presentation must not wait for Cache Storage, fetch or decode.
		// Later user selections still keep the previous wallpaper until prepared.
		const initialSrc = wallpaper.src || `${selected.src}?v=${BUNDLED_WALLPAPER_CACHE_VERSION}`;
		const accent = getCachedWallpaperAccent(selected);
		return {
			wallpaper: {
				key: `${selected.id}:${selected.src}`,
				source: wallpaper.src,
				colorProperty: '--llampart-frosted-glass-accent',
				initial: () => {
					const image = new Image();
					image.src = initialSrc;
					return { src: initialSrc, image, color: accent, release: () => {} };
				},
				prepare: () => prepareWallpaper(wallpaper, selected)
			},
			classes: config.frostedGlassOpaque ? ['has-frosted-glass-opaque'] : [],
			styles: {
				...resolveChartPalette(),
				...resolveGlassMaterials(config),
				...resolveVisualizationFill(config),
				'--llampart-frosted-glass-accent': accent,
				'--llampart-theme-wallpaper': `url("${initialSrc}")`
			}
		};
	}
} as const satisfies ThemeDefinition;

export * from './wallpapers';
