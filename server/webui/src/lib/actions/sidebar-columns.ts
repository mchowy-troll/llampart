import { tick } from 'svelte';
import { parseCssDuration } from '$lib/motion/timing';
import type { MotionPolicy } from '$lib/motion/types';

interface SidebarColumnsOptions {
	compact: boolean;
	open: boolean;
	policy?: MotionPolicy;
}

/** Column-only geometry animation. The contents use their final tokenized width
 * immediately; only the frame width and relative card positions interpolate.
 * No transforms, scaling, opacity or compositing hints on the blur path. */
export function sidebarColumns(node: HTMLElement, initialOptions: SidebarColumnsOptions) {
	let options = initialOptions;
	const frame = node.querySelector<HTMLElement>('.llampart-sidebar-conversations-frame')!;
	const view = node.ownerDocument.defaultView!;
	const reducedMotion = options.policy
		? undefined
		: view.matchMedia('(prefers-reduced-motion: reduce)');
	let previous = new Map<string, DOMRect>();
	let previousFrameWidth = frame.getBoundingClientRect().width;
	let animations: Animation[] = [];
	let revision = 0;
	let pending = false;
	let captureRequest = 0;

	function items() {
		return [...node.querySelectorAll<HTMLElement>('[data-conversation-selection-id]')];
	}

	function capture() {
		if (pending || !options.open) return;
		previous = new Map(
			items().map((item) => [item.dataset.conversationSelectionId!, item.getBoundingClientRect()])
		);
		previousFrameWidth = frame.getBoundingClientRect().width;
	}

	function scheduleCapture() {
		view.cancelAnimationFrame(captureRequest);
		captureRequest = view.requestAnimationFrame(capture);
	}

	function cancel() {
		revision++;
		for (const animation of animations) animation.cancel();
		animations = [];
		pending = false;
		node.removeAttribute('data-sidebar-columns-animating');
	}

	async function animateColumns() {
		// A reversal starts at the currently painted positions, not stale endpoints.
		const before = pending
			? new Map(
					items().map((item) => [
						item.dataset.conversationSelectionId!,
						item.getBoundingClientRect()
					])
				)
			: previous;
		const beforeWidth = pending ? frame.getBoundingClientRect().width : previousFrameWidth;
		cancel();
		const currentRevision = revision;
		pending = true;
		await tick();
		if (currentRevision !== revision) return;
		if (
			!options.open ||
			reducedMotion?.matches ||
			(options.policy && !options.policy.allows('navigation'))
		) {
			pending = false;
			capture();
			return;
		}
		const duration =
			parseCssDuration(
				getComputedStyle(node).getPropertyValue('--llampart-sidebar-columns-duration')
			) ?? 0;
		if (!duration) {
			pending = false;
			capture();
			return;
		}
		const timing = { duration, easing: 'ease-out' };
		const afterWidth = frame.getBoundingClientRect().width;
		const positions = items().map((item) => ({
			item: item.closest<HTMLElement>('.llampart-conversation-grid-item')!,
			before: before.get(item.dataset.conversationSelectionId!),
			after: item.getBoundingClientRect()
		}));
		node.setAttribute('data-sidebar-columns-animating', '');
		animations = [
			frame.animate([{ width: `${beforeWidth}px` }, { width: `${afterWidth}px` }], timing)
		];
		for (const { item, before, after } of positions) {
			if (!before) continue;
			animations.push(
				item.animate(
					[
						{ left: `${before.left - after.left}px`, top: `${before.top - after.top}px` },
						{ left: '0px', top: '0px' }
					],
					timing
				)
			);
		}
		await Promise.all(animations.map((animation) => animation.finished.catch(() => undefined)));
		if (currentRevision !== revision) return;
		animations = [];
		pending = false;
		node.removeAttribute('data-sidebar-columns-animating');
		capture();
	}

	const resize = new ResizeObserver(scheduleCapture);
	resize.observe(frame);
	const mutation = new MutationObserver(scheduleCapture);
	mutation.observe(node, { childList: true, subtree: true });
	node.addEventListener('scroll', scheduleCapture, true);
	function motionChanged() {
		if (reducedMotion?.matches) {
			cancel();
			scheduleCapture();
		}
	}
	reducedMotion?.addEventListener('change', motionChanged);
	const unsubscribe = options.policy?.subscribe(() => {
		if (!options.policy?.allows('navigation')) {
			cancel();
			scheduleCapture();
		}
	});
	scheduleCapture();

	return {
		update(nextOptions: SidebarColumnsOptions) {
			const changed = options.compact !== nextOptions.compact;
			const wasOpen = options.open;
			options = nextOptions;
			if (!options.open || !wasOpen) {
				cancel();
				scheduleCapture();
			} else if (changed) {
				void animateColumns();
			}
		},
		destroy() {
			cancel();
			view.cancelAnimationFrame(captureRequest);
			resize.disconnect();
			mutation.disconnect();
			node.removeEventListener('scroll', scheduleCapture, true);
			reducedMotion?.removeEventListener('change', motionChanged);
			unsubscribe?.();
		}
	};
}
