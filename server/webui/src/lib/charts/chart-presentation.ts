import type { ChartSpec } from './chart-schema';
import { chartPalette } from '$lib/themes/frosted-glass/chart-palette';
import { scheduleLayout } from '$lib/motion/layout-frame';
import { createGridMask, GRID_MASK_GEOMETRY as BAR_GEOMETRY } from '$lib/visualizations/grid-mask';

/** A presentation-only copy: CSV and stored Markdown always use spec.data. */
export function chartPresentation(spec: ChartSpec) {
	const data =
		'series' in spec
			? spec.data
			: spec.data
					.map((row, index) => ({ row, index }))
					.sort(
						(a, b) =>
							Number(a.row[spec.valueKey]) - Number(b.row[spec.valueKey]) || a.index - b.index
					)
					.map((item) => item.row);
	const colors = chartPalette('series' in spec ? spec.series.length : data.length);
	const entries =
		'series' in spec
			? spec.series.map((series, index) => ({ ...series, color: colors[index], index }))
			: data.map((row, index) => ({
					key: String(row[spec.labelKey]),
					label: String(row[spec.labelKey]),
					color: colors[index],
					index
				}));
	return { data, entries };
}

/** Grid-only luminance mask. Static mirrors are independent of data opacity;
 * entrance reveals each mirror once its source has finished growing. */
export function barGridMask(node: HTMLElement, initial: boolean) {
	let enabled = initial;
	const gridMask = createGridMask({
		created(source, mirror) {
			if (source.dataset.motionBarEntering !== undefined)
				mirror.setAttribute('visibility', 'hidden');
			source.dataset.motionMirror = mirror.id;
		},
		removed(source) {
			delete source.dataset.motionMirror;
		}
	});
	const owner = {};
	let cancelFrame = () => {};
	let previousSize: { width: number; height: number } | undefined;
	function measure() {
		if (!enabled) return;
		const svg = node.querySelector<SVGSVGElement>('svg.lc-layout-svg');
		const nextGrid = svg?.querySelector<SVGGElement>('.lc-grid');
		if (!svg || !nextGrid) return;
		const sources = [...svg.querySelectorAll<SVGGraphicsElement>('.lc-bars-bar')];
		return gridMask.measure(svg, nextGrid, sources);
	}
	function refresh() {
		if (enabled) cancelFrame = scheduleLayout(node, owner, measure);
	}
	const observer = new MutationObserver((records) => {
		const relevant = records.some((record) => {
			if (record.target instanceof Element && record.target.closest('[data-grid-mask]'))
				return false;
			if (record.type === 'attributes')
				return (
					record.target instanceof Element &&
					(record.target.matches('.lc-bars-bar') || !!record.target.closest('.lc-grid')) &&
					record.target.getAttribute(record.attributeName!) !== record.oldValue
				);
			if (record.target instanceof Element && record.target.closest('.lc-grid'))
				return record.addedNodes.length > 0 || record.removedNodes.length > 0;
			return [...record.addedNodes, ...record.removedNodes].some(
				(element) =>
					element instanceof Element &&
					!element.matches('[data-grid-mask]') &&
					(element.matches('.lc-bars-bar,.lc-grid') ||
						!!element.querySelector('.lc-bars-bar,.lc-grid'))
			);
		});
		if (relevant) refresh();
	});
	observer.observe(node, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeOldValue: true,
		attributeFilter: BAR_GEOMETRY
	});
	const resize = new ResizeObserver(([entry]) => {
		if (!entry) return;
		const { width, height } = entry.contentRect;
		if (previousSize?.width === width && previousSize.height === height) return;
		previousSize = { width, height };
		refresh();
	});
	resize.observe(node);
	refresh();
	return {
		update(next: boolean) {
			if (enabled === next) return;
			enabled = next;
			if (enabled) refresh();
			else {
				cancelFrame();
				gridMask.clear();
			}
		},
		destroy() {
			cancelFrame();
			observer.disconnect();
			resize.disconnect();
			gridMask.clear();
		}
	};
}
