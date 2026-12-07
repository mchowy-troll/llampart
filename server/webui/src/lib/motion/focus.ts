import { tick } from 'svelte';
import type { MotionPolicy } from './types';
import { readMotionDuration, readMotionEasing, VISUALIZATION_FOCUS } from './timing';

interface VisualizationFocusOptions {
	policy?: MotionPolicy;
	kind: 'chart' | 'diagram';
	disabled?: boolean;
}

/** Series focus and mark fill emphasis have separate property/animation ownership.
 * The lift target is an inner SVG group, separate from Mermaid's layout transform. */
export function visualizationFocus(
	node: HTMLElement | SVGSVGElement,
	initial: VisualizationFocusOptions
) {
	let options = initial;
	let active: string | undefined;
	let activeMark: SVGElement | undefined;
	const originals = new Map<
		HTMLElement | SVGElement,
		{ property: string; value: string; priority: string; opacity: string }
	>();
	const animations = new Map<Element, Animation>();
	const fills = new Map<
		SVGElement,
		{
			value: string;
			priority: string;
			opacity: string;
			opacityPriority: string;
			animation?: Animation;
		}
	>();
	const media = node.ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)');
	const selector = () =>
		options.kind === 'chart'
			? '[data-visual-series]'
			: '[data-visual-node],[data-visual-from],[data-visual-lift-target]';
	function paint() {
		const moving = !!options.policy?.allows('navigation') && !media?.matches && !options.disabled;
		const duration = moving
			? readMotionDuration(node, options.kind === 'chart' ? 'chart-hover' : 'hover')
			: 0;
		const easing = readMotionEasing(node, 'hover-easing');
		const elements = [...node.querySelectorAll<HTMLElement | SVGElement>(selector())].filter(
			(element) =>
				options.kind !== 'chart' || !element.parentElement?.closest('[data-visual-series]')
		);
		// Read all current presentation values before cancelling or writing anything.
		const before = elements.map((element) => {
			const css = getComputedStyle(element);
			if (!originals.has(element)) {
				const property = element.hasAttribute('data-visual-lift-target') ? 'transform' : 'opacity';
				originals.set(element, {
					property,
					value: element.style.getPropertyValue(property),
					priority: element.style.getPropertyPriority(property),
					opacity: css.opacity
				});
			}
			return { element, opacity: css.opacity, transform: css.transform };
		});
		const fillTargets = new Set(fills.keys());
		if (activeMark) fillTargets.add(activeMark);
		const fillBefore = [...fillTargets].map((element) => {
			const css = getComputedStyle(element);
			return { element, alpha: Number(css.fillOpacity) * Number(css.opacity) };
		});
		const fillToken = Number(
			getComputedStyle(node).getPropertyValue('--llampart-chart-fill-opacity').trim() || '1'
		);
		const legendOffOpacity = getComputedStyle(node)
			.getPropertyValue('--llampart-chart-legend-off-opacity')
			.trim();
		for (const { element, opacity, transform } of before) {
			animations.get(element)?.cancel();
			animations.delete(element);
			const original = originals.get(element)!;
			restore(element);
			const lift = element.hasAttribute('data-visual-lift-target');
			const key = element.dataset.visualSeries ?? element.dataset.visualNode;
			const connected =
				element.dataset.visualFrom === active ||
				element.dataset.visualTo === active ||
				(active !== undefined &&
					element.dataset.visualSources &&
					(JSON.parse(element.dataset.visualSources) as string[]).includes(active));
			const focused = active !== undefined && !options.disabled;
			const dim = focused && key !== active && !connected;
			const resting =
				element.getAttribute('aria-pressed') === 'false'
					? legendOffOpacity || original.opacity
					: original.opacity;
			if (lift) {
				if (focused && moving && element.parentElement?.dataset.visualNode === active)
					element.style.transform = `scale(${VISUALIZATION_FOCUS.lift})`;
			} else if (dim) {
				element.style.opacity = String(
					options.kind === 'chart' || element.hasAttribute('data-visual-from')
						? VISUALIZATION_FOCUS.dim
						: VISUALIZATION_FOCUS.nodeDim
				);
			}
			if (duration) {
				const animation = element.animate(
					lift
						? [{ transform }, { transform: element.style.transform || 'none' }]
						: [{ opacity }, { opacity: dim ? element.style.opacity : resting }],
					{ duration, easing }
				);
				animations.set(element, animation);
				void animation.finished.then(
					() => {
						if (animations.get(element) === animation) {
							animation.cancel();
							animations.delete(element);
						}
					},
					() => {}
				);
			}
		}
		for (const { element, alpha } of fillBefore) {
			let original = fills.get(element);
			if (!original) {
				original = {
					value: element.style.getPropertyValue('fill-opacity'),
					priority: element.style.getPropertyPriority('fill-opacity'),
					opacity: element.style.getPropertyValue('opacity'),
					opacityPriority: element.style.getPropertyPriority('opacity')
				};
				fills.set(element, original);
			}
			original.animation?.cancel();
			delete original.animation;
			const highlighted = element === activeMark && !options.disabled;
			const end = highlighted ? VISUALIZATION_FOCUS.mark : fillToken;
			const settle = () => {
				restoreFill(element);
				if (highlighted) {
					element.dataset.visualFillHover = '';
					element.style.fillOpacity = String(VISUALIZATION_FOCUS.mark);
				}
			};
			if (duration && Number.isFinite(alpha) && Number.isFinite(end)) {
				// Paint-only leaf: series opacity lives on its parent, and the donut
				// outline is separate. Animate opacity, never fill-opacity or stroke.
				const maximum = Math.max(alpha, end, Number.EPSILON);
				element.style.fillOpacity = String(maximum);
				element.style.opacity = String(end / maximum);
				element.dataset.visualFillHover = '';
				const animation = element.animate(
					[{ opacity: alpha / maximum }, { opacity: end / maximum }],
					{ duration, easing, fill: 'forwards' }
				);
				original.animation = animation;
				const saved = original;
				void animation.finished.then(
					() => {
						if (saved.animation === animation) {
							settle();
							animation.cancel();
							delete saved.animation;
						}
					},
					() => {}
				);
			} else settle();
		}
	}
	function restore(element: HTMLElement | SVGElement) {
		const original = originals.get(element);
		if (!original) return;
		if (original.value)
			element.style.setProperty(original.property, original.value, original.priority);
		else element.style.removeProperty(original.property);
	}
	function restoreFill(element: SVGElement) {
		const original = fills.get(element);
		delete element.dataset.visualFillHover;
		if (!original) return;
		if (original.value)
			element.style.setProperty('fill-opacity', original.value, original.priority);
		else element.style.removeProperty('fill-opacity');
		if (original.opacity)
			element.style.setProperty('opacity', original.opacity, original.opacityPriority);
		else element.style.removeProperty('opacity');
	}
	function identity(target: EventTarget | null) {
		if (!(target instanceof Element)) return undefined;
		const element = target.closest(
			options.kind === 'chart' ? '[data-visual-series]' : '[data-visual-node]'
		);
		if (!element || !node.contains(element)) return undefined;
		return (
			element.getAttribute(options.kind === 'chart' ? 'data-visual-series' : 'data-visual-node') ??
			undefined
		);
	}
	function mark(target: EventTarget | null) {
		if (options.kind !== 'chart' || !(target instanceof Element)) return undefined;
		const element = target.closest<SVGElement>('.lc-bars-bar,.chart-slice');
		return element && node.contains(element) ? element : undefined;
	}
	// Band tooltip rectangles sit above bars. Hit-test beneath that layer without
	// changing its pointer handling; never borrow a mark from another chart.
	function pointerTarget(event: PointerEvent) {
		if (options.kind !== 'chart' || identity(event.target) !== undefined) return event.target;
		const plot = event.target instanceof Element ? event.target.closest('.chart-plot') : null;
		if (!plot || !node.contains(plot) || !plot.querySelector('.lc-bars-bar')) return event.target;
		const root = node.getRootNode() as Document | ShadowRoot;
		const elements = root.elementsFromPoint(event.clientX, event.clientY);
		return (
			elements.find(
				(element) =>
					element.matches('.lc-bars-bar,[data-visual-series]') &&
					node.contains(element) &&
					plot.contains(element) &&
					!element.closest('[class*="lc-highlight-"]')
			) ?? event.target
		);
	}
	function focusTarget(target: EventTarget | null) {
		const next = identity(target);
		const nextMark = mark(target);
		if (next === active && nextMark === activeMark) return;
		active = next;
		activeMark = nextMark;
		paint();
	}
	const view = node.ownerDocument.defaultView;
	let pointerFrame = 0;
	let pendingPointer: PointerEvent | undefined;
	function cancelPointer() {
		if (pointerFrame) view?.cancelAnimationFrame(pointerFrame);
		pointerFrame = 0;
		pendingPointer = undefined;
	}
	const move: EventListener = (event) => {
		if (
			options.kind !== 'chart' ||
			!(event instanceof PointerEvent) ||
			event.pointerType === 'touch'
		)
			return;
		if (!node.querySelector('.lc-bars-bar')) return;
		pendingPointer = event;
		if (!pointerFrame && view)
			pointerFrame = view.requestAnimationFrame(() => {
				pointerFrame = 0;
				const pointer = pendingPointer;
				pendingPointer = undefined;
				if (pointer) focusTarget(pointerTarget(pointer));
			});
	};
	const over: EventListener = (event) => {
		if (!(event instanceof PointerEvent) || event.pointerType === 'touch') return;
		if (options.kind === 'chart') cancelPointer();
		focusTarget(pointerTarget(event));
	};
	const out: EventListener = (event) => {
		if (!(event instanceof PointerEvent)) return;
		if (options.kind === 'chart' && node.querySelector('.lc-bars-bar')) {
			if (event.relatedTarget instanceof Node && node.contains(event.relatedTarget)) return;
			cancelPointer();
		}
		focusTarget(event.relatedTarget);
	};
	const leave: EventListener = () => {
		if (options.kind !== 'chart' || !node.querySelector('.lc-bars-bar')) return;
		cancelPointer();
		focusTarget(null);
	};
	let unsubscribe = options.policy?.subscribe(paint);
	media?.addEventListener('change', paint);
	node.addEventListener('pointerover', over);
	node.addEventListener('pointerout', out);
	node.addEventListener('pointermove', move);
	node.addEventListener('pointerleave', leave);
	// Newly rendered marks (e.g. legend toggles) inherit the current focus.
	const observer = new MutationObserver(() => {
		if (activeMark && !node.contains(activeMark)) activeMark = undefined;
		for (const [element, original] of fills) {
			if (node.contains(element)) continue;
			original.animation?.cancel();
			restoreFill(element);
			fills.delete(element);
		}
		for (const element of originals.keys()) {
			if (node.contains(element)) continue;
			animations.get(element)?.cancel();
			animations.delete(element);
			restore(element);
			originals.delete(element);
		}
		if (active !== undefined) paint();
	});
	observer.observe(node, { childList: true, subtree: true });
	return {
		update(next: VisualizationFocusOptions) {
			if (options.policy !== next.policy) {
				unsubscribe?.();
				unsubscribe = next.policy?.subscribe(paint);
			}
			options = next;
			if (options.disabled) {
				cancelPointer();
				active = undefined;
				activeMark = undefined;
			}
			paint();
		},
		destroy() {
			cancelPointer();
			observer.disconnect();
			unsubscribe?.();
			media?.removeEventListener('change', paint);
			node.removeEventListener('pointerover', over);
			node.removeEventListener('pointerout', out);
			node.removeEventListener('pointermove', move);
			node.removeEventListener('pointerleave', leave);
			for (const animation of animations.values()) animation.cancel();
			for (const element of originals.keys()) restore(element);
			for (const [element, original] of fills) {
				original.animation?.cancel();
				restoreFill(element);
			}
		}
	};
}

/** Restore only renderer-owned controls removed by its own HTML transaction.
 * Never steal focus from an independently focused control or another portal. */
export function captureSourceFocus(container: HTMLElement): string | undefined {
	const active = container.ownerDocument.activeElement as HTMLElement | null;
	return active && container.contains(active) ? active.dataset.sourceFocus : undefined;
}
export function restoreSourceFocus(container: HTMLElement, key?: string) {
	if (!key) return;
	const document = container.ownerDocument;
	if (
		document.activeElement &&
		document.activeElement !== document.body &&
		document.activeElement.isConnected
	)
		return;
	const target = [...container.querySelectorAll<HTMLElement>('[data-source-focus]')].find(
		(element) => element.dataset.sourceFocus === key
	);
	target?.focus({ preventScroll: true });
}

interface ComposerFocusOptions {
	identity: string;
	busy: boolean;
	disabled: boolean;
}

/** One automatic focus owner. Explicit user actions may still focus their input.
 * Never open a touch keyboard, focus a hidden view, or fight an open dialog. */
export function composerFocus(node: HTMLElement, initial: ComposerFocusOptions) {
	let options = initial;
	let revision = 0;
	function schedule() {
		const current = ++revision;
		void tick().then(() => {
			const view = node.ownerDocument.defaultView;
			if (
				current !== revision ||
				!node.isConnected ||
				options.disabled ||
				!view?.matchMedia('(hover: hover) and (pointer: fine)').matches ||
				node.ownerDocument.querySelector(
					'[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]'
				)
			)
				return;
			const textarea = node.querySelector<HTMLTextAreaElement>('textarea');
			if (textarea && !textarea.disabled) textarea.focus({ preventScroll: true });
		});
	}
	schedule();
	return {
		update(next: ComposerFocusOptions) {
			const requested = next.identity !== options.identity || (options.busy && !next.busy);
			const becameAvailable = options.disabled && !next.disabled;
			options = next;
			if (options.disabled) ++revision;
			else if (requested || becameAvailable) schedule();
		},
		destroy() {
			++revision;
		}
	};
}
