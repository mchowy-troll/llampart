import { describe, expect, it, vi } from 'vitest';
import { tick } from 'svelte';
import { composerFocus } from '$lib/motion/focus';

function harness(desktop = true) {
	const focus = vi.fn();
	let dialog = false;
	const node = {
		isConnected: true,
		ownerDocument: {
			defaultView: { matchMedia: () => ({ matches: desktop }) },
			querySelector: () => (dialog ? {} : null)
		},
		querySelector: () => ({ disabled: false, focus })
	} as unknown as HTMLElement;
	const options = { identity: 'A', busy: false, disabled: false };
	const action = composerFocus(node, options);
	return { focus, action, options, openDialog: () => (dialog = true) };
}

describe('composer automatic focus owner', () => {
	it('focuses once on mount, branch switch and completion, without timers or remounts', async () => {
		const h = harness();
		await tick();
		expect(h.focus).toHaveBeenCalledTimes(1);
		h.action.update({ ...h.options, identity: 'branch-B' });
		h.action.update({ ...h.options, identity: 'branch-B', busy: true });
		await tick();
		expect(h.focus).toHaveBeenCalledTimes(2);
		h.action.update({ ...h.options, identity: 'branch-B', busy: false });
		h.action.update({ ...h.options, identity: 'branch-B', busy: true });
		await tick();
		expect(h.focus).toHaveBeenCalledTimes(3);
		h.action.destroy();
	});

	it('keeps mount focus pending when an update does not request another focus', async () => {
		const h = harness();
		h.action.update({ ...h.options, busy: true });
		await tick();
		expect(h.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
		h.action.destroy();
	});

	it('cancels pending focus when disabled and focuses once when available again', async () => {
		const h = harness();
		h.action.update({ ...h.options, disabled: true });
		await tick();
		expect(h.focus).not.toHaveBeenCalled();
		h.action.update(h.options);
		h.action.update({ ...h.options, busy: true });
		await tick();
		expect(h.focus).toHaveBeenCalledTimes(1);
		h.action.destroy();
	});

	it('does not open a touch keyboard or focus after destroy', async () => {
		const touch = harness(false);
		await tick();
		expect(touch.focus).not.toHaveBeenCalled();
		touch.action.destroy();
		const gone = harness();
		gone.action.destroy();
		await tick();
		expect(gone.focus).not.toHaveBeenCalled();
	});

	it('does not steal focus from an open dialog', async () => {
		const h = harness();
		h.openDialog();
		await tick();
		expect(h.focus).not.toHaveBeenCalled();
		h.action.destroy();
	});
});
