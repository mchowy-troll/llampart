import { describe, expect, it } from 'vitest';
import {
	findJogs,
	labelShift,
	outlineCrossing,
	roundedEdgePath,
	straightenPlan,
	symmetricPorts,
	type Outline,
	type Point,
	type StraightenGraph,
	type StraightenNode
} from '$lib/diagrams/edge-straightening';
import { DIAGRAM_STRAIGHTEN } from '$lib/diagrams/mermaid-presentation';

const rect = (id: string, cx: number, y: number, width = 196, height = 55): StraightenNode => {
	const box = { x: cx - width / 2, y, width, height };
	return { id, box, outline: { kind: 'rect', box, radius: 8 } };
};
const diamond = (id: string, cx: number, cy: number, half = 87.5): StraightenNode => ({
	id,
	box: { x: cx - half, y: cy - half, width: half * 2, height: half * 2 },
	outline: {
		kind: 'polygon',
		points: [
			{ x: cx, y: cy - half },
			{ x: cx + half, y: cy },
			{ x: cx, y: cy + half },
			{ x: cx - half, y: cy }
		]
	}
});
const flip = ({ x, y }: Point) => ({ x: y, y: x });
const transposed = (graph: StraightenGraph): StraightenGraph => ({
	groups: graph.groups,
	nodes: graph.nodes.map((node) => ({
		...node,
		box: { x: node.box.y, y: node.box.x, width: node.box.height, height: node.box.width },
		outline:
			node.outline?.kind === 'polygon'
				? { kind: 'polygon', points: node.outline.points.map(flip) }
				: node.outline && {
						...node.outline,
						box: {
							x: node.outline.box.y,
							y: node.outline.box.x,
							width: node.outline.box.height,
							height: node.outline.box.width
						}
					}
	})),
	edges: graph.edges.map((edge) => ({ ...edge, points: edge.points.map(flip) }))
});

/** The reported loop: diamond and end 6 px off the Start/Process axis, ports
 * ±58 px on the process and about ±51 px on the diamond, a 13 px step on "Nie". */
function reportedLoop(): StraightenGraph {
	return {
		groups: [],
		nodes: [rect('S', 795, 0), rect('P', 795, 95), diamond('D', 789, 300), rect('E', 789, 480)],
		edges: [
			{
				id: 'sp',
				from: 'S',
				to: 'P',
				points: [
					{ x: 795, y: 55 },
					{ x: 795, y: 95 }
				]
			},
			{
				id: 'pd',
				from: 'P',
				to: 'D',
				points: [
					{ x: 737, y: 150 },
					{ x: 737, y: 264.5 }
				]
			},
			{
				id: 'de',
				from: 'D',
				to: 'E',
				points: [
					{ x: 789, y: 387.5 },
					{ x: 789, y: 480 }
				]
			},
			{
				id: 'dp',
				from: 'D',
				to: 'P',
				points: [
					{ x: 840, y: 263.5 },
					{ x: 840, y: 170 },
					{ x: 853, y: 170 },
					{ x: 853, y: 150 }
				]
			}
		]
	};
}

describe('edge straightening geometry', () => {
	it('detects short steps between same-direction runs only', () => {
		const step = [
			{ x: 0, y: 0 },
			{ x: 0, y: 50 },
			{ x: 7, y: 50 },
			{ x: 7, y: 100 }
		];
		expect(findJogs(step, 16)).toEqual([1]);
		expect(
			findJogs(
				step.map((p) => ({ x: p.x * 3, y: p.y })),
				16
			)
		).toEqual([]);
		const uTurn = [
			{ x: 0, y: 0 },
			{ x: 0, y: 50 },
			{ x: 7, y: 50 },
			{ x: 7, y: 0 }
		];
		expect(findJogs(uTurn, 16)).toEqual([]);
	});

	it('docks vertical and horizontal lines on the slanted sides of a diamond', () => {
		const shape = diamond('D', 100, 300).outline!;
		expect(outlineCrossing(shape, 100, true)).toBeCloseTo(212.5);
		expect(outlineCrossing(shape, 49, true)).toBeCloseTo(263.5);
		expect(outlineCrossing(shape, 151, false)).toBeCloseTo(336.5);
		expect(outlineCrossing(shape, 190, true)).toBeUndefined();
		// A horizontal line is the transposed case: same exact side intersection.
		const turned: Outline = {
			kind: 'polygon',
			points: (shape as { points: Point[] }).points.map(flip)
		};
		expect(outlineCrossing(turned, 249, true)).toBeCloseTo(100 - 87.5 + 51);
	});

	it('keeps rectangle ports away from rounded corners', () => {
		const shape = rect('R', 100, 0).outline!;
		expect(outlineCrossing(shape, 100, true)).toBe(0);
		expect(outlineCrossing(shape, 100, false)).toBe(55);
		expect(outlineCrossing(shape, 5, true)).toBeUndefined();
	});

	it('mirrors parallel ports at the narrower spacing', () => {
		expect(symmetricPorts([116, 102], 2, 795, 8)).toEqual([744, 846]);
		expect(symmetricPorts([120, 100], 3, 0, 8)).toEqual([-50, 0, 50]);
		expect(symmetricPorts([4, 100], 2, 0, 8)).toBeUndefined();
	});

	it('moves a label with the segment it sits on', () => {
		const before = [
			{ x: 840, y: 263.5 },
			{ x: 840, y: 170 },
			{ x: 853, y: 170 },
			{ x: 853, y: 150 }
		];
		const after = [
			{ x: 846.5, y: 264 },
			{ x: 846.5, y: 150 }
		];
		const shift = labelShift(before, after, { x: 825, y: 220 });
		expect(shift.x).toBeCloseTo(6.5);
		expect(shift.y).toBeCloseTo(0);
	});

	it('reproduces the native rounded path format', () => {
		const points = [
			{ x: 135, y: 288.5000829696655 },
			{ x: 135, y: 263 },
			{ x: 135, y: 182 },
			{ x: 142, y: 182 },
			{ x: 142, y: 162 }
		];
		expect(roundedEdgePath(points, 0, 4)).toBe(
			'M135,288.5000829696655L135,263L135,185.5Q135,182 138.5,182L138.5,182Q142,182 142,178.5L142,166'
		);
	});
});

describe('edge straightening plan', () => {
	it('aligns the column and mirrors the straight loop pair', () => {
		const graph = reportedLoop();
		const plan = straightenPlan(graph, DIAGRAM_STRAIGHTEN);
		expect(plan.nodes.get('D')).toEqual({ x: 6, y: 0 });
		expect(plan.nodes.get('E')).toEqual({ x: 6, y: 0 });
		expect(plan.nodes.has('S') || plan.nodes.has('P')).toBe(false);
		const down = plan.edges.get('pd')!,
			back = plan.edges.get('dp')!;
		expect(down).toHaveLength(2);
		expect(back).toHaveLength(2);
		expect(down[0].x).toBe(down[1].x);
		expect(back[0].x).toBe(back[1].x);
		// Mirror images around the shared axis, at the diamond's narrower span.
		expect(795 - down[0].x).toBeCloseTo(back[0].x - 795);
		expect(back[0].x - down[0].x).toBeCloseTo(103);
		// Ends exactly on outlines: process bottom, diamond slanted top sides.
		expect(down[0].y).toBe(150);
		expect(back[1].y).toBe(150);
		expect(down[1].y).toBeCloseTo(212.5 + (795 - down[1].x));
		expect(back[0].y).toBeCloseTo(212.5 + (back[0].x - 795));
		const end = plan.edges.get('de')!;
		expect(end.every((p) => p.x === 795)).toBe(true);
	});

	it('handles left-to-right diagrams by the same rules', () => {
		const plan = straightenPlan(transposed(reportedLoop()), DIAGRAM_STRAIGHTEN);
		expect(plan.nodes.get('D')).toEqual({ x: 0, y: 6 });
		const back = plan.edges.get('dp')!;
		expect(back).toHaveLength(2);
		expect(back[0].y).toBe(back[1].y);
	});

	it('leaves an already straight, aligned diagram untouched', () => {
		const graph: StraightenGraph = {
			groups: [],
			nodes: [rect('A', 400, 0), rect('B', 400, 100), rect('C', 400, 200)],
			edges: [
				{
					id: 'ab',
					from: 'A',
					to: 'B',
					points: [
						{ x: 400, y: 55 },
						{ x: 400, y: 100 }
					]
				},
				{
					id: 'bc',
					from: 'B',
					to: 'C',
					points: [
						{ x: 400, y: 155 },
						{ x: 400, y: 180 },
						{ x: 400, y: 200 }
					]
				}
			]
		};
		const plan = straightenPlan(graph, DIAGRAM_STRAIGHTEN);
		expect(plan.nodes.size).toBe(0);
		expect(plan.edges.size).toBe(0);
	});

	it('does not align beyond the column tolerance', () => {
		const graph = reportedLoop();
		graph.nodes[2] = diamond('D', 783, 300);
		graph.nodes[3] = rect('E', 783, 480);
		const plan = straightenPlan(graph, DIAGRAM_STRAIGHTEN);
		expect(plan.nodes.size).toBe(0);
	});

	it('does not move a column towards a close neighbour', () => {
		const graph = reportedLoop();
		graph.nodes.push(rect('X', 988, 272));
		const plan = straightenPlan(graph, DIAGRAM_STRAIGHTEN);
		expect(plan.nodes.size).toBe(0);
		// Without the shared axis the pair stays as it is, never half-straightened.
		expect(plan.edges.has('dp')).toBe(false);
		expect(plan.edges.has('pd')).toBe(false);
	});

	it('straightens a single unnecessary bend between overlapping nodes', () => {
		const graph: StraightenGraph = {
			groups: [],
			nodes: [rect('A', 134, 56), rect('B', 216, 171)],
			edges: [
				{
					id: 'ab',
					from: 'A',
					to: 'B',
					points: [
						{ x: 163, y: 111 },
						{ x: 163, y: 141 },
						{ x: 216, y: 141 },
						{ x: 216, y: 171 }
					]
				}
			]
		};
		expect(straightenPlan(graph, DIAGRAM_STRAIGHTEN).edges.get('ab')).toEqual([
			{ x: 163, y: 111 },
			{ x: 163, y: 171 }
		]);
	});

	it('keeps shared ports and never lays a line over another edge', () => {
		const graph: StraightenGraph = {
			groups: [],
			nodes: [rect('A', 80, 66, 136, 33), rect('B', 80, 200, 136, 33)],
			edges: [
				{
					id: 'ab',
					from: 'A',
					to: 'B',
					points: [
						{ x: 80, y: 99 },
						{ x: 80, y: 200 }
					]
				},
				{
					id: 'ba',
					from: 'B',
					to: 'A',
					points: [
						{ x: 80, y: 200 },
						{ x: 80, y: 180 },
						{ x: 138, y: 180 },
						{ x: 138, y: 119 },
						{ x: 80, y: 119 },
						{ x: 80, y: 99 }
					]
				}
			]
		};
		const plan = straightenPlan(graph, DIAGRAM_STRAIGHTEN);
		expect(plan.edges.size).toBe(0);
	});

	it('removes a short step at the end of an otherwise straight edge', () => {
		const graph: StraightenGraph = {
			groups: [],
			nodes: [rect('A', 100, 0), rect('B', 300, 200), rect('C', 100, 400)],
			edges: [
				{
					id: 'bc',
					from: 'B',
					to: 'C',
					points: [
						{ x: 300, y: 255 },
						{ x: 300, y: 300 },
						{ x: 120, y: 300 },
						{ x: 120, y: 380 },
						{ x: 110, y: 380 },
						{ x: 110, y: 400 }
					]
				}
			]
		};
		expect(straightenPlan(graph, DIAGRAM_STRAIGHTEN).edges.get('bc')).toEqual([
			{ x: 300, y: 255 },
			{ x: 300, y: 300 },
			{ x: 120, y: 300 },
			{ x: 120, y: 400 }
		]);
	});
});
