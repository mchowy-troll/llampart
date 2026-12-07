import type { MotionKind, MotionPolicy } from './types';
import { safeMotionSurfaces } from './safe-surfaces';
import { readMotionDuration, readMotionEasing, revealOpacity, VISUALIZATION_ENTRY } from './timing';

interface ChartEntrance {
	type: 'line' | 'area' | 'bar' | 'donut';
	horizontal: boolean;
	series: string[];
	values: Record<string, number[]>;
}

export interface ContentEntranceOptions {
	policy: MotionPolicy;
	identity: string;
	ready: boolean;
	visible?: boolean;
	kind: string;
	/** Receipt ledger belongs to a message/component, not a global singleton. */
	seen?: Set<string>;
	historical?: boolean;
	profile?: MotionKind;
	/** Opt in only when the owner reserves at least 4px inside every edge. */
	insetSafe?: boolean;
	duration?: number;
	direction?: 'in' | 'out';
	chart?: ChartEntrance;
	disabled?: boolean;
}

let clipSerial = 0;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Invert the shared CSS curve once per point, not in an animation-frame loop. */
function pointArrival(position: number) {
	let low = 0,
		high = 1;
	for (let i = 0; i < 16; i++) {
		const middle = (low + high) / 2;
		if (revealOpacity(middle, VISUALIZATION_ENTRY.lineEasing) < position) low = middle;
		else high = middle;
	}
	return (low + high) / 2;
}

/** Plan every geometry read first. Only the subsequent pass mutates the live SVG.
 * The owner receives one cleanup for completion, cancellation and export. */
function chartEntrance(node: HTMLElement, chart: ChartEntrance) {
	const timing = VISUALIZATION_ENTRY;
	const svg = node.querySelector<SVGSVGElement>('svg.lc-layout-svg');
	const animations: Animation[] = [];
	const restore: (() => void)[] = [];
	if (!svg) return { animations, cleanup() {} };
	const marks = [
		...svg.querySelectorAll<SVGGraphicsElement>(
			'.lc-bars-bar,.chart-series-line,.lc-area-path,.lc-point,.chart-slice'
		)
	].filter((element) => !element.closest('[class*="lc-highlight-"]'));
	const plans: (() => void)[] = [];
	function style(element: SVGElement, property: string, value: string) {
		const old = element.style.getPropertyValue(property);
		const priority = element.style.getPropertyPriority(property);
		restore.push(() => {
			if (old) element.style.setProperty(property, old, priority);
			else element.style.removeProperty(property);
		});
		element.style.setProperty(property, value);
	}
	function animate(
		element: SVGElement,
		frames: Keyframe[],
		duration: number,
		delay = 0,
		easing: string = timing.easing
	) {
		const animation = element.animate(frames, { duration, delay, easing, fill: 'backwards' });
		animations.push(animation);
		return animation;
	}
	if (marks.length > timing.markLimit) {
		plans.push(() => animate(svg, [{ opacity: 0 }, { opacity: 1 }], timing.fade));
	} else if (chart.type === 'bar') {
		const counts = new Map<string, number>();
		const bars = marks
			.filter((mark) => mark.classList.contains('lc-bars-bar'))
			.map((element) => {
				const key = element.dataset.visualSeries ?? '';
				const category = counts.get(key) ?? 0;
				counts.set(key, category + 1);
				const series = Math.max(0, chart.series.indexOf(key));
				const negative = (chart.values[key]?.[category] ?? 0) < 0;
				const origin = chart.horizontal
					? negative
						? 'right center'
						: 'left center'
					: negative
						? 'center top'
						: 'center bottom';
				return {
					element,
					origin,
					delay: category * timing.categoryGap + series * timing.seriesGap
				};
			});
		const last = Math.max(0, ...bars.map((bar) => bar.delay));
		const factor = last ? Math.min(1, (timing.maximum - timing.bar) / last) : 1;
		const start = node.ownerDocument.timeline.currentTime;
		for (const { element, origin, delay } of bars)
			plans.push(() => {
				// The mask may be built after entrance starts. Publish on the source
				// and resolve its current mirror again on finish/cancellation.
				let entering = true;
				const settle = () => {
					if (!entering) return;
					entering = false;
					delete element.dataset.motionBarEntering;
					svg.getElementById(element.dataset.motionMirror ?? '')?.removeAttribute('visibility');
				};
				element.dataset.motionBarEntering = '';
				svg
					.getElementById(element.dataset.motionMirror ?? '')
					?.setAttribute('visibility', 'hidden');
				restore.push(settle);
				style(element, 'transform-box', 'fill-box');
				style(element, 'transform-origin', origin);
				const animation = animate(
					element,
					[{ transform: chart.horizontal ? 'scaleX(0)' : 'scaleY(0)' }, { transform: 'scale(1)' }],
					timing.bar,
					delay * factor
				);
				if (typeof start === 'number') animation.startTime = start;
				void animation.finished.then(settle, () => {});
			});
	} else if (chart.type === 'donut') {
		const slices = marks.filter((mark) => mark.classList.contains('chart-slice'));
		const gap =
			slices.length > 1
				? Math.min(timing.sliceGap, (timing.maximum - timing.slice) / (slices.length - 1))
				: 0;
		const targets = slices.map(
			(element) => element.closest<SVGElement>('[data-visual-entry]') ?? element
		);
		targets.forEach((element, index) =>
			plans.push(() => {
				style(element, 'transform-box', 'fill-box');
				style(element, 'transform-origin', 'center');
				animate(
					element,
					[
						{ opacity: 0, transform: 'scale(.92)' },
						{ opacity: 1, transform: 'scale(1)' }
					],
					timing.slice,
					index * gap
				);
			})
		);
	} else {
		for (const group of svg.querySelectorAll<SVGGElement>('g[data-visual-series]')) {
			const line = group.querySelector<SVGPathElement>('.chart-series-line');
			if (!line) continue;
			const box = group.getBBox();
			const lineBox = line.getBBox();
			const points = [...group.querySelectorAll<SVGCircleElement>('.lc-point')].map((element) => ({
				element,
				x: element.cx.baseVal.value
			}));
			// A shared horizontal clip reveals both field and curve, including steep
			// segments; padding preserves the existing stroke and point extents.
			const padding = 8;
			const x = box.x - padding,
				width = box.width + padding * 2;
			if (chart.type === 'area') {
				const id = `llampart-chart-entry-${++clipSerial}`;
				const defs = document.createElementNS(SVG_NS, 'defs');
				const clip = document.createElementNS(SVG_NS, 'clipPath');
				const rect = document.createElementNS(SVG_NS, 'rect');
				clip.setAttribute('id', id);
				clip.setAttribute('clipPathUnits', 'userSpaceOnUse');
				rect.setAttribute('x', String(x));
				rect.setAttribute('y', String(box.y - padding));
				rect.setAttribute('width', String(width));
				rect.setAttribute('height', String(box.height + padding * 2));
				clip.append(rect);
				defs.append(clip);
				plans.push(() => {
					svg.prepend(defs);
					restore.push(() => defs.remove());
					style(group, 'clip-path', `url(#${id})`);
					style(rect, 'transform-box', 'fill-box');
					style(rect, 'transform-origin', 'left center');
					animate(
						rect,
						[{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }],
						timing.line,
						0,
						timing.lineEasing
					);
				});
			} else {
				const length = line.getTotalLength();
				plans.push(() => {
					style(line, 'stroke-dasharray', `${length} ${length}`);
					animate(
						line,
						[{ strokeDashoffset: length }, { strokeDashoffset: 0 }],
						timing.line,
						0,
						timing.lineEasing
					);
				});
			}
			for (const point of points) {
				const ratio =
					chart.type === 'area'
						? (point.x - x) / width
						: lineBox.width
							? (point.x - lineBox.x) / lineBox.width
							: 0;
				const delay = pointArrival(Math.max(0, Math.min(1, ratio))) * timing.line;
				plans.push(() =>
					animate(point.element, [{ opacity: 0 }, { opacity: 1 }], timing.point, delay)
				);
			}
		}
	}
	for (const plan of plans) plan();
	return {
		animations,
		cleanup() {
			for (const reset of restore.reverse()) reset();
		}
	};
}

function restingOpacity(surface: HTMLElement) {
	const value = Number.parseFloat(
		surface.ownerDocument?.defaultView?.getComputedStyle(surface).opacity ?? ''
	);
	return Number.isFinite(value) ? value : 1;
}

/** Decoration consumes readiness, never controls it or the owner's DOM lifecycle.
 * Fade-only is the safe default for tight plots, tables, code, math and forms:
 * translating their last line would cross the scrollport/frame in mid-animation. */
export function contentEntrance(node: HTMLElement, initial: ContentEntranceOptions) {
	let options = initial;
	let animations: Animation[] = [];
	let generation = 0;
	let unsubscribe: (() => void) | undefined;
	let cleanupChart: (() => void) | undefined;
	const localSeen = new Set<string>();
	const held = new Map<HTMLElement, { value: string; priority: string }>();
	let surfaces: HTMLElement[] = [];
	function holdExit() {
		for (const surface of surfaces) {
			if (!surface.style) continue;
			if (!held.has(surface))
				held.set(surface, {
					value: surface.style.getPropertyValue('opacity'),
					priority: surface.style.getPropertyPriority('opacity')
				});
			// Establish the endpoint BEFORE releasing WAAPI's fill. Presence belongs
			// to Bits; destroy can run while the element is still connected.
			surface.style.setProperty('opacity', '0', 'important');
		}
	}
	function releaseExit() {
		for (const [surface, original] of held) {
			if (surface.style.getPropertyValue('opacity') !== '0') continue;
			if (original.value) surface.style.setProperty('opacity', original.value, original.priority);
			else surface.style.removeProperty('opacity');
		}
		held.clear();
	}
	function finish(preserveExit = options.direction === 'out') {
		generation++;
		if (preserveExit) holdExit();
		for (const animation of animations) animation.cancel();
		animations = [];
		cleanupChart?.();
		cleanupChart = undefined;
		unsubscribe?.();
		unsubscribe = undefined;
	}
	function update(next: ContentEntranceOptions) {
		const changed = next.identity !== options.identity;
		// Read before cancelling/releasing the preceding presentation. Interrupted
		// in/out starts from what was actually visible, not from an imposed 1.
		const continuity = new Map(
			surfaces.map((surface) => [
				surface,
				surface.ownerDocument?.defaultView?.getComputedStyle(surface).opacity ?? '1'
			])
		);
		if (changed) {
			finish(false);
			releaseExit();
		}
		options = next;
		node.dataset.motionKind = options.kind;
		node.dataset.motionIdentity = options.identity;
		const seen = options.seen ?? localSeen;
		if (!options.ready || options.visible === false || options.disabled) {
			finish();
			return;
		}
		if (seen.has(options.identity)) {
			if (options.historical || !options.policy.allows(options.profile ?? 'contentEntrance'))
				finish();
			return;
		}
		seen.add(options.identity);
		// Dialogs deliberately fade as a whole, including their glass descendants.
		// Bits observes animations on this root, never on projected safe leaves.
		surfaces = options.kind === 'dialog' ? [node] : safeMotionSurfaces(node);
		if (
			options.historical ||
			node.closest?.('[data-entry-phase="preparing"]') ||
			!options.policy.allows(options.profile ?? 'contentEntrance') ||
			!node.animate
		) {
			finish();
			return;
		}
		const revision = ++generation;
		node.dataset.motionProjection =
			surfaces.length === 1 && surfaces[0] === node ? 'surface' : 'safe-leaves';
		if (options.chart) {
			const entrance = chartEntrance(node, options.chart);
			animations = entrance.animations;
			cleanupChart = entrance.cleanup;
		} else
			animations = surfaces
				.filter((surface) => !!surface.animate)
				.map((surface) => {
					const frames: Keyframe[] =
						options.insetSafe && surface === node
							? [
									{ opacity: 0, transform: 'translateY(4px)' },
									{ opacity: 1, transform: 'translateY(0)' }
								]
							: [{ opacity: 0 }, { opacity: 1 }];
					if (options.direction === 'out') {
						frames.reverse();
						frames[0].opacity = restingOpacity(surface);
					}
					// Entrance settles on the element's own resting opacity (e.g. a dimmed
					// close button or disabled item), read after the prior run was cancelled.
					else frames[1].opacity = restingOpacity(surface);
					if (continuity.has(surface)) frames[0].opacity = continuity.get(surface);
					// Publish before animate() so screenshots/tests can identify the exact
					// safe surfaces rather than mistakenly sample a static glass ancestor.
					surface.dataset.motionSurface = options.kind;
					return surface.animate(frames, {
						duration:
							options.duration ??
							readMotionDuration(node, options.kind === 'dialog' ? 'dialog' : 'content'),
						easing: readMotionEasing(node),
						...(options.direction === 'out' ? { fill: 'forwards' as const } : {})
					});
				});
		unsubscribe = options.policy.subscribe(() => {
			if (!options.policy.allows(options.profile ?? 'contentEntrance')) finish();
		});
		void Promise.all(animations.map((animation) => animation.finished)).then(
			() => {
				if (generation === revision) {
					finish();
				}
			},
			() => {}
		);
	}
	update(initial);
	return {
		update,
		destroy() {
			finish();
		}
	};
}

export function imageEntrance(node: HTMLImageElement, initial: ContentEntranceOptions) {
	let options = initial;
	const entrance = contentEntrance(node, { ...options, ready: false });
	let revision = 0;
	let ready = false;
	let source = node.getAttribute('src');
	async function loaded() {
		const current = ++revision;
		try {
			await node.decode();
		} catch {
			return;
		}
		if (current === revision && node.isConnected && node.naturalWidth > 0) {
			ready = true;
			entrance.update({ ...options, ready });
		}
	}
	node.addEventListener('load', loaded);
	if (node.complete && node.naturalWidth) void loaded();
	return {
		update(next: ContentEntranceOptions) {
			const changed = options.identity !== next.identity || source !== node.getAttribute('src');
			options = next;
			if (changed) {
				revision++;
				ready = false;
				source = node.getAttribute('src');
			}
			entrance.update({ ...options, ready });
			if (changed && node.complete && node.naturalWidth) void loaded();
		},
		destroy() {
			revision++;
			node.removeEventListener('load', loaded);
			entrance.destroy();
		}
	};
}
