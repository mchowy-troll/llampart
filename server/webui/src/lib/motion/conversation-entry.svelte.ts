import { getContext, setContext } from 'svelte';
import type { MotionPolicy } from './types';
import type { AutoScrollController } from '$lib/hooks/use-auto-scroll.svelte';
import { CONVERSATION_ENTRY, readMotionDuration } from './timing';
import { holdLayout, scheduleLayout } from './layout-frame';

const CONTEXT = Symbol('conversation-entry');
const BRANCH_ANCHOR = '[data-conversation-branch-anchor]';
interface Participant {
	ready: boolean;
	intersects: boolean | undefined;
}
interface Entry {
	key: string;
	origin: 'restored' | 'created' | 'branch';
}

/** Per ChatScreen: a visual sibling of the glass, never an animated ancestor.
 * Registrations belong to mounted DOM, so unchanged branch prefixes remain owned. */
export class ConversationEntry {
	phase = $state<'idle' | 'preparing' | 'revealing'>('idle');
	private key: string | undefined;
	private generation = 0;
	private root: HTMLElement | undefined;
	private cover: HTMLElement | undefined;
	private content: HTMLElement | undefined;
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- Nonreactive DOM node registry, read only in the layout frame.
	private participants = new Map<HTMLElement, Participant>();
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- Nonreactive DOM node registry, read only in the layout frame.
	private messages = new Map<string, HTMLElement>();
	private intersection: IntersectionObserver | undefined;
	private resize: ResizeObserver | undefined;
	private animation: Animation | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private cancelFrame = () => {};
	private cancelObserverFrame = () => {};
	private unsubscribe: () => void;
	private version = 0;
	private quiet = -1;
	private fonts = -1;
	private fontRequest = -1;
	private expired = false;
	private anchor: { id: string; top: number } | undefined;
	private branchAnchor: { id: string; top: number } | undefined;
	private entered = false;
	private branch = false;

	constructor(
		private policy: MotionPolicy,
		private scroll: AutoScrollController
	) {
		this.unsubscribe = policy.subscribe(() => {
			if (this.phase === 'revealing' && !policy.allows('conversationEntry')) this.finish();
		});
	}
	suppress(historical: boolean) {
		return this.phase === 'preparing' || (historical && !this.entered);
	}
	captureBranch(from: string, to: string) {
		const node = this.messages.get(from)?.querySelector<HTMLElement>(BRANCH_ANCHOR);
		this.branchAnchor = node ? { id: to, top: node.getBoundingClientRect().top } : undefined;
	}
	message = (node: HTMLElement, id: string) => {
		this.messages.set(id, node);
		return {
			destroy: () => {
				if (this.messages.get(id) === node) this.messages.delete(id);
			}
		};
	};
	bind(
		root: HTMLElement | undefined,
		content: HTMLElement | undefined,
		cover: HTMLElement | undefined
	) {
		if (root === this.root && content === this.content && cover === this.cover) return;
		this.intersection?.disconnect();
		this.resize?.disconnect();
		this.root = root;
		this.content = content;
		this.cover = cover;
		if (!root) return;
		this.resize = new ResizeObserver((entries) => {
			// A live response may grow every frame. Growth wakes positioning/IO,
			// but must not keep restarting readiness of its accepted first commit.
			if (this.phase === 'preparing' && entries.some((entry) => entry.target === root)) {
				this.version++;
				this.observe();
			}
			this.schedule();
		});
		this.resize.observe(root);
		for (const node of this.participants.keys()) this.resize.observe(node);
		if (this.phase === 'preparing') this.observe();
		if (content) content.inert = this.phase === 'preparing';
	}
	begin(entry: Entry | null) {
		if (entry?.key === this.key) return;
		this.key = entry?.key;
		this.cancel();
		this.entered = false;
		if (!entry || entry.origin === 'created') {
			this.phase = 'idle';
			this.hide();
			this.scroll.setEntryLocked(false);
			return;
		}
		this.anchor = entry.origin === 'branch' ? this.branchAnchor : undefined;
		this.branch = entry.origin === 'branch';
		this.branchAnchor = undefined;
		this.expired = false;
		this.quiet = this.fonts = this.fontRequest = -1;
		this.phase = 'preparing';
		this.scroll.setEntryLocked(true, entry.origin === 'branch');
		if (this.content) this.content.inert = true;
		if (this.cover) {
			this.cover.hidden = false;
			this.cover.style.opacity = '1';
		}
		this.observe();
		const generation = this.generation;
		this.timer = setTimeout(() => {
			if (generation !== this.generation) return;
			this.expired = true;
			this.schedule();
		}, CONVERSATION_ENTRY.safetyMs);
		this.schedule();
	}
	register(node: HTMLElement, ready: boolean) {
		const participant: Participant = { ready, intersects: undefined };
		this.participants.set(node, participant);
		this.intersection?.observe(node);
		this.resize?.observe(node);
		this.changed();
		return {
			update: (next: boolean) => {
				if (participant.ready === next) return;
				participant.ready = next;
				this.changed();
			},
			destroy: () => {
				this.intersection?.unobserve(node);
				this.resize?.unobserve(node);
				this.participants.delete(node);
				this.changed();
			}
		};
	}
	private changed() {
		this.version++;
		this.schedule();
	}
	private observe() {
		const root = this.root;
		if (!root) return;
		// Root height is read in the shared read phase, not after a scroll write.
		const generation = this.generation;
		this.cancelObserverFrame = scheduleLayout(root, this, () => {
			if (generation !== this.generation || this.phase !== 'preparing') return;
			const margin = root.clientHeight * CONVERSATION_ENTRY.marginRatio;
			return () => {
				this.intersection?.disconnect();
				const observer = new IntersectionObserver(
					(entries) => {
						if (
							generation !== this.generation ||
							this.intersection !== observer ||
							this.phase !== 'preparing'
						)
							return;
						for (const entry of entries) {
							const participant = this.participants.get(entry.target as HTMLElement);
							if (participant && participant.intersects !== entry.isIntersecting) {
								participant.intersects = entry.isIntersecting;
								this.version++;
							}
						}
						this.schedule();
					},
					{ root, rootMargin: `${margin}px 0px 0px 0px` }
				);
				this.intersection = observer;
				for (const [node, participant] of this.participants) {
					participant.intersects = undefined;
					this.intersection.observe(node);
				}
				this.schedule();
			};
		});
	}
	private schedule() {
		const root = this.root;
		if (!root || this.phase !== 'preparing') return;
		// Keep observer construction and readiness checks in separate frame jobs.
		const generation = this.generation;
		this.cancelFrame = scheduleLayout(root, this.participants, () => {
			if (generation !== this.generation || this.phase !== 'preparing') return;
			const duration = this.cover ? readMotionDuration(this.cover, 'conversation') : 0;
			// The deadline bypasses every readiness and position-convergence path.
			if (this.expired)
				return () => {
					if (generation === this.generation) this.reveal(duration);
				};
			const anchorNode =
				this.anchor && this.messages.get(this.anchor.id)?.querySelector<HTMLElement>(BRANCH_ANCHOR);
			const position = this.scroll.prepareEntryPosition(
				anchorNode && this.anchor
					? { node: anchorNode, top: this.anchor.top }
					: this.branch
						? { node: root, top: root.getBoundingClientRect().top }
						: undefined
			);
			const pending = [...this.participants.values()].some(
				(value) => value.intersects === undefined || (value.intersects && !value.ready)
			);
			const version = this.version;
			const stable = !position.changed && this.quiet === version;
			const fontsReady = this.fonts === version && root.ownerDocument.fonts.status === 'loaded';
			return () => {
				if (generation !== this.generation) return;
				position.write();
				this.quiet = position.changed ? -1 : version;
				if (!pending && stable && fontsReady) {
					this.reveal(duration);
					return;
				}
				if (!pending && (this.fontRequest !== version || (this.fonts === version && !fontsReady))) {
					this.fontRequest = version;
					this.fonts = -1;
					void root.ownerDocument.fonts.ready.then(() => {
						if (generation !== this.generation) return;
						this.fonts = version;
						this.schedule();
					});
				}
				// Only the short convergence phase polls; pending async renderers and
				// fonts wake us through their registrations/observers/promises.
				if (position.changed || !stable) this.schedule();
			};
		});
	}
	private reveal(duration: number) {
		clearTimeout(this.timer);
		this.intersection?.disconnect();
		this.entered = true;
		if (this.content) this.content.inert = false;
		this.phase = 'revealing';
		if (this.content) holdLayout(this.content, true);
		const cover = this.cover;
		if (!cover || !duration || !this.policy.allows('conversationEntry') || !cover.animate) {
			this.finish();
			return;
		}
		cover.style.willChange = 'opacity';
		const generation = this.generation;
		this.animation = cover.animate([{ opacity: 1 }, { opacity: 0 }], {
			duration,
			easing: 'ease-out',
			fill: 'forwards'
		});
		void this.animation.finished.then(
			() => {
				if (generation === this.generation) this.finish();
			},
			() => {}
		);
	}
	private hide() {
		if (this.content) this.content.inert = false;
		if (this.cover) {
			this.cover.hidden = true;
			this.cover.style.removeProperty('will-change');
		}
	}
	private finish() {
		this.hide();
		this.animation?.cancel();
		this.animation = undefined;
		this.phase = 'idle';
		if (this.content) holdLayout(this.content, false);
		this.scroll.setEntryLocked(false);
	}
	private cancel() {
		this.generation++;
		clearTimeout(this.timer);
		this.cancelFrame();
		this.cancelObserverFrame();
		this.intersection?.disconnect();
		this.animation?.cancel();
		this.animation = undefined;
		this.cover?.style.removeProperty('will-change');
		if (this.content) holdLayout(this.content, false);
	}
	destroy() {
		this.cancel();
		this.resize?.disconnect();
		this.hide();
		this.phase = 'idle';
		this.root = this.content = this.cover = undefined;
		this.participants.clear();
		this.messages.clear();
		this.unsubscribe();
	}
}

export function setConversationEntry(entry: ConversationEntry) {
	setContext(CONTEXT, entry);
}
export function getConversationEntry(): ConversationEntry | undefined {
	return getContext(CONTEXT);
}
export function entryReady(
	node: HTMLElement,
	initial: { entry?: ConversationEntry; ready: boolean }
) {
	const registration = initial.entry?.register(node, initial.ready);
	return {
		update: (next: typeof initial) => registration?.update(next.ready),
		destroy: () => registration?.destroy()
	};
}

/** Covers ChartBlock's lazy import/error boundary before ChartFrame can register.
 * The child's registration takes over readiness once its renderer is mounted. */
export function entryVisualization(
	node: HTMLElement,
	initial: { entry?: ConversationEntry; active: boolean }
) {
	let registration: ReturnType<ConversationEntry['register']> | undefined;
	let options = initial;
	const reconcile = () =>
		registration?.update(
			!!node.querySelector('.llampart-chart-renderer, .llampart-visualization-fallback')
		);
	const observer = new MutationObserver(reconcile);
	function update(next: typeof initial) {
		if (registration && (!next.active || next.entry !== options.entry)) {
			registration.destroy();
			registration = undefined;
			observer.disconnect();
		}
		options = next;
		if (!registration && next.active) {
			registration = next.entry?.register(node, false);
			if (registration) observer.observe(node, { childList: true, subtree: true });
		}
		reconcile();
	}
	update(initial);
	return {
		update,
		destroy: () => {
			observer.disconnect();
			registration?.destroy();
		}
	};
}

export function entryImage(node: HTMLImageElement, entry?: ConversationEntry) {
	const registration = entry?.register(node, false);
	let disposed = false;
	let revision = 0;
	const loaded = async () => {
		const current = ++revision;
		try {
			await node.decode();
		} catch {
			/* A failed image is ready too. */
		}
		if (!disposed && current === revision) registration?.update(true);
	};
	const error = () => {
		revision++;
		registration?.update(true);
	};
	node.addEventListener('load', loaded);
	node.addEventListener('error', error);
	if (node.complete) void loaded();
	return {
		destroy: () => {
			disposed = true;
			node.removeEventListener('load', loaded);
			node.removeEventListener('error', error);
			registration?.destroy();
		}
	};
}
