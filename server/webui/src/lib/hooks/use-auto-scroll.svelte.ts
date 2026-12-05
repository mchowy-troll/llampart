import { AUTO_SCROLL_AT_BOTTOM_THRESHOLD } from '$lib/constants';
import { ScrollbarStore } from '$lib/stores/scrollbar.svelte';
import type { ScrollbarController } from '$lib/types/scrollbar';
import { scrollOffset, scrollProgress } from '$lib/utils/scrollbar';

export interface AutoScrollOptions {
	disabled?: boolean;
	isColumnReverse?: boolean;
}
const owners = new WeakMap<HTMLElement, AutoScrollController>();

/** Presenters request anchor compensation; only the scrollport's owner writes. */
export function compensateScrollAnchor(element: HTMLElement, delta: number) {
	for (let parent = element.parentElement; parent; parent = parent.parentElement) {
		const owner = owners.get(parent);
		if (owner) {
			owner.compensate(delta);
			return;
		}
	}
}

/** One writer and at most one scheduled frame per actual scrollport. No polling,
 * native smooth restarts, transport dependencies or animated height accounting. */
export class AutoScrollController implements ScrollbarController {
	readonly scrollbar = new ScrollbarStore();
	private _autoScrollEnabled = $state(true);
	private _userScrolledUp = $state(false);
	private _container: HTMLElement | undefined;
	private _disabled: boolean;
	private _isColumnReverse: boolean;
	private _lastScrollTop = 0;
	private _raf = 0;
	private _generation = 0;
	private _bindingGeneration = 0;
	private _observing = false;
	private _streaming = false;
	private _mutation: MutationObserver | undefined;
	private _resize: ResizeObserver | undefined;
	private _cleanup: (() => void) | undefined;
	private _identity: unknown;

	constructor(options: AutoScrollOptions = {}) {
		this._disabled = options.disabled ?? false;
		this._isColumnReverse = options.isColumnReverse ?? false;
	}
	get autoScrollEnabled() {
		return this._autoScrollEnabled;
	}
	get userScrolledUp() {
		return this._userScrolledUp;
	}
	setContainer(container: HTMLElement | undefined) {
		if (container === this._container) return;
		this.unbind();
		this._container = container;
		this._lastScrollTop = container?.scrollTop ?? 0;
		this.refreshScrollbar();
		if (!container) return;
		if (owners.has(container)) throw new Error('Scrollport already has an AutoScrollController');
		owners.set(container, this);
		const wheel = (event: WheelEvent) => {
			// Horizontal/Shift gestures and pinch zoom do not express vertical
			// reading intent. Leave their native behavior untouched.
			if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX))
				return;
			if (this.nested(event, event.deltaY)) return;
			if (event.deltaY < 0) this.pause();
		};
		const key = (event: KeyboardEvent) => {
			if (
				this.nested(event) ||
				(event.target as HTMLElement)?.closest?.('input,textarea,[contenteditable="true"]')
			)
				return;
			if (
				['ArrowUp', 'PageUp', 'Home'].includes(event.key) ||
				(event.key === ' ' && event.shiftKey)
			)
				this.pause();
		};
		const scroll = () => this.handleScroll();
		container.addEventListener('wheel', wheel, { passive: true });
		container.addEventListener('keydown', key);
		container.addEventListener('scroll', scroll, { passive: true });
		container.addEventListener('load', this.schedule, true);
		this._cleanup = () => {
			container.removeEventListener('wheel', wheel);
			container.removeEventListener('keydown', key);
			container.removeEventListener('scroll', scroll);
			container.removeEventListener('load', this.schedule, true);
			owners.delete(container);
		};
		this.bindObservers();
	}
	reset(identity: unknown) {
		if (identity === this._identity) return;
		this._identity = identity;
		this.disconnectObservers();
		this.scrollbar.reset();
		this.refreshScrollbar();
		this.enable();
		this._lastScrollTop = this._container?.scrollTop ?? 0;
		this.bindObservers();
	}
	private nested(event: Event, deltaY?: number) {
		for (const target of event.composedPath()) {
			if (target === this._container) return false;
			if (!(target instanceof HTMLElement)) continue;
			const style = target.ownerDocument.defaultView?.getComputedStyle(target);
			if (
				style &&
				/(auto|scroll)/.test(style.overflowY) &&
				target.scrollHeight > target.clientHeight + 1
			) {
				if (deltaY === undefined) return true;
				const range = target.scrollHeight - target.clientHeight;
				const reverse = style.flexDirection === 'column-reverse';
				const min = reverse ? -range : 0;
				const max = reverse ? 0 : range;
				// Respect native containment, but hand off an auto-chaining
				// scrollport at its boundary, including negative reverse offsets.
				if (
					(deltaY < 0 ? target.scrollTop > min + 0.5 : target.scrollTop < max - 0.5) ||
					/(contain|none)/.test(style.overscrollBehaviorY)
				)
					return true;
			}
		}
		return false;
	}
	private pause() {
		this._userScrolledUp = true;
		this._autoScrollEnabled = false;
		this.cancelFrame();
	}
	setDisabled(disabled: boolean) {
		if (disabled === this._disabled) return;
		this._disabled = disabled;
		if (disabled) {
			this.pause();
		} else {
			this.enable();
			this.bindObservers();
		}
	}
	handleScroll() {
		const node = this._container;
		if (!node) return;
		this.refreshScrollbar();
		this.scrollbar.activate();
		if (this._disabled) return;
		const top = node.scrollTop;
		const distance = this._isColumnReverse
			? Math.abs(top)
			: node.scrollHeight - node.clientHeight - top;
		const up = top < this._lastScrollTop - 0.5;
		if (up && distance > 1) this.pause();
		else if (
			!this.scrollbar.dragging &&
			(distance <= 1 || (!this._userScrolledUp && distance < AUTO_SCROLL_AT_BOTTOM_THRESHOLD))
		)
			this.enable();
		this._lastScrollTop = top;
	}
	private refreshScrollbar() {
		const node = this._container;
		if (!node) return;
		const range = Math.max(0, node.scrollHeight - node.clientHeight);
		this.scrollbar.update(range, scrollProgress(node.scrollTop, range, this._isColumnReverse));
	}
	private writePosition(top: number) {
		if (!this._container) return;
		const previousTop = this._container.scrollTop;
		const previousRange = this.scrollbar.range;
		this._container.scrollTop = top;
		this._lastScrollTop = this._container.scrollTop;
		this.refreshScrollbar();
		if (previousTop !== this._lastScrollTop || previousRange !== this.scrollbar.range)
			this.scrollbar.activate();
	}
	beginScrollbarDrag() {
		this.pause();
		this.scrollbar.dragging = true;
		this.scrollbar.activate();
	}
	endScrollbarDrag() {
		this.scrollbar.dragging = false;
		this.handleScroll();
	}
	/** Manual controls still work when the automatic-follow preference is disabled. */
	scrollToProgress(progress: number) {
		const node = this._container;
		if (!node) return;
		const range = Math.max(0, node.scrollHeight - node.clientHeight);
		this.pause();
		this.writePosition(scrollOffset(progress, range, this._isColumnReverse));
		this.handleScroll();
	}
	scrollByPixels(delta: number) {
		const node = this._container;
		if (!node) return;
		const range = Math.max(0, node.scrollHeight - node.clientHeight);
		this.scrollToProgress(scrollProgress(node.scrollTop + delta, range, this._isColumnReverse));
	}
	scrollPage(direction: -1 | 1) {
		if (this._container) this.scrollByPixels(direction * this._container.clientHeight);
	}
	/** Explicit user jump. Streaming and follow always use the immediate path. */
	scrollToBottom() {
		const node = this._container;
		if (!node || this._disabled) return;
		this.writePosition(
			this._isColumnReverse ? 0 : Math.max(0, node.scrollHeight - node.clientHeight)
		);
	}
	compensate(delta: number) {
		if (!this._container || this._disabled) return;
		if (this._autoScrollEnabled) this.scrollToBottom();
		else {
			this.writePosition(this._container.scrollTop + delta);
		}
	}
	enable() {
		if (!this._disabled) {
			this._userScrolledUp = false;
			this._autoScrollEnabled = true;
		}
	}
	startInterval() {
		this.updateInterval(true);
	}
	stopInterval() {
		this.updateInterval(false);
	}
	updateInterval(streaming: boolean) {
		if (streaming === this._streaming) return;
		this._streaming = streaming;
		if (streaming) {
			this.bindObservers();
			this.schedule();
		} else if (!this._observing) this.disconnectObservers();
	}
	startObserving() {
		this._observing = true;
		this.bindObservers();
	}
	stopObserving() {
		this._observing = false;
		if (!this._streaming) this.disconnectObservers();
	}
	private schedule = () => {
		const view = this._container?.ownerDocument.defaultView;
		if (!view || this._raf || !this._autoScrollEnabled || this._disabled) return;
		const generation = this._generation;
		this._raf = view.requestAnimationFrame(() => {
			this._raf = 0;
			if (generation === this._generation && this._autoScrollEnabled) this.scrollToBottom();
		});
	};
	private observeFlow = () => {
		const node = this._container;
		if (!node || !this._resize) return;
		this._resize.disconnect();
		this._resize.observe(node);
		for (const child of node.querySelectorAll<HTMLElement>(
			':scope > *, .markdown-block, .llampart-markdown-content, pre, img, svg'
		))
			this._resize.observe(child);
	};
	private bindObservers() {
		const node = this._container;
		if (!node || this._mutation || (!this._observing && !this._streaming)) return;
		const binding = this._bindingGeneration;
		this._resize = new ResizeObserver(() => {
			if (binding !== this._bindingGeneration || node !== this._container) return;
			// ResizeObserver runs before paint, including image/font/SVG layout.
			if (this._autoScrollEnabled && !this._disabled) this.scrollToBottom();
			this.refreshScrollbar();
		});
		this.observeFlow();
		this._mutation = new MutationObserver((records) => {
			if (binding !== this._bindingGeneration || node !== this._container) return;
			if (records.some((record) => record.type === 'childList')) this.observeFlow();
			this.schedule();
		});
		this._mutation.observe(node, { childList: true, subtree: true, characterData: true });
	}
	private cancelFrame() {
		this._generation++;
		if (this._raf) this._container?.ownerDocument.defaultView?.cancelAnimationFrame(this._raf);
		this._raf = 0;
	}
	private disconnectObservers() {
		this._bindingGeneration++;
		this.cancelFrame();
		this._mutation?.disconnect();
		this._resize?.disconnect();
		this._mutation = undefined;
		this._resize = undefined;
	}
	private unbind() {
		this.disconnectObservers();
		this._cleanup?.();
		this._cleanup = undefined;
		this.scrollbar.reset();
	}
	destroy() {
		this.unbind();
		this._container = undefined;
	}
}
export function createAutoScrollController(options: AutoScrollOptions = {}) {
	return new AutoScrollController(options);
}
