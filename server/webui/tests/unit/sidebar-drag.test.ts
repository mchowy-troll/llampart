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
	ownerDocument = { defaultView: new EventTarget() };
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
	const options = {
		enabled: true,
		getMode: () => mode,
		onModeChange: (next: SidebarDragMode) => {
			changes.push(next);
		}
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
	return { node, options, action, changes, dispatch };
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
	it.each(['wide', 'compact'] as const)(
		'hides from %s, consuming both stages in one move',
		(mode) => {
			const { changes, dispatch, node } = setup(mode);
			dispatch('pointerdown');
			dispatch('pointermove', 156);
			expect(changes).toEqual(mode === 'wide' ? ['compact', 'hidden'] : ['hidden']);
			expect(node.captured).toBe(false);
			dispatch('pointermove', 600);
			expect(changes.at(-1)).toBe('hidden');
		}
	);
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
	it.each(['pointerup', 'pointercancel', 'lostpointercapture', 'blur'])(
		'cleans up on %s and permits a fresh gesture',
		(ending) => {
			const { changes, dispatch, node, action } = setup();
			dispatch('pointerdown');
			dispatch('pointermove', 280);
			dispatch(ending);
			expect(node.captured).toBe(false);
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
			const { changes, dispatch } = setup();
			dispatch('pointerdown', 300, 100, extra);
			dispatch('pointermove', 100);
			expect(changes).toEqual([]);
		}
	);
	it('does not change mode on ordinary clicks, interactive targets or scrollbars', () => {
		const { node, changes, dispatch } = setup();
		dispatch('pointerdown');
		dispatch('pointerup');
		node.interactive = true;
		dispatch('pointerdown');
		dispatch('pointermove', 100);
		node.interactive = false;
		node.scrollHeight = 1000;
		dispatch('pointerdown', 501);
		dispatch('pointermove', 100);
		expect(changes).toEqual([]);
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
