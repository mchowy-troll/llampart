import { readMotionDuration, readMotionEasing } from './timing';

export const WALLPAPER_PROPERTIES = [
	'--llampart-theme-wallpaper-previous',
	'--llampart-theme-wallpaper-progress'
] as const;
const [PREVIOUS, PROGRESS] = WALLPAPER_PROPERTIES;
const WALLPAPER = '--llampart-theme-wallpaper';
const ACTIVE = 'data-llampart-wallpaper-transition';

export interface WallpaperFrame {
	src: string;
	image: HTMLImageElement;
	color: string;
	release: () => void;
}

export interface WallpaperRequest {
	/** Content identity, independent of the cache's temporary URL. */
	key: string;
	source: string;
	colorProperty: string;
	/** Optional immediate first frame; preparation still owns later selections. */
	initial?: () => WallpaperFrame;
	prepare: () => Promise<WallpaperFrame>;
}

function cover(
	context: CanvasRenderingContext2D,
	image: HTMLImageElement,
	width: number,
	height: number
) {
	const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
	const w = image.naturalWidth * scale;
	const h = image.naturalHeight * scale;
	context.drawImage(image, (width - w) / 2, (height - h) / 2, w, h);
}

/** Snapshot only the decorative wallpaper, never the UI or its glass ancestors.
 * Used once on interruption, not as a JavaScript animation loop. */
async function snapshotWallpaper(
	root: HTMLElement,
	current: WallpaperFrame,
	previous: WallpaperFrame,
	opacity: number,
	color: string
): Promise<WallpaperFrame> {
	const view = root.ownerDocument.defaultView!;
	const canvas = root.ownerDocument.createElement('canvas');
	const ratio = view.devicePixelRatio || 1;
	canvas.width = Math.max(1, Math.round(view.innerWidth * ratio));
	canvas.height = Math.max(1, Math.round(view.innerHeight * ratio));
	const context = canvas.getContext('2d');
	if (!context) throw new Error('Wallpaper snapshot unavailable');
	context.fillStyle = view.getComputedStyle(root).getPropertyValue('--background');
	context.fillRect(0, 0, canvas.width, canvas.height);
	cover(context, current.image, canvas.width, canvas.height);
	context.globalAlpha = opacity;
	cover(context, previous.image, canvas.width, canvas.height);
	const blob = await new Promise<Blob>((resolve, reject) =>
		canvas.toBlob((value) =>
			value ? resolve(value) : reject(new Error('Wallpaper snapshot failed'))
		)
	);
	canvas.width = canvas.height = 0;
	const src = URL.createObjectURL(blob);
	try {
		const image = new Image();
		image.src = src;
		await image.decode();
		return { src, image, color, release: () => URL.revokeObjectURL(src) };
	} catch (error) {
		URL.revokeObjectURL(src);
		throw error;
	}
}

/** One inherited clock on the root synchronizes every existing and future replica.
 * Only custom properties animate on the root, never root opacity/transform. */
export class WallpaperTransition {
	ready: Promise<void> = Promise.resolve();
	private resolveReady: (() => void) | undefined;
	private current: WallpaperFrame | undefined;
	private previous: WallpaperFrame | undefined;
	private key: string | undefined;
	private initialKey: string | undefined;
	private pending: { key: string; source: string } | undefined;
	private generation = 0;
	private animation: Animation | undefined;
	private commits = Promise.resolve();
	private colorProperty = '';
	private destroyed = false;
	private reduced: MediaQueryList | undefined;
	private observer: MutationObserver | undefined;

	constructor(
		private root: HTMLElement,
		private snapshot = snapshotWallpaper
	) {
		const view = root.ownerDocument.defaultView;
		this.reduced = view?.matchMedia?.('(prefers-reduced-motion: reduce)');
		this.reduced?.addEventListener('change', this.policyChanged);
		if (typeof MutationObserver !== 'undefined') {
			this.observer = new MutationObserver(this.policyChanged);
			this.observer.observe(root, { attributes: true, attributeFilter: ['data-llampart-motion'] });
		}
	}

	private enabled() {
		return this.root.dataset.llampartMotion !== 'off' && !this.reduced?.matches;
	}

	private policyChanged = () => {
		if (!this.enabled()) this.settle();
	};

	update(request: WallpaperRequest) {
		this.colorProperty = request.colorProperty;
		if (request.key === this.key) {
			this.generation++;
			this.pending = undefined;
			this.resolveReady?.();
			return;
		}
		if (this.pending?.key === request.key && this.pending.source === request.source) return;
		this.resolveReady?.();
		this.ready = new Promise((resolve) => {
			this.resolveReady = resolve;
		});
		const resolveReady = this.resolveReady;
		const generation = ++this.generation;
		this.pending = { key: request.key, source: request.source };
		if (!this.current && request.initial) {
			this.current = request.initial();
			this.initialKey = request.key;
			this.root.style.setProperty(WALLPAPER, `url("${this.current.src}")`);
			this.root.style.setProperty(request.colorProperty, this.current.color);
		}
		// Cache lookup may still be pending. Keep the last ready frame untouched.
		if (!request.source) return;
		void request.prepare().then(
			(frame) => {
				this.commits = this.commits.then(async () => {
					if (this.destroyed || generation !== this.generation) {
						frame.release();
						return;
					}
					try {
						await this.commit(frame, request, generation);
					} catch {
						frame.release();
						this.animation?.play();
					} finally {
						resolveReady?.();
					}
				});
			},
			() => {
				// A broken selection never fades to an empty background.
				if (generation === this.generation) this.pending = undefined;
				resolveReady?.();
			}
		);
	}

	private async commit(frame: WallpaperFrame, request: WallpaperRequest, generation: number) {
		const duration = readMotionDuration(this.root, 'wallpaper');
		const initial = this.initialKey === request.key;
		const animate =
			this.current && !initial && this.enabled() && duration > 0 && !!this.root.animate;
		// Decoding the initial image must not replace its already-visible URL.
		if (initial && this.current) frame = { ...frame, src: this.current.src };
		let old = this.current;
		let color = old?.color;
		if (animate && this.animation && this.previous && old) {
			this.animation.pause();
			const css = this.root.ownerDocument.defaultView!.getComputedStyle(this.root);
			const opacity = Number(css.getPropertyValue(PROGRESS));
			color = css.getPropertyValue(request.colorProperty).trim();
			try {
				old = await this.snapshot(this.root, old, this.previous, opacity, color);
			} catch {
				// Canvas is optional: finish the old fade naturally before retargeting.
				this.animation?.play();
				await this.animation?.finished.catch(() => {});
				old = this.current;
				color = old?.color;
			}
			if (this.destroyed || generation !== this.generation) {
				if (old !== this.current) old?.release();
				frame.release();
				this.animation?.play();
				return;
			}
		}
		const current = this.current;
		this.settle();
		this.current = frame;
		this.key = request.key;
		this.initialKey = undefined;
		this.pending = undefined;
		this.root.style.setProperty(WALLPAPER, `url("${frame.src}")`);
		this.root.style.setProperty(request.colorProperty, frame.color);
		if (animate && old && this.enabled()) {
			this.previous = old;
			if (current !== old) current?.release();
			this.root.style.setProperty(PREVIOUS, `url("${old.src}")`);
			this.root.setAttribute(ACTIVE, '');
			const animation = this.root.animate(
				[
					{ [PROGRESS]: '1', [request.colorProperty]: color! },
					{ [PROGRESS]: '0', [request.colorProperty]: frame.color }
				],
				{ duration, easing: readMotionEasing(this.root, 'wallpaper-easing'), fill: 'forwards' }
			);
			this.animation = animation;
			void animation.finished.then(
				() => {
					if (this.animation === animation) this.settle();
				},
				() => {}
			);
		} else {
			if (old !== current) old?.release();
			current?.release();
		}
	}

	private settle() {
		this.animation?.cancel();
		this.animation = undefined;
		this.root.style.setProperty(PROGRESS, '0');
		this.root.style.removeProperty(PREVIOUS);
		this.root.removeAttribute(ACTIVE);
		this.previous?.release();
		this.previous = undefined;
	}

	destroy() {
		this.destroyed = true;
		this.resolveReady?.();
		this.generation++;
		this.settle();
		this.current?.release();
		this.current = undefined;
		this.reduced?.removeEventListener('change', this.policyChanged);
		this.observer?.disconnect();
		this.root.style.removeProperty(WALLPAPER);
		if (this.colorProperty) this.root.style.removeProperty(this.colorProperty);
		for (const property of WALLPAPER_PROPERTIES) this.root.style.removeProperty(property);
	}
}
