import type { TransitionConfig } from 'svelte/transition';
import type { MotionKind, MotionPolicy } from './types';
import { onDestroy } from 'svelte';
import { safeMotionSurfaces } from './safe-surfaces';
import {
	readMotionDuration,
	readMotionEasing,
	revealOpacity,
	type MotionDurationToken
} from './timing';

/** Svelte retains lifecycle ownership. These finite effects own only opacity on
 * their explicit non-glass caller, never query/cancel somebody else's animations.
 * The live policy can finish them before the next tick without hiding open UI. */
export function policyTransitions(policy: MotionPolicy) {
	const subscriptions = new Set<() => void>();
	onDestroy(() => {
		for (const unsubscribe of subscriptions) unsubscribe();
		subscriptions.clear();
	});
	function fade(
		node: Element,
		params: {
			durationToken?: MotionDurationToken;
			delayToken?: MotionDurationToken;
			profile?: MotionKind;
			duration?: number;
			delay?: number;
			[key: string]: unknown;
		} = {},
		options: { direction: 'in' | 'out' | 'both' }
	): TransitionConfig {
		const element = node as HTMLElement;
		const profile = params.profile ?? 'navigation';
		const duration = params.duration ?? readMotionDuration(node, params.durationToken ?? 'content');
		if (!policy.allows(profile) || duration === 0) return { duration: 0 };
		const easing = readMotionEasing(node, 'transition-easing');
		const surfaces = safeMotionSurfaces(element).map((surface) => ({
			element: surface,
			original: surface.style.opacity,
			opacity: Number(surface.ownerDocument.defaultView!.getComputedStyle(surface).opacity)
		}));
		let unsub = () => {};
		const finish = () => {
			for (const surface of surfaces)
				surface.element.style.opacity = options.direction === 'out' ? '0' : surface.original;
			unsub();
			subscriptions.delete(unsub);
		};
		unsub = policy.subscribe(() => {
			if (!policy.allows(profile)) finish();
		});
		subscriptions.add(unsub);
		return {
			duration,
			delay: params.delay ?? (params.delayToken ? readMotionDuration(node, params.delayToken) : 0),
			easing: (progress) => revealOpacity(progress, easing),
			tick(t) {
				if (!policy.allows(profile)) {
					finish();
					return;
				}
				for (const surface of surfaces) surface.element.style.opacity = String(t * surface.opacity);
				if (options.direction === 'out' ? t === 0 : t === 1) finish();
			}
		};
	}
	return { fade };
}
