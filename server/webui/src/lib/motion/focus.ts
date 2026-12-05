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
