const STARTUP_SAFETY_MS = 1500;
/** Startup windows begin to fade in this long after navigation start (decision 6 Dec). */
export const STARTUP_WINDOW_DELAY_MS = 1500;
const wallpapers = new WeakMap<HTMLElement, Promise<void>>();

/** Reuse the theme's existing preparation; never load another image for startup. */
export function setStartupWallpaper(root: HTMLElement, ready: Promise<void>) {
	wallpapers.set(root, ready);
}

/** Fonts, the current decoded wallpaper and two paints, bounded even in hidden tabs. */
export function whenStartupSettled(root: HTMLElement): Promise<void> {
	const view = root.ownerDocument.defaultView;
	return new Promise((resolve) => {
		let finished = false;
		let frame: number | undefined;
		const finish = () => {
			if (finished) return;
			finished = true;
			clearTimeout(safety);
			if (frame !== undefined) view?.cancelAnimationFrame(frame);
			resolve();
		};
		const safety = setTimeout(finish, STARTUP_SAFETY_MS);
		const nextFrame = () =>
			new Promise<void>((done) => {
				if (view) frame = view.requestAnimationFrame(() => done());
				else done();
			});
		void (async () => {
			await root.ownerDocument.fonts?.ready;
			do {
				const wallpaper = wallpapers.get(root);
				await wallpaper;
				if (finished) return;
				await nextFrame();
				if (finished) return;
				await nextFrame();
				if (finished) return;
				if (wallpaper === wallpapers.get(root)) break;
			} while (!finished);
			finish();
		})().catch(finish);
	});
}

/** Not before STARTUP_WINDOW_DELAY_MS from navigation start, nor before the settled signal. */
export function whenStartupWindowMayOpen(root: HTMLElement): Promise<void> {
	const clock = root.ownerDocument.defaultView?.performance ?? performance;
	const delay = Math.max(0, STARTUP_WINDOW_DELAY_MS - clock.now());
	const delayed = new Promise<void>((resolve) => setTimeout(resolve, delay));
	return Promise.all([delayed, whenStartupSettled(root)]).then(() => undefined);
}
