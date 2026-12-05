import type { MotionPolicy } from './types';
import type { RenderedTextLedger } from './rendered-text';
import { MOTION_WORK_BUDGET, revealOpacity } from './timing';
import { restoreSourceSelection, type SourceSelection } from './selection';
import { restoreSourceFocus } from './focus';

export interface TextRevealOptions {
	policy: MotionPolicy;
	ledger: RenderedTextLedger;
	active: boolean;
	revision: number;
	selection?: SourceSelection;
	focus?: string;
}
/** Only generated spans are owned. One RAF per renderer, bounded by active ranges.
 * The compiled HTML already contains the correct initial opacity before paint. */
export function textReveal(node: HTMLElement, initial: TextRevealOptions) {
	let options = initial;
	let raf = 0;
	let spans: HTMLElement[] = [];
	let unsubscribe: (() => void) | undefined;
	let destroyed = false;
	const view = node.ownerDocument.defaultView!;
	function settle() {
		view.cancelAnimationFrame(raf);
		raf = 0;
		for (const span of spans) {
			span.style.opacity = '1';
			delete span.dataset.motionReveal;
		}
		spans = [];
		options.ledger.finish();
	}
	function frame(now: number) {
		raf = 0;
		if (!options.active || !options.policy.allows('textReveal')) {
			settle();
			return;
		}
		spans = spans.filter((span) => {
			if (!span.isConnected) return false;
			const record = options.ledger.records.get(span.dataset.motionReveal!);
			const opacity = record ? revealOpacity((now - record.startedAt) / record.durationMs) : 1;
			span.style.opacity = String(Math.max(Number(span.style.opacity), opacity));
			if (opacity >= 1) delete span.dataset.motionReveal;
			return opacity < 1;
		});
		if (spans.length) raf = view.requestAnimationFrame(frame);
	}
	function update(next: TextRevealOptions) {
		if (next.ledger !== options.ledger) settle();
		options = next;
		restoreSourceSelection(node, options.ledger.leaves, options.selection);
		restoreSourceFocus(node, options.focus);
		// The parent action updates before Svelte's child {@html} replacement.
		// Restore again after that synchronous DOM commit, not only into old nodes.
		// A revision/owner guard prevents stale work after branch changes/unmount.
		if (next.selection || next.focus)
			queueMicrotask(() => {
				if (destroyed || options !== next) return;
				restoreSourceSelection(node, next.ledger.leaves, next.selection);
				restoreSourceFocus(node, next.focus);
			});
		view.cancelAnimationFrame(raf);
		if (options.active || spans.length)
			spans = [...node.querySelectorAll<HTMLElement>('[data-motion-reveal]')];
		if (
			!options.active ||
			!options.policy.allows('textReveal') ||
			spans.length > MOTION_WORK_BUDGET.wrappers
		)
			settle();
		else frame(view.performance.now());
		unsubscribe?.();
		unsubscribe = options.active
			? options.policy.subscribe(() => {
					if (!options.policy.allows('textReveal')) settle();
				})
			: undefined;
	}
	update(initial);
	return {
		update,
		destroy() {
			destroyed = true;
			settle();
			unsubscribe?.();
		}
	};
}
