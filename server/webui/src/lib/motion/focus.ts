import { tick } from 'svelte';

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
