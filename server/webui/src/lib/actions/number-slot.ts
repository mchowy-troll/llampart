import type { ActionReturn } from 'svelte/action';
import { scheduleLayout } from '$lib/motion/layout-frame';

const DIGITS = '0123456789';
const LEADING_NUMBER = /^\d(?:[\d.,\u00a0\u202f]*\d)?/;

/** A changing number rendered as ordinary text, followed by a virtual boundary: the number
 * sits right-aligned in one element at least as wide as the same text with every digit
 * replaced by the widest digit of the element's current font, so any spare space falls before
 * the number and the unit keeps its ordinary text spacing. Anything after the number (unit,
 * rest of the value) stands behind the boundary, so it moves only when the number's
 * character count changes. Values without a leading number stay plain text. */
export function numberSlot(
	node: HTMLElement,
	value: string | number
): ActionReturn<string | number> {
	const document = node.ownerDocument;
	const view = document.defaultView;
	let text = String(value);
	let destroyed = false;
	let cancel = () => {};
	const owner = {};
	const slot = document.createElement('span');
	slot.style.display = 'inline-block';
	slot.style.textAlign = 'end';
	// Hidden samples inherit the element's real typography (family, size, weight, features).
	const probe = document.createElement('span');
	probe.setAttribute('aria-hidden', 'true');
	probe.style.cssText =
		'position: absolute; visibility: hidden; pointer-events: none; user-select: none; white-space: pre;';
	const sample = (content = '') => {
		const element = document.createElement('span');
		element.style.display = 'inline-block';
		element.textContent = content;
		probe.append(element);
		return element;
	};
	const digits = Array.from(DIGITS, (digit) => sample(digit));
	// The number with every digit replaced by 0, 1, … 9; the widest digit picks one.
	const boundaries = Array.from(DIGITS, () => sample());

	function render() {
		const number = LEADING_NUMBER.exec(text)?.[0];
		if (!number) {
			slot.textContent = '';
			slot.style.minInlineSize = '';
			node.replaceChildren(text, probe);
			return;
		}
		slot.textContent = number;
		boundaries.forEach((boundary, digit) => {
			boundary.textContent = number.replace(/\d/g, String(digit));
		});
		const rest = text.slice(number.length);
		node.replaceChildren(...(rest ? [slot, rest] : [slot]), probe);
	}

	function measure() {
		if (destroyed || !view) return;
		cancel = scheduleLayout(node, owner, () => {
			const width = (element: HTMLElement) =>
				Number.parseFloat(view.getComputedStyle(element).width) || 0;
			const widths = digits.map(width);
			const widest = widths.indexOf(Math.max(...widths));
			const boundary = slot.textContent ? `${width(boundaries[widest])}px` : '';
			return () => {
				if (!destroyed) slot.style.minInlineSize = boundary;
			};
		});
	}

	render();
	if (!view) return {};

	// Font family, size, weight or scale changes resize the samples; late fonts too.
	const observer = new ResizeObserver(measure);
	for (const element of digits) observer.observe(element);
	const fonts = document.fonts;
	fonts?.addEventListener('loadingdone', measure);
	fonts?.addEventListener('loadingerror', measure);
	void fonts?.ready.then(measure);
	measure();

	return {
		update(next: string | number) {
			if (String(next) === text) return;
			text = String(next);
			render();
			measure();
		},
		destroy() {
			destroyed = true;
			cancel();
			observer.disconnect();
			fonts?.removeEventListener('loadingdone', measure);
			fonts?.removeEventListener('loadingerror', measure);
			probe.remove();
		}
	};
}
