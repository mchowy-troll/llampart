import { contentEntrance } from './content-entrance';
import { getMotionPolicy } from './policy.svelte';
import { readMotionDuration } from './timing';
import { untrack } from 'svelte';

/** Call once during a shared primitive's initialization. Bits owns the root
 * lifecycle/positioning; this consumes only its explicit data-state. */
export function bindPortalMotion(
	ref: () => HTMLElement | null,
	kind: 'dialog' | 'navigation' = 'navigation'
) {
	const policy = getMotionPolicy();
	$effect(() => {
		const node = ref();
		if (!node) return;
		const readState = () => (node.dataset.state === 'closed' ? 'closed' : 'open');
		let state = readState();
		let revision = 0;
		const duration = readMotionDuration(
			node,
			kind === 'dialog' ? 'content' : 'menu',
			kind === 'dialog' ? 180 : 100
		);
		const options = (direction: 'in' | 'out') => ({
			policy,
			identity: `portal:${++revision}`,
			ready: true,
			kind,
			profile: kind === 'dialog' ? ('dialogEntry' as const) : ('navigation' as const),
			duration,
			direction
		});
		// The subscription owns policy changes. Do not tear down/recreate the
		// presence-bound action when OFF/reduced changes during an exit.
		const entrance = untrack(() =>
			contentEntrance(node, options(state === 'closed' ? 'out' : 'in'))
		);
		const observer = new MutationObserver(() => {
			if (state === readState()) return;
			state = readState();
			entrance.update(options(state === 'closed' ? 'out' : 'in'));
		});
		observer.observe(node, { attributes: true, attributeFilter: ['data-state'] });
		return () => {
			observer.disconnect();
			entrance.destroy();
		};
	});
}
