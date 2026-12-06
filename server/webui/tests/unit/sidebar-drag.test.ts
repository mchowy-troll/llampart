import { afterEach, describe, expect, it, vi } from 'vitest';
import { sidebarDrag, type SidebarDragMode } from '$lib/actions/sidebar-drag';

class ElementStub extends EventTarget {
	parentElement = null;
	clientWidth = 500;
	clientHeight = 800;
	clientLeft = 0;
	clientTop = 0;
	scrollHeight = 800;
	scrollWidth = 500;
	interactive = false;
	captured = false;
	selectionRules = new Set<object>();
	ownerDocument = Object.assign(new EventTarget(), {
		defaultView: new EventTarget(),
		head: { append: (style: object) => this.selectionRules.add(style) },
		createElement: () => {
			const style = { textContent: '', remove: () => this.selectionRules.delete(style) };
			return style;
		},
		getSelection: () => ({ removeAllRanges: vi.fn() })
	});
	closest() {
		return this.interactive ? this : null;
	}
	getBoundingClientRect() {
		return { left: 0, top: 0 };
	}
	setPointerCapture() {
		this.captured = true;
	}
	hasPointerCapture() {
		return this.captured;
	}
	releasePointerCapture() {
		this.captured = false;
	}
}

function setup(mode: 'wide' | 'compact' = 'wide') {
	vi.stubGlobal('Element', ElementStub);
	const node = new ElementStub();
	const changes: SidebarDragMode[] = [];
	const close = vi.fn();
	const options = {
		enabled: true,
		getMode: () => mode,
		onModeChange: (next: SidebarDragMode) => {
			changes.push(next);
		},
		onClose: close
	};
	const action = sidebarDrag(node as unknown as HTMLElement, options);
	const dispatch = (type: string, x = 300, y = 100, extra = {}) => {
		const event = new Event(type, { cancelable: true });
		Object.assign(event, {
			clientX: x,
			clientY: y,
			pointerId: 1,
			pointerType: 'mouse',
			button: 0,
			buttons: 1,
			...extra
		});
		(type === 'pointerdown' || type === 'lostpointercapture'
			? node
			: node.ownerDocument.defaultView
		).dispatchEvent(event);
		return event;
	};
	return { node, options, action, changes, dispatch, close };
}

afterEach(() => vi.unstubAllGlobals());

describe('sidebar blank-space drag', () => {
	it('activates at 10px but commits only at 72px', () => {
		const { node, changes, dispatch, action } = setup();
		dispatch('pointerdown');
		dispatch('pointermove', 291);
		expect(node.captured).toBe(false);
		dispatch('pointermove', 290);
		expect(node.captured).toBe(true);
		dispatch('pointermove', 229);
		expect(changes).toEqual([]);
		dispatch('pointermove', 228);
		dispatch('pointermove', 225);
		expect(changes).toEqual(['compact']);
		action.destroy();
	});
	it.each(['wide', 'compact'] as const)('never hides from %s on a long horizontal move', (mode) => {
		const { changes, dispatch, close, action } = setup(mode);
		dispatch('pointerdown');
		dispatch('pointermove', 156);
		expect(changes).toEqual(mode === 'wide' ? ['compact'] : []);
		dispatch('pointermove', 0);
		expect(close).not.toHaveBeenCalled();
		action.destroy();
	});
	it('expands from compact and requires 88px to reverse', () => {
		const { changes, dispatch, action } = setup('compact');
		dispatch('pointerdown');
		dispatch('pointermove', 372);
		dispatch('pointermove', 285);
		expect(changes).toEqual(['wide']);
		dispatch('pointermove', 284);
		expect(changes).toEqual(['wide', 'compact']);
		dispatch('pointermove', 371);
		expect(changes).toEqual(['wide', 'compact']);
		action.destroy();
	});
	it('rejects vertical and non-dominant horizontal motion for the whole gesture', () => {
		const { changes, dispatch } = setup();
		dispatch('pointerdown');
		dispatch('pointermove', 310, 112);
		dispatch('pointermove', 100);
		expect(changes).toEqual([]);
	});
	it.each(['wide', 'compact'] as const)('closes %s once after 72px upwards', (mode) => {
		const { changes, close, dispatch, node, action } = setup(mode);
		dispatch('pointerdown');
		dispatch('pointermove', 300, 91);
		expect(node.captured).toBe(false);
		dispatch('pointermove', 300, 90);
		expect(node.captured).toBe(true);
		dispatch('pointermove', 300, 29);
		expect(close).not.toHaveBeenCalled();
		dispatch('pointermove', 300, 28);
		dispatch('pointermove', 300, 0);
		expect(close).toHaveBeenCalledOnce();
		expect(changes).toEqual([]);
		expect(node.captured).toBe(false);
		expect(node.selectionRules.size).toBe(0);
		action.destroy();
	});
	it('ignores a downward gesture even if it later moves upwards', () => {
		const { close, changes, dispatch, action } = setup();
		dispatch('pointerdown');
		dispatch('pointermove', 300, 112);
		dispatch('pointermove', 300, 0);
		expect(close).not.toHaveBeenCalled();
		expect(changes).toEqual([]);
		action.destroy();
	});
	it.each(['pointerup', 'pointercancel', 'lostpointercapture', 'blur', 'keydown'])(
		'cleans up on %s and permits a fresh gesture',
		(ending) => {
			const { changes, dispatch, node, action } = setup();
			dispatch('pointerdown');
			expect(node.selectionRules.size).toBe(0);
			dispatch('pointermove', 280);
			expect(node.selectionRules.size).toBe(1);
			const selection = new Event('selectstart', { cancelable: true });
			node.ownerDocument.dispatchEvent(selection);
			expect(selection.defaultPrevented).toBe(true);
			dispatch(ending, 300, 100, { key: 'Escape' });
			expect(node.captured).toBe(false);
			expect(node.selectionRules.size).toBe(0);
			const after = new Event('selectstart', { cancelable: true });
			node.ownerDocument.dispatchEvent(after);
			expect(after.defaultPrevented).toBe(false);
			dispatch('pointermove', 100);
			expect(changes).toEqual([]);
			dispatch('pointerdown');
			dispatch('pointermove', 228);
			expect(changes).toEqual(['compact']);
			action.destroy();
		}
	);
	it.each([{ pointerType: 'touch' }, { pointerType: 'pen' }, { button: 1 }, { button: 2 }])(
		'ignores unsupported input %j',
		(extra) => {
			const { changes, close, dispatch } = setup();
			dispatch('pointerdown', 300, 100, extra);
			dispatch('pointermove', 100);
			dispatch('pointermove', 300, 0);
			expect(changes).toEqual([]);
			expect(close).not.toHaveBeenCalled();
		}
	);
	it('does not change mode on ordinary clicks, interactive targets or scrollbars', () => {
		const { node, changes, close, dispatch } = setup();
		dispatch('pointerdown');
		dispatch('pointerup');
		node.interactive = true;
		dispatch('pointerdown');
		dispatch('pointermove', 100);
		dispatch('pointermove', 300, 0);
		node.interactive = false;
		node.scrollHeight = 1000;
		dispatch('pointerdown', 501);
		dispatch('pointermove', 100);
		expect(changes).toEqual([]);
		expect(close).not.toHaveBeenCalled();
	});
	it.each(['disabled', 'destroyed', 'released', 'failed'] as const)(
		'cleans up when %s',
		(ending) => {
			const { action, options, changes, dispatch, node } = setup();
			dispatch('pointerdown');
			dispatch('pointermove', 280);
			if (ending === 'disabled') action.update({ ...options, enabled: false });
			if (ending === 'destroyed') action.destroy();
			if (ending === 'released') dispatch('pointermove', 250, 100, { buttons: 0 });
			if (ending === 'failed') action.update({ ...options, onModeChange: () => false });
			dispatch('pointermove', 100);
			expect(changes).toEqual([]);
			expect(node.captured).toBe(false);
			expect(node.selectionRules.size).toBe(0);
			action.destroy();
		}
	);
	it('ignores other pointers during an active gesture', () => {
		const { changes, dispatch, action } = setup();
		dispatch('pointerdown');
		dispatch('pointerup', 300, 100, { pointerId: 2 });
		dispatch('pointermove', 100, 100, { pointerId: 2 });
		expect(changes).toEqual([]);
		dispatch('pointermove', 228);
		expect(changes).toEqual(['compact']);
		action.destroy();
	});
});
