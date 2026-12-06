import { AUTO_SCROLL_AT_BOTTOM_THRESHOLD } from '$lib/constants';
import { ScrollbarStore } from '$lib/stores/scrollbar.svelte';
import type { ScrollbarController } from '$lib/types/scrollbar';
import { scrollOffset, scrollProgress } from '$lib/utils/scrollbar';
import { scheduleLayout } from '$lib/motion/layout-frame';

export interface AutoScrollOptions {
	disabled?: boolean;
	isColumnReverse?: boolean;
}
const owners = new WeakMap<HTMLElement, AutoScrollController>();
const FLOW_ELEMENTS = '.markdown-block, .llampart-markdown-content, pre, img, svg';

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
	private _cancelFrame = () => {};
	private _pendingTop: number | undefined;
	private _pendingDelta = 0;
	private _entryLocked = false;
	private _resumeAtBottom = false;
	private _bindingGeneration = 0;
	private _observing = false;
	private _streaming = false;
	private _mutation: MutationObserver | undefined;
	private _resize: ResizeObserver | undefined;
	private _cleanup: (() => void) | undefined;
	private _identity: unknown;
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- Nonreactive DOM node registry, read only in the layout frame.
	private _observed = new Set<Element>();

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
		this.schedule();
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
		this.schedule();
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
		this.scrollbar.activate();
		if (this._disabled || this._entryLocked || this._pendingTop !== undefined) {
			this.schedule();
			return;
		}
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
		this.schedule();
	}
	private writePosition(top: number) {
		this._pendingTop = top;
		this.schedule();
	}
	/** Entry owns positioning while hidden; automatic follow must not fight its anchor.
	 * Manual scrolling remains available during the reveal. */
	setEntryLocked(locked: boolean, branch = false) {
		this._entryLocked = locked;
		this.cancelFrame();
		this._resumeAtBottom = !locked;
		if (branch) this.pause();
		if (!locked) this.schedule();
	}
	/** Called in the shared read phase. Returned closure performs writes only. */
	prepareEntryPosition(anchor?: { node: HTMLElement; top: number }) {
		const node = this._container;
		if (!node) return { changed: false, write: () => {} };
		const range = Math.max(0, node.scrollHeight - node.clientHeight);
		const current = node.scrollTop;
		const wanted = anchor
			? current + anchor.node.getBoundingClientRect().top - anchor.top
			: this._isColumnReverse
				? 0
				: range;
		const top = Math.max(
			this._isColumnReverse ? -range : 0,
			Math.min(this._isColumnReverse ? 0 : range, wanted)
		);
		return {
			changed: Math.abs(top - current) > 0.5,
			write: () => this.commitPosition(top, range, current)
		};
	}
	private commitPosition(top: number, range: number, previous: number) {
		const node = this._container;
		if (!node) return;
		if (top !== previous) node.scrollTop = top;
		this._lastScrollTop = top;
		this.scrollbar.update(range, scrollProgress(top, range, this._isColumnReverse));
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
	}
	scrollByPixels(delta: number) {
		const node = this._container;
		if (!node) return;
		const range = Math.max(0, node.scrollHeight - node.clientHeight);
		this.scrollToProgress(
			scrollProgress((this._pendingTop ?? node.scrollTop) + delta, range, this._isColumnReverse)
		);
	}
	scrollPage(direction: -1 | 1) {
		if (this._container) this.scrollByPixels(direction * this._container.clientHeight);
	}
	/** Explicit user jump, coalesced with other layout work in the next frame. */
	scrollToBottom() {
		const node = this._container;
		if (!node || this._disabled) return;
		this.writePosition(this._isColumnReverse ? 0 : Infinity);
	}
	compensate(delta: number) {
		if (!this._container || this._disabled || this._entryLocked) return;
		if (this._autoScrollEnabled) this.scrollToBottom();
		else {
			this._pendingDelta += delta;
			this.schedule();
		}
	}
	enable() {
		if (!this._disabled) {
			this._userScrolledUp = false;
			this._autoScrollEnabled = true;
		}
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
	private schedule = () => {
		const node = this._container;
		if (!node) return;
		this._cancelFrame = scheduleLayout(node, this, () => {
			const range = Math.max(0, node.scrollHeight - node.clientHeight);
			const current = node.scrollTop;
			const distanceBefore = this._isColumnReverse ? Math.abs(current) : range - current;
			const resume = this._resumeAtBottom && distanceBefore <= 1 && this._pendingTop === undefined;
			const follow = !this._entryLocked && (this._autoScrollEnabled || resume) && !this._disabled;
			const manual = this._pendingTop !== undefined && !this._autoScrollEnabled;
			const wanted =
				(this._pendingTop ?? (follow ? (this._isColumnReverse ? 0 : range) : current)) +
				(follow ? 0 : this._pendingDelta);
			const top = Math.max(
				this._isColumnReverse ? -range : 0,
				Math.min(this._isColumnReverse ? 0 : range, wanted)
			);
			this._pendingTop = undefined;
			this._pendingDelta = 0;
			this._resumeAtBottom = false;
			return () => {
				this.commitPosition(top, range, current);
				if (resume) this.enable();
				const distance = this._isColumnReverse ? Math.abs(top) : range - top;
				if (manual && distance <= 1 && !this.scrollbar.dragging && !this._entryLocked)
					this.enable();
				if (top !== current) this.scrollbar.activate();
			};
		});
	};
	private observeFlow = (element: Element) => {
		if (!this._resize) return;
		const observe = (target: Element) => {
			if (this._observed.has(target)) return;
			this._observed.add(target);
			this._resize!.observe(target);
		};
		if (
			element === this._container ||
			element.parentElement === this._container ||
			element.matches(FLOW_ELEMENTS)
		)
			observe(element);
		if (element === this._container) for (const child of element.children ?? []) observe(child);
		for (const child of element.querySelectorAll(FLOW_ELEMENTS)) observe(child);
	};
	private bindObservers() {
		const node = this._container;
		if (!node || this._mutation || (!this._observing && !this._streaming)) return;
		const binding = this._bindingGeneration;
		this._resize = new ResizeObserver(() => {
			if (binding !== this._bindingGeneration || node !== this._container) return;
			this.schedule();
		});
		this.observeFlow(node);
		this._mutation = new MutationObserver((records) => {
			if (binding !== this._bindingGeneration || node !== this._container) return;
			for (const record of records) {
				for (const removed of record.removedNodes ?? []) {
					if (!(removed instanceof Element)) continue;
					for (const target of [removed, ...removed.querySelectorAll(FLOW_ELEMENTS)]) {
						if (!this._observed.delete(target)) continue;
						this._resize?.unobserve(target);
					}
				}
				for (const added of record.addedNodes ?? [])
					if (added instanceof Element) this.observeFlow(added);
			}
			this.schedule();
		});
		this._mutation.observe(node, { childList: true, subtree: true, characterData: true });
	}
	private cancelFrame() {
		this._cancelFrame();
		this._pendingTop = undefined;
		this._pendingDelta = 0;
	}
	private disconnectObservers() {
		this._bindingGeneration++;
		this.cancelFrame();
		this._mutation?.disconnect();
		this._resize?.disconnect();
		this._mutation = undefined;
		this._resize = undefined;
		this._observed.clear();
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
