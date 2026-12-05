import { getContext, setContext, untrack } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import type { ThemeMotionProfile } from '$lib/themes/types';
import type { MotionKind, MotionPolicy } from './types';

const MOTION = Symbol('llampart-motion');
const STATIC_POLICY: MotionPolicy = {
	enabled: false,
	allows: () => false,
	subscribe: () => () => {}
};

/** One policy per mounted application, never a module-global mutable UI store. */
export function createMotionPolicy(preference: () => boolean, profile: () => ThemeMotionProfile) {
	let reduced = $state(false);
	const listeners = new SvelteSet<() => void>();
	const policy: MotionPolicy & { attach(view: Window): () => void } = {
		get enabled() {
			return preference() && !reduced;
		},
		allows: (kind: MotionKind) => policy.enabled && profile()[kind],
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		attach(view) {
			const media = view.matchMedia('(prefers-reduced-motion: reduce)');
			const changed = () => {
				reduced = media.matches;
			};
			changed();
			media.addEventListener('change', changed);
			return () => media.removeEventListener('change', changed);
		}
	};
	$effect(() => {
		void policy.enabled;
		void profile();
		// Subscriptions do not drive policy changes; listener reads still track normally.
		for (const listener of untrack(() => listeners.values())) listener();
	});
	return policy;
}

export function setMotionPolicy(policy: MotionPolicy) {
	setContext(MOTION, policy);
}
export function getMotionPolicy(): MotionPolicy {
	return getContext<MotionPolicy | undefined>(MOTION) ?? STATIC_POLICY;
}
