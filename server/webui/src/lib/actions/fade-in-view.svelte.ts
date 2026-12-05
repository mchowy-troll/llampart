/**
 * Svelte action that fades in an element when it enters the viewport.
 * Uses IntersectionObserver for efficient viewport detection.
 *
 * If skipIfVisible is set and the element is already visible in the viewport
 * when the action attaches (e.g. a markdown block promoted from unstable
 * during streaming), the fade is skipped entirely to avoid a flash.
 */
import { contentEntrance } from '$lib/motion/content-entrance';
import type { MotionPolicy } from '$lib/motion/types';

export function fadeInView(
	node: HTMLElement,
	options: {
		duration?: number;
		y?: number;
		skipIfVisible?: boolean;
		disabled?: boolean;
		policy?: MotionPolicy;
	} = {}
) {
	const { skipIfVisible = false, disabled = false } = options;

	if (disabled || !options.policy?.allows('messageEntry')) {
		return;
	}

	if (skipIfVisible) {
		const rect = node.getBoundingClientRect();
		const isAlreadyVisible =
			rect.top < window.innerHeight &&
			rect.bottom > 0 &&
			rect.left < window.innerWidth &&
			rect.right > 0;

		if (isAlreadyVisible) {
			return;
		}
	}

	const entrance = contentEntrance(node, {
		policy: options.policy,
		identity: 'message',
		ready: false,
		kind: 'message',
		profile: 'messageEntry'
	});
	const observer = new IntersectionObserver(
		(entries) => {
			for (const entry of entries) {
				if (entry.isIntersecting) {
					entrance.update({
						policy: options.policy!,
						identity: 'message',
						ready: true,
						kind: 'message',
						profile: 'messageEntry'
					});
					observer.disconnect();
				}
			}
		},
		{ threshold: 0.05 }
	);

	observer.observe(node);

	return {
		destroy() {
			observer.disconnect();
			entrance.destroy();
		}
	};
}
