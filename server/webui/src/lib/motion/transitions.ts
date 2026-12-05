import type { TransitionConfig } from 'svelte/transition';
import type { MotionPolicy } from './types';
import { onDestroy } from 'svelte';
import { safeMotionSurfaces } from './safe-surfaces';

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
		params: { duration?: number; delay?: number; [key: string]: unknown } = {},
		options: { direction: 'in' | 'out' | 'both' }
	): TransitionConfig {
		const element = node as HTMLElement;
		const enabled = policy.allows('navigation');
		if (!enabled || params.duration === 0) return { duration: 0 };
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
			if (!policy.allows('screenTransitions') && !policy.allows('navigation')) finish();
		});
		subscriptions.add(unsub);
		if (!enabled) {
			unsub();
			subscriptions.delete(unsub);
		}
		return {
			duration: enabled ? (params.duration ?? 180) : 0,
			delay: enabled ? (params.delay ?? 0) : 0,
			tick(t) {
				if (!policy.allows('navigation')) {
					finish();
					return;
				}
				for (const surface of surfaces) surface.element.style.opacity = String(t * surface.opacity);
				if (options.direction === 'out' ? t === 0 : t === 1) finish();
			}
		};
	}
	// Deliberately fade-only: suggestion/status surfaces don't reserve translation
	// space. Layout and blur ancestors must remain at their natural geometry.
	return { fade, fly: fade, slide: fade, scale: fade };
}
