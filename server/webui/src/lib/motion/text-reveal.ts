import type { MotionPolicy } from './types';
import type { RenderedTextLedger } from './rendered-text';
import { MOTION_WORK_BUDGET } from './timing';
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

/** CSS owns every frame. JS only aligns source clocks after a DOM commit.
 * The compiled HTML includes the same easing/duration and negative delay before
 * first paint. Never unwrap live nodes: selection and {@html} boundaries survive. */
export function textReveal(node: HTMLElement, initial: TextRevealOptions) {
	let options = initial;
	let unsubscribe: (() => void) | undefined;
	let destroyed = false;
	let revision = 0;
	const view = node.ownerDocument.defaultView!;
	const configured = new WeakMap<HTMLElement, string>();
	const spans = () => [...node.querySelectorAll<HTMLElement>('[data-motion-reveal]')];
	function finishSpan(span: HTMLElement) {
		span.style.animation = 'none';
		span.style.opacity = '1';
		span.dataset.motionSettled = '';
		delete span.dataset.motionReveal;
		// Preserve the DOM but remove settled work from subsequent active scans.
		// Serialization recognizes this receipt on detached clones too.
	}
	function settle() {
		for (const span of spans()) finishSpan(span);
		options.ledger.finish();
	}
	function reconcile() {
		const owned = spans();
		if (!options.policy.allows('textReveal')) {
			settle();
			return;
		}
		const now = view.performance.now();
		// Discover only animations on generated leaf spans before changing any.
		const updates = owned.map((span) => {
			const record = options.ledger.records.get(span.dataset.motionReveal!);
			const signature = record
				? `${record.startedAt}:${record.durationMs}:${options.ledger.easing}`
				: '';
			const animation =
				signature !== configured.get(span)
					? span
							.getAnimations?.()
							.find(
								(animation) => (animation as CSSAnimation).animationName === 'llampart-text-reveal'
							)
					: undefined;
			return { span, record, signature, animation };
		});
		if (
			updates.filter(({ record }) => record && now - record.startedAt < record.durationMs).length >
			MOTION_WORK_BUDGET.wrappers
		) {
			settle();
			return;
		}
		for (const { span, record, signature, animation } of updates) {
			if (!record || now - record.startedAt >= record.durationMs) {
				finishSpan(span);
				continue;
			}
			if (signature === configured.get(span)) continue;
			const elapsed = Math.max(0, now - record.startedAt);
			// A reused block may inherit a shorter adaptive clock. Rebase the CSS
			// animation at commit time, never restart at opacity zero. Shrinking a
			// duration only advances progress on the unchanged monotonic curve.
			if (animation?.effect) {
				// CSS puts its timing function on keyframe segments. An effect-level
				// easing here would apply the curve a second time.
				span.style.animationTimingFunction = options.ledger.easing;
				animation.effect.updateTiming({
					duration: record.durationMs,
					delay: -elapsed,
					fill: 'both'
				});
				animation.currentTime = 0;
			} else {
				span.style.animation = `llampart-text-reveal ${record.durationMs}ms ${options.ledger.easing} -${elapsed}ms both`;
			}
			configured.set(span, signature);
		}
	}
	function update(next: TextRevealOptions) {
		if (next.ledger !== options.ledger) settle();
		options = next;
		const current = ++revision;
		restoreSourceSelection(node, options.ledger.leaves, options.selection);
		restoreSourceFocus(node, options.focus);
		// Parent actions update before Svelte replaces child {@html}.
		queueMicrotask(() => {
			if (destroyed || current !== revision) return;
			restoreSourceSelection(node, next.ledger.leaves, next.selection);
			restoreSourceFocus(node, next.focus);
			reconcile();
		});
		unsubscribe?.();
		unsubscribe = next.policy.subscribe(() => {
			if (!options.policy.allows('textReveal')) settle();
		});
		if (!next.policy.allows('textReveal')) settle();
	}
	update(initial);
	return {
		update,
		destroy() {
			destroyed = true;
			revision++;
			settle();
			unsubscribe?.();
		}
	};
}
