import { contentEntrance, imageEntrance, type ContentEntranceOptions } from './content-entrance';
import { entryImage, type ConversationEntry } from './conversation-entry.svelte';

/** Reconciles only renderer-owned ready surfaces, not arbitrary app subtrees.
 * Receipts survive {@html} replacement; controls/headers and glass are excluded. */
export function markdownContentEntrance(
	node: HTMLElement,
	initial: Omit<ContentEntranceOptions, 'ready' | 'kind'> & {
		revision: number;
		streaming: boolean;
		entry?: ConversationEntry;
	}
) {
	let options = initial;
	let destroyed = false;
	const actions = new Map<
		HTMLElement,
		{ update(value: ContentEntranceOptions): void; destroy(): void }
	>();
	function reconcile() {
		for (const [element, action] of actions) {
			if (!node.contains(element)) {
				action.destroy();
				actions.delete(element);
			}
		}
		for (const element of node.querySelectorAll<HTMLElement>('[data-motion-content-id], img')) {
			const kind =
				element.tagName === 'IMG' ? 'image' : (element.dataset.motionContentKind ?? 'content');
			const id =
				element.dataset.motionContentId ??
				`image:${(element as HTMLImageElement).getAttribute('src')}`;
			const identity = `${options.identity}:${id}`;
			const value = { ...options, identity, kind, ready: true };
			const mounted = actions.get(element);
			if (mounted) {
				mounted.update(value);
				continue;
			}
			if (
				element.closest('.streaming-code-block') ||
				element.querySelector('[data-motion-reveal]')
			) {
				options.seen?.add(identity);
				continue;
			}
			if (kind === 'image') {
				const image = element as HTMLImageElement;
				const readiness = entryImage(image, options.entry);
				const entrance = imageEntrance(image, value);
				actions.set(element, {
					update: (next) => entrance.update(next),
					destroy: () => {
						readiness.destroy();
						entrance.destroy();
					}
				});
			} else actions.set(element, contentEntrance(element, value));
		}
	}
	const observer = new MutationObserver(reconcile);
	if (options.streaming) observer.observe(node, { childList: true, subtree: true });
	reconcile();
	return {
		update(next: typeof initial) {
			options = next;
			observer.disconnect();
			if (options.streaming) observer.observe(node, { childList: true, subtree: true });
			queueMicrotask(() => {
				if (!destroyed) reconcile();
			});
		},
		destroy() {
			destroyed = true;
			observer.disconnect();
			for (const action of actions.values()) action.destroy();
			actions.clear();
		}
	};
}
