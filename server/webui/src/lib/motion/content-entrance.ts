import type { MotionKind, MotionPolicy } from './types';
import { safeMotionSurfaces } from './safe-surfaces';
import { readMotionDuration, readMotionEasing } from './timing';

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
		if (!options.ready || options.visible === false) {
			finish();
			return;
		}
		if (seen.has(options.identity)) {
			if (!options.policy.allows(options.profile ?? 'contentEntrance')) finish();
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
