import { chartPalette } from '$lib/themes/frosted-glass/chart-palette';
import { DIAGRAM_EDGE, DIAGRAM_TERMINAL, diagramInk } from './mermaid-presentation';

export interface GroupNode {
	id: string;
	domId?: string;
	parentId?: string;
	isGroup?: boolean;
	shape?: string;
}

export interface DiagramGraph {
	nodes: GroupNode[];
	edges: { id: string; start: string; end: string }[];
}

/** Match the pinned renderer's native identities, never the displayed label.
 * Shared ELK ports do not merge the identities of the individual edge paths. */
export function diagramHoverTargets(svg: SVGSVGElement, renderId: string, graph: DiagramGraph) {
	const rendered = [...svg.querySelectorAll<SVGGElement>('g.node')];
	for (const node of graph.nodes) {
		if (node.isGroup) continue;
		const target = rendered.find(
			(element) =>
				element.id === `${renderId}-${node.domId}` ||
				element.id === node.domId ||
				element.getAttribute('data-id') === node.id
		);
		if (!target) continue;
		target.dataset.visualNode = node.id;
		if (node.shape === 'stateStart' || node.shape === 'stateEnd') {
			// Paint the outer roughjs paths without changing terminal geometry.
			const shapes = target.querySelectorAll<SVGElement>(
				node.shape === 'stateStart' ? ':scope > circle' : ':scope > .outer-path > path'
			);
			for (const shape of shapes) {
				shape.style.setProperty('fill', DIAGRAM_TERMINAL.fill, 'important');
				shape.style.setProperty('stroke', DIAGRAM_TERMINAL.stroke, 'important');
				shape.style.setProperty('stroke-width', DIAGRAM_TERMINAL.strokeWidth, 'important');
			}
			if (node.shape === 'stateEnd') {
				for (const center of target.querySelectorAll<SVGElement>(':scope > .outer-path > g path')) {
					center.style.setProperty('fill', DIAGRAM_TERMINAL.center, 'important');
					center.style.setProperty('stroke', DIAGRAM_TERMINAL.center, 'important');
				}
			}
		}
	}
	const edges = new Map(graph.edges.map((edge) => [edge.id, edge]));
	for (const element of svg.querySelectorAll<SVGElement>('path[data-id],.edgeLabel [data-id]')) {
		const edge = edges.get(element.getAttribute('data-id') || '');
		if (!edge) continue;
		const target = element.closest<SVGElement>('.edgeLabel') ?? element;
		target.dataset.visualFrom = edge.start;
		target.dataset.visualTo = edge.end;
	}
	for (const marker of svg.querySelectorAll('marker')) {
		marker.classList.add('llampart-diagram-marker');
		for (const name of ['markerWidth', 'markerHeight']) {
			const size = Number(marker.getAttribute(name));
			if (size > 0) marker.setAttribute(name, String(size * DIAGRAM_EDGE.markerScale));
		}
	}
}

/** Tag only data shapes: never text, group surfaces, edges or markers. */
export function diagramFillTargets(svg: SVGSVGElement) {
	const nodes = 'g.node,.mindmap-node';
	const containers = `${nodes},g.cluster,g.statediagram-cluster`;
	for (const node of svg.querySelectorAll(nodes)) {
		if (node.matches('g.cluster,g.statediagram-cluster')) continue;
		for (const shape of node.querySelectorAll<SVGElement>('rect,path,circle,ellipse,polygon')) {
			if (shape.closest(containers) !== node || shape.closest('.label,.nodeLabel,.cluster-label'))
				continue;
			shape.dataset.visualFill = '';
		}
	}
	for (const task of svg.querySelectorAll<SVGElement>('rect.task')) task.dataset.visualFill = '';
}

/** Explicit parser groups determine colors; diamonds use the adjacent palette
 * slot to distinguish decisions. Ungrouped steps keep the first color.
 * No guesses from labels or error names. */
export function diagramGroupColors(nodes: GroupNode[], order?: string[]): Map<string, string> {
	const palette = chartPalette();
	const groups = nodes.filter((node) => node.isGroup);
	if (order) groups.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
	const colors = new Map(groups.map((node, i) => [node.id, palette[i % palette.length]]));
	const result = new Map(
		nodes
			.filter((node) => !node.isGroup && node.domId && (node.parentId || node.shape === 'diamond'))
			.map((node) => {
				const group = colors.get(node.parentId || '') || palette[0];
				return [
					node.domId!,
					node.shape === 'diamond' ? palette[(palette.indexOf(group) + 1) % palette.length] : group
				];
			})
	);
	for (const group of groups) result.set(group.domId || group.id, colors.get(group.id)!);
	return result;
}

/** Change paint only, not paths, labels, positions or graph relationships.
 * IDs are matched as strings, never interpolated into selectors or CSS. */
export function paintDiagramGroups(
	svg: SVGSVGElement,
	renderId: string,
	colors: Map<string, string>
) {
	for (const node of svg.querySelectorAll<SVGGElement>('g.node')) {
		const color = colors.get(node.id.slice(renderId.length + 1));
		if (!color) continue;
		if (node.id.includes('-state-') && !node.classList.contains('statediagram-state')) continue;
		for (const shape of node.querySelectorAll<SVGElement>(
			':scope > rect,:scope > polygon,:scope > circle,:scope > ellipse,:scope > path,:scope > .basic'
		)) {
			shape.style.setProperty('fill', color);
			shape.style.setProperty('stroke', color);
		}
		for (const text of node.querySelectorAll<SVGElement>('text,tspan'))
			text.style.setProperty('fill', diagramInk(color), 'important');
	}
	for (const group of svg.querySelectorAll<SVGGElement>('g.cluster,g.statediagram-cluster')) {
		const color = colors.get(group.id.slice(renderId.length + 1));
		if (!color) continue;
		if (group.classList.contains('statediagram-cluster')) {
			// One translucent surface, like flowchart groups; no separate title strip.
			// Scope to this composite so nested groups and state nodes keep their paint.
			for (const rect of group.querySelectorAll<SVGRectElement>(
				':scope > g > rect.outer,:scope > rect.inner'
			)) {
				const inner = rect.classList.contains('inner');
				rect.style.fill = inner ? 'none' : color + '0C';
				rect.style.stroke = inner ? 'none' : color + '66';
			}
		} else {
			for (const rect of group.querySelectorAll<SVGRectElement>('rect')) {
				rect.style.fill = rect.classList.contains('inner') ? '#f5f6f5' : color + '0C';
				rect.style.stroke = color + '66';
			}
		}
	}
}
