import type { MermaidConfig } from 'mermaid';
import { chartPalette } from '$lib/themes/frosted-glass/chart-palette';
import { visualizationLabelSize } from '$lib/utils/visualization-typography';
import { MAX_DIAGRAM_EDGES, MAX_DIAGRAM_SOURCE, SVG_NS } from './mermaid-policy';

export interface DiagramTypography {
	family: string;
	size: number;
	weight: string;
	style: string;
	color: string;
	labelSize?: number;
}

export function diagramTypography(element: HTMLElement): DiagramTypography {
	const css = getComputedStyle(element);
	return {
		family: css.fontFamily,
		size: parseFloat(css.fontSize),
		weight: css.fontWeight,
		style: css.fontStyle,
		color: css.color,
		labelSize: visualizationLabelSize(element)
	};
}

/** Applied after native layout: node/cluster geometry and typography stay intact.
 * Only edge text changes before the existing measured edge-label spacing pass. */
export function edgeLabelTypography(id: string, size: number): string {
	return `#${id} .edgeLabel text,#${id} .edgeLabel tspan{font-size:${size}px!important}`;
}

const FLOWCHART_CORNER_RADIUS = 8;

export const DIAGRAM_EDGE = {
	colorMix: 60,
	labelMix: 75,
	width: 1.25,
	markerScale: 0.75
} as const;

/** Post-layout edge straightening, in px (`edge-straightening.ts`): nodes within
 * `columnTolerance` of a shared axis are aligned, steps shorter than
 * `jogTolerance` are removed. A moved node keeps `clearance` from neighbours it
 * approaches; ports stay `portClearance` apart. */
export const DIAGRAM_STRAIGHTEN = {
	columnTolerance: 10,
	jogTolerance: 16,
	clearance: 24,
	portClearance: 8
} as const;

export const DIAGRAM_TERMINAL = {
	fill: 'rgb(44 44 46)',
	stroke: 'rgb(255 255 255 / 0.22)',
	strokeWidth: '1px',
	center: '#c7c7cc'
} as const;

export function diagramEdgeColor(font: DiagramTypography): string {
	return `color-mix(in srgb, ${font.color} ${DIAGRAM_EDGE.colorMix}%, transparent)`;
}

/** UML arrowheads share native ELK docking points, not Mermaid's filled barb.
 * Coincident directed ports get one physical marker with all logical sources. */
export function stateArrowPresentation(svg: SVGSVGElement, font: DiagramTypography) {
	const inverse = svg.getScreenCTM()?.inverse();
	if (!inverse) return;
	const nodes = new Map(
		[...svg.querySelectorAll<SVGGElement>('[data-visual-node]')].map((node) => [
			node.dataset.visualNode,
			node
		])
	);
	const stroke = DIAGRAM_EDGE.width;
	const edgeColor = diagramEdgeColor(font);
	const plans = [...svg.querySelectorAll<SVGPathElement>('path.transition[marker-end]')]
		.map((path) => {
			const length = path.getTotalLength();
			const end = path.getPointAtLength(length);
			const previous = path.getPointAtLength(Math.max(0, length - 0.01));
			const matrix = path.getScreenCTM();
			if (!matrix || !length) return undefined;
			const tip = new DOMPoint(end.x, end.y).matrixTransform(matrix).matrixTransform(inverse);
			const before = new DOMPoint(previous.x, previous.y)
				.matrixTransform(matrix)
				.matrixTransform(inverse);
			const angle = Math.atan2(tip.y - before.y, tip.x - before.x);
			const target = nodes.get(path.dataset.visualTo);
			const shape = target?.querySelector<SVGElement>('[data-visual-fill]');
			const border = shape ? parseFloat(getComputedStyle(shape).strokeWidth) / 2 || 0 : 0;
			const key = JSON.stringify([
				path.dataset.visualTo,
				tip.x.toFixed(3),
				tip.y.toFixed(3),
				angle.toFixed(6)
			]);
			return { path, length, tip, angle, border, key };
		})
		.filter((plan) => plan !== undefined);
	const defs = document.createElementNS(SVG_NS, 'defs');
	const layer = document.createElementNS(SVG_NS, 'g');
	layer.setAttribute('pointer-events', 'none');
	const ports = new Map<string, { carrier: SVGPathElement; sources: Set<string> }>();
	for (const { path, length, tip, angle, border, key } of plans) {
		path.removeAttribute('marker-end');
		// Native docking is on the outline centerline. End the painted round cap
		// at the outside of its border, rather than drawing into a translucent node.
		path.style.strokeDasharray = `${Math.max(0, length - border - stroke / 2)} ${length + 1}`;
		path.style.strokeDashoffset = '0';
		const existing = ports.get(key);
		if (existing) {
			if (path.dataset.visualFrom) existing.sources.add(path.dataset.visualFrom);
			existing.carrier.dataset.visualSources = JSON.stringify([...existing.sources]);
			continue;
		}
		const marker = document.createElementNS(SVG_NS, 'marker');
		const markerId = `${svg.id}-open-state-${ports.size}`;
		marker.setAttribute('id', markerId);
		marker.setAttribute('viewBox', '-1 -4 8 8');
		marker.setAttribute('markerWidth', '8');
		marker.setAttribute('markerHeight', '8');
		marker.setAttribute('markerUnits', 'userSpaceOnUse');
		// The rounded V extends half a stroke beyond its mathematical vertex.
		// Include that radius and the target's half-border in the reference point.
		marker.setAttribute('refX', String(5 + stroke / 2 + border));
		marker.setAttribute('refY', '0');
		marker.setAttribute('orient', 'auto');
		const v = document.createElementNS(SVG_NS, 'path');
		v.setAttribute('d', 'M0,-2.5 L5,0 L0,2.5');
		v.style.setProperty('fill', 'none', 'important');
		v.style.setProperty('stroke', edgeColor, 'important');
		v.style.setProperty('stroke-width', String(stroke), 'important');
		v.style.strokeLinecap = 'round';
		v.style.strokeLinejoin = 'round';
		marker.append(v);
		defs.append(marker);
		const carrier = document.createElementNS(SVG_NS, 'path');
		carrier.setAttribute(
			'd',
			`M${tip.x - Math.cos(angle)},${tip.y - Math.sin(angle)} L${tip.x},${tip.y}`
		);
		carrier.setAttribute('fill', 'none');
		carrier.setAttribute('stroke', 'none');
		carrier.setAttribute('marker-end', `url(#${markerId})`);
		carrier.dataset.visualFrom = path.dataset.visualFrom;
		carrier.dataset.visualTo = path.dataset.visualTo;
		const sources = new Set(path.dataset.visualFrom ? [path.dataset.visualFrom] : []);
		carrier.dataset.visualSources = JSON.stringify([...sources]);
		ports.set(key, { carrier, sources });
		layer.append(carrier);
	}
	svg.prepend(defs);
	svg.append(layer);
}

/** Presentation only: preserve native group/node bounds and routing. Titles stay
 * horizontal in the user's face; align measured ink inside the frame. */
export function flowchartSectionPresentation(svg: SVGSVGElement, font: DiagramTypography) {
	for (const group of svg.querySelectorAll<SVGGElement>('g.cluster')) {
		const rect = group.querySelector<SVGRectElement>(':scope > rect');
		const label = group.querySelector<SVGGElement>(':scope > .cluster-label');
		if (!rect || !label) continue;
		rect.setAttribute('rx', String(FLOWCHART_CORNER_RADIUS));
		rect.setAttribute('ry', String(FLOWCHART_CORNER_RADIUS));
		for (const text of label.querySelectorAll<SVGElement>('text,tspan'))
			text.style.setProperty('font-weight', '700', 'important');
		const bounds = label.getBBox();
		const inset = font.size;
		label.setAttribute(
			'transform',
			`translate(${rect.x.baseVal.value + inset - bounds.x},${rect.y.baseVal.value + inset * 0.75 - bounds.y})`
		);
	}
}

/** Keep native composite bounds, child positions and ports. Place measured title
 * ink at the same bold, left-aligned inset as flowchart section titles. */
export function stateSectionPresentation(svg: SVGSVGElement, font: DiagramTypography) {
	for (const group of svg.querySelectorAll<SVGGElement>('g.statediagram-cluster')) {
		const rect = group.querySelector<SVGRectElement>(':scope > g > rect.outer');
		const label = group.querySelector<SVGGElement>(':scope > .cluster-label');
		const text = label?.querySelector('text');
		if (!rect || !label || !text) continue;
		rect.setAttribute('rx', String(FLOWCHART_CORNER_RADIUS));
		rect.setAttribute('ry', String(FLOWCHART_CORNER_RADIUS));
		for (const ink of label.querySelectorAll<SVGElement>('text,tspan')) {
			ink.style.setProperty('fill', font.color, 'important');
			ink.style.setProperty('font-weight', '700', 'important');
		}
		const available = rect.width.baseVal.value - font.size * 2;
		const template = text.querySelector('tspan');
		// Bold text can outgrow Mermaid's regular-weight title measurement. Wrap
		// only that title inside its existing frame, never resize or reroute it.
		if (template && available > 0 && text.getBBox().width > available) {
			const words = (text.textContent || '').trim().split(/\s+/);
			text.replaceChildren();
			let row: SVGTSpanElement | undefined;
			for (const word of words) {
				const previous = row?.textContent || '';
				if (row) row.textContent = previous + ' ' + word;
				if (!row || row.getComputedTextLength() > available) {
					if (row) row.textContent = previous + ' ';
					row = template.cloneNode(false) as SVGTSpanElement;
					row.setAttribute('x', '0');
					row.removeAttribute('y');
					row.setAttribute('dy', text.childElementCount ? '1.1em' : '0');
					row.textContent = word;
					text.append(row);
				}
			}
		}
		const bounds = label.getBBox();
		label.setAttribute(
			'transform',
			`translate(${rect.x.baseVal.value + font.size - bounds.x},${rect.y.baseVal.value + font.size * 0.75 - bounds.y})`
		);
	}
}

/** Opaque, gently softened data fills keep contrast independent of wallpaper.
 * These are derived from the shared palette, not a second set of data colors. */
export function diagramFill(color: string, white = 0.16): string {
	return (
		'#' +
		[1, 3, 5]
			.map((i) =>
				Math.round(parseInt(color.slice(i, i + 2), 16) * (1 - white) + 255 * white)
					.toString(16)
					.padStart(2, '0')
			)
			.join('')
	);
}
export function diagramLuminance(color: string): number {
	const [r, g, b] = [1, 3, 5].map((i) => {
		const value = parseInt(color.slice(i, i + 2), 16) / 255;
		return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function diagramInk(fill: string): string {
	const lightness = diagramLuminance(fill);
	if (1.05 / (lightness + 0.05) >= 4.5) return '#ffffff';
	return (lightness + 0.05) / (diagramLuminance('#111111') + 0.05) >= 4.5 ? '#111111' : '#000000';
}

/** No wallpaper-derived data colors and no second palette. Color families are
 * assigned to semantic groups by Mermaid (branches/sections), never numeric ranks.
 */
export function diagramConfig(
	font: DiagramTypography,
	curve: 'rounded' | 'basis' = 'rounded'
): MermaidConfig {
	const colors = chartPalette();
	const fill = (i: number) => diagramFill(colors[i]);
	const ink = (i: number) => diagramInk(fill(i));
	const unit = (multiple: number) => Math.ceil(font.size * multiple);
	const ganttUnit = (multiple: number) => Math.ceil((font.labelSize ?? font.size) * multiple);
	const edgeColor = diagramEdgeColor(font);
	const variables: Record<string, string | number> = {
		THEME_COLOR_LIMIT: colors.length,
		fontFamily: font.family,
		fontSize: `${font.size}px`,
		textColor: font.color,
		titleColor: font.color,
		primaryColor: colors[0],
		primaryBorderColor: colors[0],
		primaryTextColor: diagramInk(colors[0]),
		secondaryColor: fill(1),
		secondaryBorderColor: colors[1],
		secondaryTextColor: ink(1),
		tertiaryColor: fill(2),
		tertiaryBorderColor: colors[2],
		tertiaryTextColor: ink(2),
		lineColor: font.color,
		background: 'transparent',
		mainBkg: colors[0],
		nodeBorder: colors[0],
		clusterBkg: colors[1] + '12',
		clusterBorder: colors[1] + '66',
		compositeBackground: '#f5f6f5',
		altBackground: '#f5f6f5',
		compositeTitleBackground: colors[0],
		edgeLabelBackground: 'transparent',
		noteBkgColor: fill(3),
		noteBorderColor: colors[3],
		noteTextColor: ink(3),
		taskBkgColor: fill(0),
		taskBorderColor: colors[0],
		taskTextColor: ink(0),
		taskTextLightColor: ink(5),
		taskTextDarkColor: ink(2),
		taskTextOutsideColor: font.color,
		activeTaskBkgColor: fill(1),
		activeTaskBorderColor: colors[1],
		doneTaskBkgColor: fill(2),
		doneTaskBorderColor: colors[2],
		critBkgColor: fill(5),
		critBorderColor: colors[5],
		gridColor: colors[8] + '22',
		sectionBkgColor: colors[8] + '08',
		altSectionBkgColor: 'transparent',
		sectionBkgColor2: colors[8] + '08',
		labelColor: font.color
	};
	colors.forEach((color, i) => {
		variables[`cScale${i}`] = diagramFill(color);
		variables[`cScaleLabel${i}`] = diagramInk(diagramFill(color));
		variables[`cScaleInv${i}`] = color;
	});
	return {
		startOnLoad: false,
		securityLevel: 'strict',
		suppressErrorRendering: true,
		htmlLabels: false,
		layout: 'elk',
		elk: {
			mergeEdges: false,
			nodePlacementStrategy: 'NETWORK_SIMPLEX',
			straightenEdges: true,
			keepEntryNodeOnTop: true
		},
		look: 'classic',
		theme: 'base',
		fontFamily: font.family,
		fontSize: font.size,
		maxTextSize: MAX_DIAGRAM_SOURCE,
		maxEdges: MAX_DIAGRAM_EDGES,
		secure: [
			'securityLevel',
			'startOnLoad',
			'maxTextSize',
			'maxEdges',
			'theme',
			'themeVariables',
			'themeCSS',
			'htmlLabels',
			'fontFamily'
		],
		themeVariables: variables,
		themeCSS: `text,tspan,.nodeLabel,.label{font-family:${font.family}!important;font-size:${font.size}px!important;font-weight:${font.weight}!important;font-style:${font.style}!important;font-synthesis:none;text-shadow:none}
		.node rect{rx:${FLOWCHART_CORNER_RADIUS}px;ry:${FLOWCHART_CORNER_RADIUS}px;stroke-width:1px}
		.node polygon,.node circle{stroke-width:1px}
		[data-visual-fill]{fill-opacity:var(--llampart-chart-fill-opacity,1)!important}
		.section-root rect,.section-root path{fill:${colors[0]}!important;stroke:none}
		.section-root text,.section-root tspan{fill:${diagramInk(colors[0])}!important}
		.edge[class*="edge-depth-"]{stroke:${edgeColor}!important;stroke-width:${DIAGRAM_EDGE.width}px!important;stroke-linecap:round;stroke-linejoin:round;opacity:1}
		.flowchart-link,.transition{stroke:${edgeColor}!important;stroke-width:${DIAGRAM_EDGE.width}px!important;stroke-linecap:round;stroke-linejoin:round}
		marker.llampart-diagram-marker path,marker.llampart-diagram-marker polygon,marker.llampart-diagram-marker circle{fill:${edgeColor}!important;stroke:${edgeColor}!important;stroke-linecap:round;stroke-linejoin:round}
		.edgeLabel .label rect.background,.edgeLabel .labelBkg,.edgeLabel rect{fill:transparent!important;stroke:none!important;opacity:0!important}
		.edgeLabel text,.edgeLabel tspan{stroke:none!important;fill:color-mix(in srgb, ${font.color} ${DIAGRAM_EDGE.labelMix}%, transparent)!important}
		.grid .tick line{stroke:${font.color};stroke-opacity:.1} .grid path{stroke-width:0}
		.task{rx:5px;ry:5px;stroke-width:0}
		.taskText{dominant-baseline:auto}
		${colors
			.map(
				(
					color,
					i
				) => `.task${i},.active${i},.done${i},.crit${i},.doneCrit${i},.activeCrit${i}{fill:${color}!important;stroke:${color}!important}
		.taskText${i},.activeText${i},.doneText${i},.critText${i},.doneCritText${i},.activeCritText${i}{fill:${diagramInk(color)}!important}
		.section${i}{fill:${color};fill-opacity:.045}
		.sectionTitle${i}{fill:${font.color}}`
			)
			.join('\n')}
		[class*="taskTextOutside"]{fill:${font.color}!important}
		.sectionTitle{font-weight:${font.weight}!important}`,
		flowchart: {
			htmlLabels: false,
			curve,
			padding: unit(1.4),
			diagramPadding: unit(1.5),
			nodeSpacing: unit(3.5),
			rankSpacing: unit(4),
			wrappingWidth: unit(15),
			useMaxWidth: false
		},
		gantt: {
			useMaxWidth: false,
			displayMode: '',
			numberSectionStyles: colors.length,
			fontSize: font.size,
			sectionFontSize: font.size,
			// Text may grow without stretching bars, rows or milestone diamonds.
			barHeight: ganttUnit(2.2),
			barGap: ganttUnit(1.1),
			topPadding: ganttUnit(4),
			leftPadding: Math.ceil(font.size * 12),
			rightPadding: Math.ceil(font.size * 8)
		},
		state: {
			useMaxWidth: false,
			minNodeWidth: Math.max(120, unit(7)),
			padding: unit(1.4),
			nodeSpacing: unit(5),
			rankSpacing: unit(4),
			noteMargin: unit(1.5),
			radius: 8,
			wrappingWidth: unit(15)
		},
		mindmap: { useMaxWidth: false, padding: unit(1.7) }
	};
}

/** Render-local presentation only; the stored Markdown remains untouched.
 * Mermaid's native rounded root is measured before layout, not swapped in SVG. */
export function mindmapPresentationSource(source: string): string {
	let header = false,
		root = false;
	return source
		.split('\n')
		.map((line) => {
			if (root) return line;
			if (!line.trim() || /^\s*%%/.test(line)) return line;
			if (!header) {
				header = true;
				return line;
			}
			if (header) {
				root = true;
				// Stop after the root, even if its declaration needs no change.
				const shaped =
					/^(\s*[^()[\]{}]*?)(\(\(|\)\)|\(-|\{\{|\[|\()(.*?)(\)\)|\(\(|-\)|\}\}|\]|\))\s*$/.exec(
						line
					);
				return shaped ? `${shaped[1]}(${shaped[3]})` : `(${line.trim()})`;
			}
			return line;
		})
		.join('\n');
}

/** Native state edges support explicit line breaks. Insert one balanced break
 * only into plain transition labels, before Mermaid measures and routes them.
 * User HTML is still rejected by the source boundary. */
export function statePresentationSource(source: string, measure: (text: string) => number): string {
	return source.replace(
		/^([^\r\n:]*-->[^\r\n:]*:[\t ]*)([^\r\n]+)$/gm,
		(line, prefix: string, label: string) => {
			if (/[;"`<>]/.test(label)) return line;
			const words = label.trim().split(/\s+/);
			if (words.length < 2 || words.length > 12) return line;
			let split = 1,
				best = Infinity;
			for (let i = 1; i < words.length; i++) {
				const score = Math.max(
					measure(words.slice(0, i).join(' ')),
					measure(words.slice(i).join(' '))
				);
				if (score < best) {
					best = score;
					split = i;
				}
			}
			return prefix + words.slice(0, split).join(' ') + '<br/>' + words.slice(split).join(' ');
		}
	);
}

/** Correct the native minimum-width State label offset using real text metrics.
 * No node/edge coordinates, state shapes or marker ports are changed. */
export function centerStateLabels(svg: SVGSVGElement) {
	for (const node of svg.querySelectorAll<SVGGElement>('g.node.statediagram-state')) {
		const shape = node.querySelector<SVGGraphicsElement>(':scope > rect.basic');
		const label = node.querySelector<SVGGElement>(':scope > g.label');
		const text = label?.querySelector('text');
		const inverse = node.getScreenCTM()?.inverse();
		if (!shape || !label || !text || !inverse) continue;
		const a = shape.getBoundingClientRect(),
			b = text.getBoundingClientRect();
		const target = new DOMPoint(a.x + a.width / 2, a.y + a.height / 2).matrixTransform(inverse);
		const actual = new DOMPoint(b.x + b.width / 2, b.y + b.height / 2).matrixTransform(inverse);
		label.setAttribute(
			'transform',
			`translate(${target.x - actual.x},${target.y - actual.y}) ${label.getAttribute('transform') || ''}`
		);
	}
}

/** Keep the existing removal of Mermaid's decorative node underline. Paths
 * now belong to the measured Mindmap layout adapter, not a late SVG rewrite. */
export function finishMindmapPresentation(svg: SVGSVGElement) {
	// Mermaid's default rectangular node adds a separate decorative underline.
	// Remove only that accent, retaining the rounded shape and all branch paths.
	for (const line of svg.querySelectorAll('.mindmap-node > line.node-line-')) line.remove();
}
