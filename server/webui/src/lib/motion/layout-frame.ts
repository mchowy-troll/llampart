type Measure = () => (() => void) | void;
interface Frame {
	jobs: Map<object, Measure>;
	id: number;
}
const frames = new WeakMap<Window, Frame>();
const held = new WeakMap<HTMLElement, Map<object, () => void>>();

/** Entry can postpone footer geometry while its single opacity layer is fading. */
export function holdLayout(root: HTMLElement, hold: boolean) {
	if (hold) {
		if (!held.has(root)) held.set(root, new Map());
		return;
	}
	const waiting = held.get(root);
	held.delete(root);
	for (const resume of waiting?.values() ?? []) resume();
}

function heldScope(node: HTMLElement) {
	for (let parent: HTMLElement | null = node; parent; parent = parent.parentElement) {
		const waiting = held.get(parent);
		if (waiting) return waiting;
	}
}

/** One read phase followed by one write phase for all layout owners in a window.
 * Work requested during a flush belongs to the next frame. */
export function scheduleLayout(node: HTMLElement, owner: object, measure: Measure, defer = false) {
	const view = node.ownerDocument.defaultView;
	if (!view) return () => {};
	let waiting: Map<object, () => void> | undefined;
	let cancelled = false;
	let cancelResumed = () => {};
	let frame = frames.get(view);
	if (!frame) {
		frame = { jobs: new Map(), id: 0 };
		frames.set(view, frame);
	}
	const batch = frame;
	batch.jobs.set(owner, () => {
		if (cancelled) return;
		waiting = defer ? heldScope(node) : undefined;
		if (waiting) {
			waiting.set(owner, () => {
				if (!cancelled) cancelResumed = scheduleLayout(node, owner, measure, defer);
			});
			return;
		}
		return measure();
	});
	if (!batch.id)
		batch.id = view.requestAnimationFrame(() => {
			batch.id = 0;
			const jobs = [...batch.jobs.values()];
			batch.jobs.clear();
			const writes = jobs.map((read) => read());
			for (const write of writes) if (write) write();
		});
	return () => {
		cancelled = true;
		cancelResumed();
		waiting?.delete(owner);
		batch.jobs.delete(owner);
		if (!batch.jobs.size && batch.id) {
			view.cancelAnimationFrame(batch.id);
			batch.id = 0;
		}
	};
}
