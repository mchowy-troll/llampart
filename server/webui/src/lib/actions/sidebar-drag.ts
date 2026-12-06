export type SidebarDragMode = 'wide' | 'compact';

export interface SidebarDragOptions {
	enabled: boolean;
	getMode: () => SidebarDragMode;
	// False means the existing settings owner could not commit the change.
	onModeChange: (mode: SidebarDragMode) => boolean | void;
	onClose?: () => void;
}

export const SIDEBAR_DRAG_ACTIVATION = 10;
export const SIDEBAR_DRAG_STEP = 72;
export const SIDEBAR_DRAG_CLOSE_STEP = 72;
export const SIDEBAR_DRAG_REVERSE_STEP = 88;

const INTERACTIVE = [
	'[data-conversation-selection-id]',
	'button',
	'a',
	'input',
	'textarea',
	'select',
	'label',
	'summary',
	'[contenteditable]:not([contenteditable="false"])',
	'[role]:not([role="presentation"]):not([role="none"])',
	'[tabindex]:not([data-slot="scroll-area-viewport"])',
	'[data-scroll-area-scrollbar]',
	'[data-slot="scroll-area-scrollbar"]'
].join(',');

/** Mouse-only blank-space gesture. Window listeners also cover the pending phase,
 * before capture, without retargeting ordinary clicks or interfering with scrolling. */
export function sidebarDrag(node: HTMLElement, initialOptions: SidebarDragOptions) {
	let options = initialOptions;
	let cleanup: (() => void) | undefined;
	const view = node.ownerDocument.defaultView!;

	function pointerDown(event: PointerEvent) {
		if (!options.enabled || event.pointerType !== 'mouse' || event.button !== 0 || cleanup) return;
		const target = event.target;
		if (!(target instanceof Element) || target.closest(INTERACTIVE)) return;

		// Native scrollbar gutters are not blank space (including RTL scrollbars).
		for (let element: Element | null = target; element; element = element.parentElement) {
			const rect = element.getBoundingClientRect();
			if (
				(element.scrollHeight > element.clientHeight &&
					element.clientLeft > 0 &&
					event.clientX < rect.left + element.clientLeft) ||
				(element.scrollHeight > element.clientHeight &&
					event.clientX >= rect.left + element.clientLeft + element.clientWidth) ||
				(element.scrollWidth > element.clientWidth &&
					event.clientY >= rect.top + element.clientTop + element.clientHeight)
			)
				return;
			if (element === node) break;
		}

		const pointerId = event.pointerId;
		const startX = event.clientX;
		const startY = event.clientY;
		let anchorX = startX;
		let mode = options.getMode();
		let active = false;
		let axis: 'horizontal' | 'vertical' | undefined;
		let direction = 0;
		let selectionStyle: HTMLStyleElement | undefined;

		function finish() {
			cleanup = undefined;
			active = false;
			// Remove only this gesture's rule. No inline styles (including styles
			// changed by another owner while dragging) need to be restored.
			selectionStyle?.remove();
			selectionStyle = undefined;
			view.removeEventListener('pointermove', move);
			view.removeEventListener('pointerup', end);
			view.removeEventListener('pointercancel', end);
			view.removeEventListener('blur', finish);
			view.removeEventListener('keydown', keyDown);
			node.removeEventListener('lostpointercapture', end);
			node.ownerDocument.removeEventListener('selectstart', preventSelection, { capture: true });
			if (node.hasPointerCapture(pointerId)) node.releasePointerCapture(pointerId);
		}
		function keyDown(event: KeyboardEvent) {
			if (event.key === 'Escape') finish();
		}

		function end(endEvent: PointerEvent) {
			if (endEvent.pointerId === pointerId) finish();
		}

		function preventSelection(selectionEvent: Event) {
			if (active) selectionEvent.preventDefault();
		}

		function move(moveEvent: PointerEvent) {
			if (moveEvent.pointerId !== pointerId) return;
			if (!options.enabled || !(moveEvent.buttons & 1)) return finish();
			if (!active) {
				const dx = Math.abs(moveEvent.clientX - startX);
				const dy = Math.abs(moveEvent.clientY - startY);
				if (Math.max(dx, dy) < SIDEBAR_DRAG_ACTIVATION) return;
				if (dx >= dy * 1.25) axis = 'horizontal';
				else if (dy >= dx * 1.25 && moveEvent.clientY < startY) axis = 'vertical';
				else return finish();
				active = true;
				selectionStyle = node.ownerDocument.createElement('style');
				selectionStyle.textContent =
					'html, html * { user-select: none !important; -webkit-user-select: none !important; }';
				node.ownerDocument.head.append(selectionStyle);
				// Clear a native selection created during the pending 10px phase.
				node.ownerDocument.getSelection()?.removeAllRanges();
				node.setPointerCapture(pointerId);
			}
			moveEvent.preventDefault();
			if (axis === 'vertical') {
				if (startY - moveEvent.clientY >= SIDEBAR_DRAG_CLOSE_STEP) {
					options.onClose?.();
					finish();
				}
				return;
			}
			// Consume thresholds, not whole pointer deltas: a single long move can
			// cross both stages, and reversing needs extra travel (hysteresis).
			while (cleanup) {
				const dx = moveEvent.clientX - anchorX;
				const nextDirection = Math.sign(dx);
				const threshold =
					direction && direction !== nextDirection ? SIDEBAR_DRAG_REVERSE_STEP : SIDEBAR_DRAG_STEP;
				if (Math.abs(dx) < threshold) break;
				if ((nextDirection > 0 && mode === 'wide') || (nextDirection < 0 && mode === 'compact'))
					break;
				const nextMode = nextDirection < 0 ? 'compact' : 'wide';
				if (options.onModeChange(nextMode) === false) return finish();
				mode = nextMode;
				anchorX += nextDirection * threshold;
				direction = nextDirection;
			}
		}

		cleanup = finish;
		view.addEventListener('pointermove', move, { passive: false });
		view.addEventListener('pointerup', end);
		view.addEventListener('pointercancel', end);
		view.addEventListener('blur', finish);
		view.addEventListener('keydown', keyDown);
		node.addEventListener('lostpointercapture', end);
		node.ownerDocument.addEventListener('selectstart', preventSelection, { capture: true });
	}

	node.addEventListener('pointerdown', pointerDown);
	return {
		update(nextOptions: SidebarDragOptions) {
			options = nextOptions;
			if (!options.enabled) cleanup?.();
		},
		destroy() {
			cleanup?.();
			node.removeEventListener('pointerdown', pointerDown);
		}
	};
}
