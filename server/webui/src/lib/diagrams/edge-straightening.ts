import { DIAGRAM_STRAIGHTEN } from './mermaid-presentation';

export interface Point {
	x: number;
	y: number;
}
export interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}
/** Only outlines whose crossing can be computed exactly; anything else keeps its ports. */
export type Outline =
	{ kind: 'rect'; box: Box; radius: number } | { kind: 'polygon'; points: Point[] };

export interface StraightenNode {
	id: string;
	box: Box;
	outline?: Outline;
	/** Never moved (unknown transform, unsupported attached edge). */
	frozen?: boolean;
}
export interface StraightenEdge {
	id: string;
	from: string;
	to: string;
	points: Point[];
	/** Never rewritten (path not reproducible from its points), still an obstacle. */
	frozen?: boolean;
}
export interface StraightenGraph {
	nodes: StraightenNode[];
	edges: StraightenEdge[];
	/** Group (cluster) frames: nodes stay inside, edges add no border crossings. */
	groups: Box[];
}
export interface StraightenOptions {
	columnTolerance: number;
	jogTolerance: number;
	clearance: number;
	portClearance: number;
}
/** Node translations and replacement polylines; unchanged items are absent. */
export interface StraightenPlan {
	nodes: Map<string, Point>;
	edges: Map<string, Point[]>;
}

const EPSILON = 0.01;
const AXIS_EPSILON = 0.5;
const same = (a: number, b: number) => Math.abs(a - b) < EPSILON;
const centerX = (box: Box) => box.x + box.width / 2;
const centerY = (box: Box) => box.y + box.height / 2;
const vertical = (a: Point, b: Point) => same(a.x, b.x);
const horizontal = (a: Point, b: Point) => same(a.y, b.y);
const clone = (points: Point[]) => points.map(({ x, y }) => ({ x, y }));
const stackedVertically = (a: Box, b: Box) =>
	a.y + a.height <= b.y + EPSILON || b.y + b.height <= a.y + EPSILON;
const stackedHorizontally = (a: Box, b: Box) =>
	a.x + a.width <= b.x + EPSILON || b.x + b.width <= a.x + EPSILON;
const contains = (outer: Box, inner: Box) =>
	inner.x >= outer.x - EPSILON &&
	inner.y >= outer.y - EPSILON &&
	inner.x + inner.width <= outer.x + outer.width + EPSILON &&
	inner.y + inner.height <= outer.y + outer.height + EPSILON;

function boxDistance(a: Box, b: Box) {
	const dx = Math.max(0, a.x - (b.x + b.width), b.x - (a.x + a.width));
	const dy = Math.max(0, a.y - (b.y + b.height), b.y - (a.y + a.height));
	return Math.hypot(dx, dy);
}

/** Boundary-exclusive Liang–Barsky test: does the segment enter the box interior? */
function segmentHitsBox(a: Point, b: Point, box: Box) {
	const inner = {
		x: box.x + EPSILON,
		y: box.y + EPSILON,
		width: box.width - EPSILON * 2,
		height: box.height - EPSILON * 2
	};
	let low = 0,
		high = 1;
	const dx = b.x - a.x,
		dy = b.y - a.y;
	for (const [p, q] of [
		[-dx, a.x - inner.x],
		[dx, inner.x + inner.width - a.x],
		[-dy, a.y - inner.y],
		[dy, inner.y + inner.height - a.y]
	]) {
		if (p === 0) {
			if (q < 0) return false;
		} else if (p < 0) low = Math.max(low, q / p);
		else high = Math.min(high, q / p);
		if (low > high) return false;
	}
	return true;
}

function pointSegmentDistance(p: Point, a: Point, b: Point) {
	const dx = b.x - a.x,
		dy = b.y - a.y;
	const length = dx * dx + dy * dy;
	const t = length ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length)) : 0;
	return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function segmentBoxDistance(a: Point, b: Point, box: Box) {
	if (segmentHitsBox(a, b, box)) return 0;
	const corners = [
		{ x: box.x, y: box.y },
		{ x: box.x + box.width, y: box.y },
		{ x: box.x + box.width, y: box.y + box.height },
		{ x: box.x, y: box.y + box.height }
	];
	const point = (p: Point) => boxDistance({ x: p.x, y: p.y, width: 0, height: 0 }, box);
	return Math.min(point(a), point(b), ...corners.map((c) => pointSegmentDistance(c, a, b)));
}

/** Proper crossing only: shared endpoints and touching ends do not count. */
function segmentsCross(a: Point, b: Point, c: Point, d: Point) {
	const ux = b.x - a.x,
		uy = b.y - a.y,
		vx = d.x - c.x,
		vy = d.y - c.y;
	const denominator = ux * vy - uy * vx;
	if (Math.abs(denominator) < 1e-9) return false;
	const t = ((c.x - a.x) * vy - (c.y - a.y) * vx) / denominator;
	const u = ((c.x - a.x) * uy - (c.y - a.y) * ux) / denominator;
	return t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6;
}

/** Length over which two axis-parallel segments run side by side closer than `gap`. */
function parallelClose(a: Point, b: Point, c: Point, d: Point, gap: number) {
	const overlap = (p: number, q: number, r: number, s: number) =>
		Math.max(
			0,
			Math.min(Math.max(p, q), Math.max(r, s)) - Math.max(Math.min(p, q), Math.min(r, s))
		);
	if (vertical(a, b) && vertical(c, d) && !horizontal(a, b) && !horizontal(c, d))
		return Math.abs(a.x - c.x) < gap ? overlap(a.y, b.y, c.y, d.y) : 0;
	if (horizontal(a, b) && horizontal(c, d) && !vertical(a, b) && !vertical(c, d))
		return Math.abs(a.y - c.y) < gap ? overlap(a.x, b.x, c.x, d.x) : 0;
	return 0;
}

/** Drop repeated points and interior points on a straight, same-direction run. */
export function simplifyPolyline(points: Point[]): Point[] {
	const unique = points.filter(
		(p, i) => i === 0 || !(same(p.x, points[i - 1].x) && same(p.y, points[i - 1].y))
	);
	const result: Point[] = [];
	for (const p of unique) {
		const a = result.at(-2),
			b = result.at(-1);
		if (
			a &&
			b &&
			((vertical(a, b) && vertical(b, p) && Math.sign(b.y - a.y) === Math.sign(p.y - b.y)) ||
				(horizontal(a, b) && horizontal(b, p) && Math.sign(b.x - a.x) === Math.sign(p.x - b.x)))
		)
			result[result.length - 1] = p;
		else result.push(p);
	}
	return result.map(({ x, y }) => ({ x, y }));
}

function samePolyline(a: Point[], b: Point[]) {
	const p = simplifyPolyline(a),
		q = simplifyPolyline(b);
	return (
		p.length === q.length && p.every((point, i) => same(point.x, q[i].x) && same(point.y, q[i].y))
	);
}

function nearestOnPolyline(points: Point[], p: Point): Point {
	let best = points[0],
		distance = Infinity;
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1],
			b = points[i];
		const dx = b.x - a.x,
			dy = b.y - a.y;
		const length = dx * dx + dy * dy;
		const t = length ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length)) : 0;
		const candidate = { x: a.x + t * dx, y: a.y + t * dy };
		const d = Math.hypot(candidate.x - p.x, candidate.y - p.y);
		if (d < distance) {
			distance = d;
			best = candidate;
		}
	}
	return best;
}

/** A label travels with the piece of its edge it sat on: the displacement of
 * that segment's nearest point, so its side and gap relative to the line stay. */
export function labelShift(before: Point[], after: Point[], center: Point): Point {
	const anchor = nearestOnPolyline(before, center);
	const moved = nearestOnPolyline(after, anchor);
	return { x: moved.x - anchor.x, y: moved.y - anchor.y };
}

/** Where a vertical line at `x` meets the outline, arriving from above (top side)
 * or from below (bottom side). Rect ports avoid rounded corners; diamonds and
 * other convex polygons use the exact slanted side. `undefined` if not certain. */
export function outlineCrossing(
	outline: Outline,
	x: number,
	fromAbove: boolean,
	margin = 0
): number | undefined {
	if (outline.kind === 'rect') {
		const { box, radius } = outline;
		if (x < box.x + radius + margin - EPSILON || x > box.x + box.width - radius - margin + EPSILON)
			return undefined;
		return fromAbove ? box.y : box.y + box.height;
	}
	const points = outline.points;
	if (points.length < 3) return undefined;
	const xs = points.map((p) => p.x);
	if (x < Math.min(...xs) + margin + EPSILON || x > Math.max(...xs) - margin - EPSILON)
		return undefined;
	const ys: number[] = [];
	for (let i = 0; i < points.length; i++) {
		const a = points[i],
			b = points[(i + 1) % points.length];
		if (same(a.x, b.x)) continue;
		const t = (x - a.x) / (b.x - a.x);
		if (t < -1e-9 || t > 1 + 1e-9) continue;
		ys.push(a.y + t * (b.y - a.y));
	}
	if (ys.length < 2) return undefined;
	return fromAbove ? Math.min(...ys) : Math.max(...ys);
}

/** Short transverse steps between two same-direction vertical runs: index of the
 * step's first point. The two neighbouring runs could be one straight line. */
export function findJogs(points: Point[], tolerance: number): number[] {
	const jogs: number[] = [];
	for (let i = 1; i + 2 < points.length; i++) {
		const [a, b, c, d] = [points[i - 1], points[i], points[i + 1], points[i + 2]];
		const length = Math.abs(c.x - b.x);
		if (!horizontal(b, c) || length < EPSILON || length >= tolerance) continue;
		if (!vertical(a, b) || !vertical(c, d) || same(a.y, b.y) || same(c.y, d.y)) continue;
		if (Math.sign(b.y - a.y) === Math.sign(d.y - c.y)) jogs.push(i);
	}
	return jogs;
}

/** Mirror `count` parallel ports around a shared axis at equal spacing. The
 * spacing is the narrower of the existing spans, so it fits both shapes. */
export function symmetricPorts(
	spans: number[],
	count: number,
	axis: number,
	minimumGap: number
): number[] | undefined {
	if (count < 2 || !spans.length) return undefined;
	const spacing = Math.min(...spans) / (count - 1);
	if (!(spacing >= minimumGap)) return undefined;
	return Array.from({ length: count }, (_, i) => axis + (i - (count - 1) / 2) * spacing);
}

interface Context {
	g: StraightenGraph;
	o: StraightenOptions;
	byId: Map<string, StraightenNode>;
	pinned: Set<string>;
	/** Edges sharing both nodes with another edge: their ports move only as a mirrored set. */
	bundled: Set<string>;
}
const portKey = (edge: StraightenEdge, atStart: boolean) => (atStart ? '<' : '>') + edge.id;

function portsFree(ctx: Context, nodeId: string, port: Point, exclude: Set<string>) {
	for (const edge of ctx.g.edges) {
		if (exclude.has(edge.id)) continue;
		const ends = [
			edge.from === nodeId ? edge.points[0] : undefined,
			edge.to === nodeId ? edge.points.at(-1) : undefined
		];
		for (const end of ends)
			if (end && Math.hypot(end.x - port.x, end.y - port.y) < ctx.o.portClearance) return false;
	}
	return true;
}

interface Cost {
	hits: number;
	crossings: number;
	close: number;
}
function cost(ctx: Context, edge: StraightenEdge, points: Point[], ignore: Set<string>): Cost {
	const result = { hits: 0, crossings: 0, close: 0 };
	const borders = ctx.g.groups.map((box) => {
		const corners = [
			{ x: box.x, y: box.y },
			{ x: box.x + box.width, y: box.y },
			{ x: box.x + box.width, y: box.y + box.height },
			{ x: box.x, y: box.y + box.height }
		];
		return [...corners, corners[0]];
	});
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1],
			b = points[i];
		for (const node of ctx.g.nodes)
			if (node.id !== edge.from && node.id !== edge.to && segmentHitsBox(a, b, node.box))
				result.hits++;
		for (const other of ctx.g.edges) {
			if (other.id === edge.id || ignore.has(other.id)) continue;
			for (let j = 1; j < other.points.length; j++) {
				const c = other.points[j - 1],
					d = other.points[j];
				if (segmentsCross(a, b, c, d)) result.crossings++;
				result.close += parallelClose(a, b, c, d, ctx.o.portClearance);
			}
		}
		for (const border of borders)
			for (let j = 1; j < border.length; j++)
				if (segmentsCross(a, b, border[j - 1], border[j])) result.crossings++;
	}
	return result;
}
const noWorse = (before: Cost, after: Cost) =>
	after.hits <= before.hits &&
	after.crossings <= before.crossings &&
	after.close <= before.close + EPSILON;

/** Re-dock a vertical terminal segment on its node's outline. */
function redock(points: Point[], atStart: boolean, outline: Outline | undefined, margin: number) {
	const n = points.length;
	const i = atStart ? 0 : n - 1,
		j = atStart ? 1 : n - 2;
	if (!outline || n < 2 || !vertical(points[i], points[j])) return false;
	const fromAbove = points[j].y < points[i].y;
	const y = outlineCrossing(outline, points[i].x, fromAbove, margin);
	if (y === undefined || (fromAbove ? y <= points[j].y + EPSILON : y >= points[j].y - EPSILON))
		return false;
	points[i] = { x: points[i].x, y };
	return true;
}

/** Carry the vertical (or horizontal) terminal runs with their moved nodes. */
function moveEnds(points: Point[], startShift: number, endShift: number, followStart = true) {
	const p = clone(points);
	const n = p.length;
	if (n < 2) return undefined;
	if (p.every((point) => same(point.x, p[0].x)) && startShift && endShift) {
		// One straight line between two moved nodes: it follows the node whose
		// axis it already shares, and the other end docks again on its outline.
		const dx = followStart ? startShift : endShift;
		for (const point of p) point.x += dx;
		return {
			points: p,
			redock: [!same(dx, startShift), !same(dx, endShift)] as const
		};
	}
	const shift: (number | undefined)[] = new Array(n).fill(undefined);
	const set = (i: number, dx: number) => {
		if (shift[i] !== undefined && !same(shift[i]!, dx)) return false;
		shift[i] = dx;
		return true;
	};
	for (const [index, step, dx] of [
		[0, 1, startShift],
		[n - 1, -1, endShift]
	] as const) {
		if (!dx) continue;
		const run = [index];
		for (let i = index + step; i >= 0 && i < n && same(p[i].x, p[index].x); i += step) run.push(i);
		if (run.length >= 2) {
			for (const i of run) if (!set(i, dx)) return undefined;
		} else if (horizontal(p[index], p[index + step])) {
			if (!set(index, dx)) return undefined;
		} else return undefined;
	}
	p.forEach((point, i) => (point.x += shift[i] ?? 0));
	return {
		points: p,
		redock: [!same(shift[0] ?? 0, startShift), !same(shift[n - 1] ?? 0, endShift)] as const
	};
}

const shiftOutline = (outline: Outline | undefined, dx: number): Outline | undefined =>
	!outline
		? undefined
		: outline.kind === 'rect'
			? { ...outline, box: { ...outline.box, x: outline.box.x + dx } }
			: { kind: 'polygon', points: outline.points.map((p) => ({ x: p.x + dx, y: p.y })) };

/** 1. Nodes chained one above another whose centres differ by a few pixels share
 * the axis of the node nearest the start. Whole columns move or none does. */
function alignColumns(ctx: Context) {
	const { g, o, byId } = ctx;
	const parent = new Map(g.nodes.map((node) => [node.id, node.id]));
	const find = (id: string): string => {
		while (parent.get(id) !== id) id = parent.get(id)!;
		return id;
	};
	for (const edge of g.edges) {
		const a = byId.get(edge.from),
			b = byId.get(edge.to);
		if (!a || !b || a === b || !stackedVertically(a.box, b.box)) continue;
		if (Math.abs(centerX(a.box) - centerX(b.box)) > o.columnTolerance) continue;
		parent.set(find(a.id), find(b.id));
	}
	const columns = new Map<string, StraightenNode[]>();
	for (const node of g.nodes) {
		const root = find(node.id);
		columns.set(root, [...(columns.get(root) ?? []), node]);
	}
	for (const column of columns.values()) {
		if (column.length < 2 || column.some((node) => node.frozen)) continue;
		const xs = column.map((node) => centerX(node.box));
		const spread = Math.max(...xs) - Math.min(...xs);
		if (spread < EPSILON || spread > o.columnTolerance) continue;
		const anchor = column.reduce((top, node) => (node.box.y < top.box.y - EPSILON ? node : top));
		const axis = centerX(anchor.box);
		const shifts = new Map(
			column
				.map((node) => [node.id, axis - centerX(node.box)] as const)
				.filter(([, dx]) => Math.abs(dx) >= EPSILON)
		);
		shiftColumn(ctx, shifts);
	}
}

function shiftColumn(ctx: Context, shifts: Map<string, number>) {
	const { g, o, byId } = ctx;
	const moved = (node: StraightenNode) => {
		const dx = shifts.get(node.id) ?? 0;
		return dx ? { ...node.box, x: node.box.x + dx } : node.box;
	};
	const blocks = (before: number, after: number) => after < before - EPSILON && after < o.clearance;
	for (const id of shifts.keys()) {
		const node = byId.get(id)!;
		const box = moved(node);
		for (const group of g.groups) if (contains(group, node.box) && !contains(group, box)) return;
		for (const other of g.nodes)
			if (
				other !== node &&
				blocks(boxDistance(node.box, other.box), boxDistance(box, moved(other)))
			)
				return;
		for (const edge of g.edges) {
			if (shifts.has(edge.from) || shifts.has(edge.to)) continue;
			for (let i = 1; i < edge.points.length; i++) {
				const [a, b] = [edge.points[i - 1], edge.points[i]];
				if (blocks(segmentBoxDistance(a, b, node.box), segmentBoxDistance(a, b, box))) return;
			}
		}
	}
	const updates = new Map<string, Point[]>();
	for (const edge of g.edges) {
		const startShift = shifts.get(edge.from) ?? 0,
			endShift = shifts.get(edge.to) ?? 0;
		if (!startShift && !endShift) continue;
		if (edge.frozen) return;
		const from = byId.get(edge.from)!,
			to = byId.get(edge.to)!;
		const offAxis = (node: StraightenNode, p: Point) => Math.abs(p.x - centerX(node.box));
		const points = simplifyPolyline(edge.points);
		const result = moveEnds(
			points,
			startShift,
			endShift,
			offAxis(from, points[0]) <= offAxis(to, points.at(-1)!)
		);
		if (!result) return;
		for (const atStart of [true, false]) {
			if (!result.redock[atStart ? 0 : 1]) continue;
			const node = byId.get(atStart ? edge.from : edge.to)!;
			if (ctx.pinned.has(portKey(edge, atStart))) return;
			const outline = shiftOutline(node.outline, shifts.get(node.id) ?? 0);
			if (!redock(result.points, atStart, outline, o.portClearance / 2)) return;
		}
		updates.set(edge.id, simplifyPolyline(result.points));
	}
	for (const [id, dx] of shifts) {
		const node = byId.get(id)!;
		node.box = moved(node);
		node.outline = shiftOutline(node.outline, dx);
	}
	for (const edge of g.edges) edge.points = updates.get(edge.id) ?? edge.points;
}

const monotone = (points: Point[], down: boolean) =>
	points.every(
		(p, i) =>
			i === 0 || (down ? p.y >= points[i - 1].y - EPSILON : p.y <= points[i - 1].y + EPSILON)
	);

/** Both terminal runs vertical, docked on the sides that face each other. */
function facingRun(edge: StraightenEdge, upper: StraightenNode, lower: StraightenNode) {
	const p = edge.points;
	const down = edge.from === upper.id;
	const top = down ? p[0] : p.at(-1)!,
		bottom = down ? p.at(-1)! : p[0];
	return (
		p.length >= 2 &&
		monotone(p, down) &&
		vertical(p[0], p[1]) &&
		vertical(p.at(-1)!, p.at(-2)!) &&
		top.y >= centerY(upper.box) &&
		bottom.y <= centerY(lower.box)
	);
}

function straightLine(
	edge: StraightenEdge,
	upper: StraightenNode,
	lower: StraightenNode,
	x: number,
	margin: number
) {
	const top = outlineCrossing(upper.outline!, x, false, margin);
	const bottom = outlineCrossing(lower.outline!, x, true, margin);
	if (top === undefined || bottom === undefined || bottom <= top) return undefined;
	const line = [
		{ x, y: top },
		{ x, y: bottom }
	];
	return edge.from === upper.id ? line : line.reverse();
}

function verticalPair(ctx: Context, edge: StraightenEdge) {
	const a = ctx.byId.get(edge.from),
		b = ctx.byId.get(edge.to);
	if (!a || !b || a === b || !a.outline || !b.outline || !stackedVertically(a.box, b.box))
		return undefined;
	return a.box.y < b.box.y ? ([a, b] as const) : ([b, a] as const);
}

/** 2. Two or more edges running between the same two nodes become straight,
 * mirrored around the shared axis at equal spacing. */
function mirrorPairs(ctx: Context) {
	const { g, o } = ctx;
	const bundles = new Map<string, StraightenEdge[]>();
	for (const edge of g.edges) {
		if (edge.frozen || edge.from === edge.to) continue;
		const key = [edge.from, edge.to].sort().join('\n');
		bundles.set(key, [...(bundles.get(key) ?? []), edge]);
	}
	for (const bundle of bundles.values()) {
		if (bundle.length < 2) continue;
		const nodes = verticalPair(ctx, bundle[0]);
		if (!nodes) continue;
		const [upper, lower] = nodes;
		if (Math.abs(centerX(upper.box) - centerX(lower.box)) > AXIS_EPSILON) continue;
		const ids = new Set(bundle.map((edge) => edge.id));
		const left = Math.max(upper.box.x, lower.box.x),
			right = Math.min(upper.box.x + upper.box.width, lower.box.x + lower.box.width);
		const parallel = bundle.every(
			(edge) =>
				facingRun(edge, upper, lower) &&
				edge.points.every((p) => p.x >= left - EPSILON && p.x <= right + EPSILON) &&
				!ctx.pinned.has(portKey(edge, true)) &&
				!ctx.pinned.has(portKey(edge, false))
		);
		if (!parallel) continue;
		const port = (edge: StraightenEdge, node: StraightenNode) =>
			(edge.from === node.id ? edge.points[0] : edge.points.at(-1)!).x;
		const span = (node: StraightenNode) => {
			const xs = bundle.map((edge) => port(edge, node));
			return Math.max(...xs) - Math.min(...xs);
		};
		const axis = (centerX(upper.box) + centerX(lower.box)) / 2;
		const xs = symmetricPorts([span(upper), span(lower)], bundle.length, axis, o.portClearance);
		if (!xs) continue;
		const mean = (edge: StraightenEdge) =>
			edge.points.reduce((sum, p) => sum + p.x, 0) / edge.points.length;
		const ordered = [...bundle].sort((m, n) => mean(m) - mean(n) || (m.id < n.id ? -1 : 1));
		const next = new Map<string, Point[]>();
		for (const [i, edge] of ordered.entries()) {
			const line = straightLine(edge, upper, lower, xs[i], o.portClearance / 2);
			if (
				!line ||
				!portsFree(ctx, edge.from, line[0], ids) ||
				!portsFree(ctx, edge.to, line[1], ids) ||
				!noWorse(cost(ctx, edge, edge.points, ids), cost(ctx, edge, line, ids))
			)
				break;
			next.set(edge.id, line);
		}
		if (next.size !== bundle.length) continue;
		for (const edge of bundle) edge.points = next.get(edge.id)!;
	}
}

/** 3. A single bent edge between two stacked nodes becomes one straight line when
 * a line fits through the middle of both shapes without new conflicts. */
function straightenSingles(ctx: Context) {
	const { g, o } = ctx;
	for (const edge of g.edges) {
		if (edge.frozen || ctx.bundled.has(edge.id)) continue;
		const p = simplifyPolyline(edge.points);
		if (p.length <= 2) continue;
		const nodes = verticalPair(ctx, edge);
		if (!nodes) continue;
		const [upper, lower] = nodes;
		if (!facingRun({ ...edge, points: p }, upper, lower)) continue;
		const central = (node: StraightenNode, x: number) =>
			Math.abs(x - centerX(node.box)) <= node.box.width / 2 - o.clearance;
		const start = p[0].x,
			end = p.at(-1)!.x;
		const self = new Set([edge.id]);
		const before = cost(ctx, edge, p, self);
		for (const x of [start, end, (start + end) / 2]) {
			if (!central(upper, x) || !central(lower, x)) continue;
			if (!same(x, start) && ctx.pinned.has(portKey(edge, true))) continue;
			if (!same(x, end) && ctx.pinned.has(portKey(edge, false))) continue;
			const line = straightLine(edge, upper, lower, x, o.portClearance / 2);
			if (!line) continue;
			if (!same(x, start) && !portsFree(ctx, edge.from, line[0], self)) continue;
			if (!same(x, end) && !portsFree(ctx, edge.to, line[1], self)) continue;
			if (!noWorse(before, cost(ctx, edge, line, self))) continue;
			edge.points = line;
			break;
		}
	}
}

/** Remove one jog by sliding the run on one side of it onto the other side's line. */
function collapseJog(
	ctx: Context,
	edge: StraightenEdge,
	p: Point[],
	index: number,
	after: boolean
) {
	const q = clone(p);
	const dx = q[index + 1].x - q[index].x;
	const first = after ? index + 1 : index;
	const step = after ? 1 : -1;
	const run: number[] = [];
	for (let i = first; i >= 0 && i < q.length && same(q[i].x, q[first].x); i += step) run.push(i);
	for (const i of run) q[i].x += after ? -dx : dx;
	const last = run.at(-1)!;
	if (last === 0 || last === q.length - 1) {
		const atStart = last === 0;
		const node = ctx.byId.get(atStart ? edge.from : edge.to);
		if (!node || ctx.bundled.has(edge.id) || ctx.pinned.has(portKey(edge, atStart)))
			return undefined;
		if (!redock(q, atStart, node.outline, ctx.o.portClearance / 2)) return undefined;
		if (!portsFree(ctx, node.id, q[last], new Set([edge.id]))) return undefined;
	}
	const next = simplifyPolyline(q);
	const self = new Set([edge.id]);
	return noWorse(cost(ctx, edge, p, self), cost(ctx, edge, next, self)) ? next : undefined;
}

/** 4. Any remaining short step anywhere along an edge. */
function removeJogs(ctx: Context) {
	for (const edge of ctx.g.edges) {
		if (edge.frozen) continue;
		for (let guard = 0; guard < 8; guard++) {
			const p = simplifyPolyline(edge.points);
			let next: Point[] | undefined;
			for (const index of findJogs(p, ctx.o.jogTolerance)) {
				// Move the run on the shorter side: nearer an end, fewer ports touched.
				const preferAfter = index + 1 > (p.length - 1) / 2;
				next =
					collapseJog(ctx, edge, p, index, preferAfter) ??
					collapseJog(ctx, edge, p, index, !preferAfter);
				if (next) break;
			}
			if (!next) break;
			edge.points = next;
		}
	}
}

const flip = (p: Point): Point => ({ x: p.y, y: p.x });
const flipBox = (box: Box): Box => ({ x: box.y, y: box.x, width: box.height, height: box.width });
function transpose(g: StraightenGraph): StraightenGraph {
	return {
		groups: g.groups.map(flipBox),
		nodes: g.nodes.map((node) => ({
			...node,
			box: flipBox(node.box),
			outline: !node.outline
				? undefined
				: node.outline.kind === 'rect'
					? { ...node.outline, box: flipBox(node.outline.box) }
					: { kind: 'polygon', points: node.outline.points.map(flip) }
		})),
		edges: g.edges.map((edge) => ({ ...edge, points: edge.points.map(flip) }))
	};
}

function context(g: StraightenGraph, o: StraightenOptions, pinned: Set<string>): Context {
	const pairs = new Map<string, number>();
	const key = (edge: StraightenEdge) => [edge.from, edge.to].sort().join('\n');
	for (const edge of g.edges) pairs.set(key(edge), (pairs.get(key(edge)) ?? 0) + 1);
	return {
		g,
		o,
		pinned,
		byId: new Map(g.nodes.map((node) => [node.id, node])),
		bundled: new Set(g.edges.filter((edge) => pairs.get(key(edge))! > 1).map((edge) => edge.id))
	};
}

/** Pure post-layout plan. Reads nothing but the given geometry; a diagram with
 * aligned columns and no avoidable bends yields an empty plan. */
export function straightenPlan(
	graph: StraightenGraph,
	options: StraightenOptions = DIAGRAM_STRAIGHTEN
): StraightenPlan {
	const original = new Map(graph.nodes.map((node) => [node.id, node]));
	let g: StraightenGraph = {
		groups: graph.groups.map((box) => ({ ...box })),
		nodes: graph.nodes.map((node) => ({ ...node, box: { ...node.box } })),
		edges: graph.edges.map((edge) => ({ ...edge, points: clone(edge.points) }))
	};
	const byId = new Map(g.nodes.map((node) => [node.id, node]));
	for (const edge of g.edges) {
		const from = byId.get(edge.from),
			to = byId.get(edge.to);
		if (edge.frozen || !from || !to || edge.points.length < 2) {
			edge.frozen = true;
			if (from) from.frozen = true;
			if (to) to.frozen = true;
		}
	}
	// Shared (merged) ports keep their single arrowhead: never separate them.
	const pinned = new Set<string>();
	const ends = g.edges.flatMap((edge) => [
		{ key: portKey(edge, true), node: edge.from, p: edge.points[0] },
		{ key: portKey(edge, false), node: edge.to, p: edge.points.at(-1)! }
	]);
	for (const a of ends)
		for (const b of ends)
			if (
				a.key.slice(1) !== b.key.slice(1) &&
				a.node === b.node &&
				Math.hypot(a.p.x - b.p.x, a.p.y - b.p.y) < AXIS_EPSILON
			)
				pinned.add(a.key);
	let verticalEdges = 0,
		horizontalEdges = 0;
	for (const edge of g.edges) {
		const a = byId.get(edge.from),
			b = byId.get(edge.to);
		if (!a || !b || a === b) continue;
		if (stackedVertically(a.box, b.box)) verticalEdges++;
		else if (stackedHorizontally(a.box, b.box)) horizontalEdges++;
	}
	const rotated = horizontalEdges > verticalEdges;
	if (rotated) g = transpose(g);
	const main = context(g, options, pinned);
	alignColumns(main);
	mirrorPairs(main);
	straightenSingles(main);
	removeJogs(main);
	// Edges that run across the main direction can have their own short steps.
	g = transpose(g);
	removeJogs(context(g, options, pinned));
	if (!rotated) g = transpose(g);
	const plan: StraightenPlan = { nodes: new Map(), edges: new Map() };
	for (const node of g.nodes) {
		const before = original.get(node.id)!.box;
		const dx = node.box.x - before.x,
			dy = node.box.y - before.y;
		if (!same(dx, 0) || !same(dy, 0)) plan.nodes.set(node.id, { x: dx, y: dy });
	}
	for (const [i, edge] of g.edges.entries())
		if (!samePolyline(graph.edges[i].points, edge.points))
			plan.edges.set(edge.id, simplifyPolyline(edge.points));
	return plan;
}

/** Mermaid's own rounded-corner path (pinned engine 12.3, `generateRoundedPath`
 * with marker pull-back). Rewritten edges keep the native corner style. */
const MERMAID_CORNER_RADIUS = 5;
function markerOffsets(points: Point[], start: number, end: number): Point[] {
	const out = clone(points);
	const n = points.length;
	if (n >= 2 && start) {
		const angle = Math.atan2(points[1].y - points[0].y, points[1].x - points[0].x);
		const offsetX = start * Math.cos(angle),
			offsetY = start * Math.sin(angle);
		out[0].x = points[0].x + offsetX;
		out[0].y = points[0].y + offsetY;
	}
	if (n >= 2 && end) {
		const angle = Math.atan2(points[n - 1].y - points[n - 2].y, points[n - 1].x - points[n - 2].x);
		const offsetX = end * Math.cos(angle),
			offsetY = end * Math.sin(angle);
		out[n - 1].x = points[n - 1].x - offsetX;
		out[n - 1].y = points[n - 1].y - offsetY;
	}
	return out;
}
export function roundedEdgePath(points: Point[], start = 0, end = 0): string {
	const p = markerOffsets(points, start, end);
	let path = '';
	for (let i = 0; i < p.length; i++) {
		const current = p[i],
			previous = p[i - 1],
			next = p[i + 1];
		if (i === 0) path += `M${current.x},${current.y}`;
		else if (i === p.length - 1) path += `L${current.x},${current.y}`;
		else {
			const dx1 = current.x - previous.x,
				dy1 = current.y - previous.y,
				dx2 = next.x - current.x,
				dy2 = next.y - current.y;
			const length1 = Math.hypot(dx1, dy1),
				length2 = Math.hypot(dx2, dy2);
			if (length1 < 1e-5 || length2 < 1e-5) {
				path += `L${current.x},${current.y}`;
				continue;
			}
			const nx1 = dx1 / length1,
				ny1 = dy1 / length1,
				nx2 = dx2 / length2,
				ny2 = dy2 / length2;
			const angle = Math.acos(Math.max(-1, Math.min(1, nx1 * nx2 + ny1 * ny2)));
			if (angle < 1e-5 || Math.abs(Math.PI - angle) < 1e-5) {
				path += `L${current.x},${current.y}`;
				continue;
			}
			const cut = Math.min(MERMAID_CORNER_RADIUS / Math.sin(angle / 2), length1 / 2, length2 / 2);
			path += `L${current.x - nx1 * cut},${current.y - ny1 * cut}`;
			path += `Q${current.x},${current.y} ${current.x + nx2 * cut},${current.y + ny2 * cut}`;
		}
	}
	return path;
}

const NUMBER = String.raw`(-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)`;
const TRANSLATE = new RegExp(
	String.raw`^\s*translate\(\s*${NUMBER}\s*[, ]\s*${NUMBER}\s*\)\s*$`,
	'i'
);

/** Straighten flowchart / state edges on the hidden render host, before arrow
 * presentation, label spacing and the viewBox margin. All geometry is read
 * first; the pure plan is then written in one pass. */
export function straightenDiagramEdges(
	svg: SVGSVGElement,
	options: StraightenOptions = DIAGRAM_STRAIGHTEN
) {
	const screen = svg.getScreenCTM();
	if (!screen) return;
	const inverse = screen.inverse();
	const offsetOf = (element: SVGGraphicsElement): Point | undefined => {
		const matrix = element.getScreenCTM();
		if (!matrix) return undefined;
		const m = inverse.multiply(matrix);
		if ([m.a - 1, m.b, m.c, m.d - 1].some((value) => Math.abs(value) > 1e-6)) return undefined;
		return { x: m.e, y: m.f };
	};
	const nodeElements = new Map<string, { element: SVGGElement; at: Point }>();
	const nodes: StraightenNode[] = [];
	for (const element of svg.querySelectorAll<SVGGElement>('g.node[data-visual-node]')) {
		const id = element.dataset.visualNode!;
		const offset = offsetOf(element);
		const bounds = element.getBBox();
		if (!offset || nodeElements.has(id)) {
			nodes.push({ id, frozen: true, box: { x: 0, y: 0, width: 0, height: 0 } });
			continue;
		}
		const translate = TRANSLATE.exec(element.getAttribute('transform') || '');
		const shape = element.querySelector<SVGGraphicsElement>(':scope > [data-visual-fill]');
		const shapeAt = shape && offsetOf(shape);
		let outline: Outline | undefined;
		if (shape instanceof SVGRectElement && shapeAt) {
			const b = shape.getBBox();
			const radius = Math.max(
				shape.rx.baseVal.value,
				parseFloat(getComputedStyle(shape).getPropertyValue('rx')) || 0
			);
			outline = {
				kind: 'rect',
				radius,
				box: { x: b.x + shapeAt.x, y: b.y + shapeAt.y, width: b.width, height: b.height }
			};
		} else if (shape instanceof SVGPolygonElement && shapeAt) {
			outline = {
				kind: 'polygon',
				points: [...shape.points].map((p) => ({ x: p.x + shapeAt.x, y: p.y + shapeAt.y }))
			};
		}
		const box =
			outline?.kind === 'rect'
				? outline.box
				: outline
					? (() => {
							const xs = outline.points.map((p) => p.x),
								ys = outline.points.map((p) => p.y);
							const x = Math.min(...xs),
								y = Math.min(...ys);
							return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
						})()
					: {
							x: bounds.x + offset.x,
							y: bounds.y + offset.y,
							width: bounds.width,
							height: bounds.height
						};
		nodeElements.set(id, {
			element,
			at: translate ? { x: +translate[1], y: +translate[2] } : offset
		});
		nodes.push({ id, box, outline, frozen: !translate });
	}
	const paths: { element: SVGPathElement; at: Point; start: number; end: number }[] = [];
	const edges: StraightenEdge[] = [];
	for (const element of svg.querySelectorAll<SVGPathElement>('path[data-id][data-points]')) {
		const id = element.getAttribute('data-id')!;
		const at = offsetOf(element);
		let local: Point[] = [];
		try {
			const parsed: unknown = JSON.parse(atob(element.getAttribute('data-points') || ''));
			if (Array.isArray(parsed))
				local = parsed.map((p: { x: unknown; y: unknown }) => ({
					x: Number(p?.x),
					y: Number(p?.y)
				}));
		} catch {
			local = [];
		}
		const d = element.getAttribute('d') || '';
		const first = new RegExp(String.raw`^M${NUMBER},${NUMBER}`).exec(d);
		const last = new RegExp(String.raw`L${NUMBER},${NUMBER}$`).exec(d);
		let start = 0,
			end = 0,
			frozen = !at || local.length < 2 || local.some((p) => !Number.isFinite(p.x + p.y));
		if (!frozen && first && last) {
			const round = (value: number) => Math.round(value * 1e6) / 1e6;
			start = round(Math.hypot(+first[1] - local[0].x, +first[2] - local[0].y));
			end = round(Math.hypot(+last[1] - local.at(-1)!.x, +last[2] - local.at(-1)!.y));
			// Only paths this module can reproduce exactly (native rounded curve,
			// no line jumps, no dash bookkeeping) may ever be rewritten.
			frozen =
				roundedEdgePath(local, start, end) !== d ||
				/stroke-dasharray/.test(element.getAttribute('style') || '');
		} else frozen = true;
		const offset = at ?? { x: 0, y: 0 };
		paths.push({ element, at: offset, start, end });
		edges.push({
			id,
			from: element.dataset.visualFrom ?? '',
			to: element.dataset.visualTo ?? '',
			frozen,
			points: local.map((p) => ({ x: p.x + offset.x, y: p.y + offset.y }))
		});
	}
	const groups: Box[] = [];
	for (const rect of svg.querySelectorAll<SVGRectElement>(
		'g.cluster > rect,.statediagram-cluster rect.outer'
	)) {
		const at = offsetOf(rect);
		const b = rect.getBBox();
		if (at) groups.push({ x: b.x + at.x, y: b.y + at.y, width: b.width, height: b.height });
	}
	const labels = [...svg.querySelectorAll<SVGGElement>('g.edgeLabel')].flatMap((element) => {
		const id = element.querySelector('[data-id]')?.getAttribute('data-id');
		const at = offsetOf(element);
		return id && at ? [{ element, id, at }] : [];
	});
	const plan = straightenPlan({ nodes, edges, groups }, options);
	if (!plan.nodes.size && !plan.edges.size) return;
	// Writes only, after every read above.
	for (const [id, shift] of plan.nodes) {
		const node = nodeElements.get(id);
		if (node)
			node.element.setAttribute(
				'transform',
				`translate(${node.at.x + shift.x}, ${node.at.y + shift.y})`
			);
	}
	for (const [i, edge] of edges.entries()) {
		const points = plan.edges.get(edge.id);
		if (!points) continue;
		const { element, at, start, end } = paths[i];
		const local = points.map((p) => ({ x: p.x - at.x, y: p.y - at.y }));
		element.setAttribute('data-points', btoa(JSON.stringify(local)));
		element.setAttribute('d', roundedEdgePath(local, start, end));
		for (const label of labels) {
			if (label.id !== edge.id) continue;
			const shift = labelShift(edge.points, points, label.at);
			if (same(shift.x, 0) && same(shift.y, 0)) continue;
			label.element.setAttribute(
				'transform',
				`translate(${shift.x},${shift.y}) ${label.element.getAttribute('transform') || ''}`
			);
		}
	}
}
