import { getThemeDefinition, THEME_REGISTRY } from './registry';
import type { ThemeRuntimeState } from './types';
import { setStartupWallpaper } from '$lib/motion/startup';
import {
	WALLPAPER_PROPERTIES,
	WallpaperTransition,
	type WallpaperRequest
} from '$lib/motion/wallpaper';

/** Optional decorative presentation; themes still own IO and accent calculation. */
export type WallpaperRuntimeState = ThemeRuntimeState & { wallpaper?: WallpaperRequest };
const applications = new WeakMap<
	HTMLElement,
	{ theme: string; version: number; wallpaper?: WallpaperTransition; clear: () => void }
>();

const THEME_CLASSES = new Set(
	Object.values(THEME_REGISTRY).flatMap((theme) => [...theme.ownedClasses, theme.colorScheme])
);

const THEME_STYLE_PROPERTIES = new Set(
	Object.values(THEME_REGISTRY).flatMap((theme) => [...theme.ownedStyleProperties])
);

export function applyTheme(
	root: HTMLElement,
	config: SettingsConfigType,
	revision = 0
): () => void {
	const theme = getThemeDefinition(config.theme);
	const runtime: WallpaperRuntimeState = theme.resolveRuntime(config, revision);
	let application = applications.get(root);
	if (application && application.theme !== theme.id) {
		application.clear();
		application = undefined;
	}
	if (!application) {
		const entry = {
			theme: theme.id,
			version: 0,
			wallpaper: undefined as WallpaperTransition | undefined,
			clear: () => {
				entry.wallpaper?.destroy();
				setStartupWallpaper(root, Promise.resolve());
				for (const className of theme.ownedClasses) root.classList.remove(className);
				root.classList.remove(theme.colorScheme);
				for (const property of theme.ownedStyleProperties) root.style.removeProperty(property);
				delete root.dataset.theme;
			}
		};
		application = entry;
		applications.set(root, entry);
	}
	const version = ++application.version;
	const wallpaper = runtime.wallpaper;
	const preserved = wallpaper
		? new Set(['--llampart-theme-wallpaper', wallpaper.colorProperty, ...WALLPAPER_PROPERTIES])
		: new Set<string>();

	for (const className of THEME_CLASSES) {
		root.classList.remove(className);
	}

	for (const property of THEME_STYLE_PROPERTIES) {
		if (!preserved.has(property)) root.style.removeProperty(property);
	}

	root.dataset.theme = theme.id;
	root.classList.add(theme.colorScheme, theme.rootClass, ...runtime.classes);

	for (const [property, value] of Object.entries(runtime.styles)) {
		if (!preserved.has(property) || !root.style.getPropertyValue(property))
			root.style.setProperty(property, value);
	}
	if (wallpaper) {
		application.wallpaper ??= new WallpaperTransition(root);
		application.wallpaper.update(wallpaper);
		setStartupWallpaper(root, application.wallpaper.ready);
	} else {
		setStartupWallpaper(root, Promise.resolve());
	}

	return () => {
		// Svelte cleans up before reapplying the same theme in the same turn.
		// Do not erase a ready wallpaper between those two synchronous calls.
		queueMicrotask(() => {
			if (applications.get(root) !== application || application.version !== version) return;
			application.clear();
			applications.delete(root);
		});
	};
}

export function getThemeRuntimeEvents(themeId: unknown): readonly string[] {
	return getThemeDefinition(themeId).runtimeRefreshEvents ?? [];
}
