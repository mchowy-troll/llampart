const SVG_NS = 'http://www.w3.org/2000/svg';
let gridMaskSerial = 0;
export const GRID_MASK_GEOMETRY = ['d', 'x', 'y', 'width', 'height', 'rx', 'ry', 'transform'];

interface GridMaskOptions {
	/** Capture final CSS transforms/radii; leave false for animated source shapes. */
	computedGeometry?: boolean;
	created?: (source: SVGGraphicsElement, mirror: SVGGraphicsElement) => void;
	removed?: (source: SVGGraphicsElement) => void;
}

function matrixTransform(m: DOMMatrix) {
	return `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`;
}

/** Grid-only luminance mask, independent of source paint and opacity.
 * The caller owns scheduling/lifetime: measure reads geometry, its result writes DOM. */
export function createGridMask(options: GridMaskOptions = {}) {
	let grid: SVGGraphicsElement | null = null;
	let defs: SVGDefsElement | undefined;
	let mask: SVGMaskElement | undefined;
	let white: SVGRectElement | undefined;
	let originalMask: string | null = null;
	const mirrors = new Map<SVGGraphicsElement, SVGGraphicsElement>();
	const id = `llampart-grid-mask-${++gridMaskSerial}`;
	let serial = 0;

	function clear() {
		if (grid) {
			if (originalMask === null) grid.removeAttribute('mask');
			else grid.setAttribute('mask', originalMask);
		}
		for (const source of mirrors.keys()) options.removed?.(source);
		mirrors.clear();
		defs?.remove();
		grid = null;
		defs = undefined;
		mask = undefined;
		white = undefined;
	}

	function measure(
		svg: SVGSVGElement,
		nextGrid: SVGGraphicsElement,
		sources: SVGGraphicsElement[]
	) {
		const inverse = nextGrid.getCTM()?.inverse();
		if (!inverse) return;
		const bounds = nextGrid.getBBox();
		const plans = sources.map((source) => {
			// Animated sources use ancestor transforms only. Static sources include
			// their final CSS transform/origin (e.g. Mermaid milestone diamonds).
			const target = options.computedGeometry ? source : source.parentNode;
			const matrix = target instanceof SVGGraphicsElement ? target.getCTM() : null;
			const computed = options.computedGeometry
				? svg.ownerDocument.defaultView?.getComputedStyle(source)
				: undefined;
			return {
				source,
				matrix: matrix ? matrixTransform(inverse.multiply(matrix)) : '',
				geometry: GRID_MASK_GEOMETRY.map((name) => {
					const value =
						options.computedGeometry && name === 'transform'
							? null
							: computed && (name === 'rx' || name === 'ry')
								? computed.getPropertyValue(name) || source.getAttribute(name)
								: source.getAttribute(name);
					return [name, value] as const;
				})
			};
		});
		const nextOriginalMask = nextGrid.getAttribute('mask');
		const region = {
			x: bounds.x - 2,
			y: bounds.y - 2,
			width: bounds.width + 4,
			height: bounds.height + 4
		};
		return () => {
			if (grid !== nextGrid) {
				clear();
				grid = nextGrid;
				originalMask = nextOriginalMask;
				defs = svg.ownerDocument.createElementNS(SVG_NS, 'defs');
				defs.dataset.gridMask = '';
				mask = svg.ownerDocument.createElementNS(SVG_NS, 'mask');
				mask.setAttribute('id', id);
				mask.setAttribute('maskUnits', 'userSpaceOnUse');
				mask.setAttribute('maskContentUnits', 'userSpaceOnUse');
				mask.style.maskType = 'luminance';
				white = svg.ownerDocument.createElementNS(SVG_NS, 'rect');
				white.setAttribute('fill', 'white');
				mask.append(white);
				defs.append(mask);
				svg.prepend(defs);
				grid.setAttribute('mask', `url(#${id})`);
			}
			if (!mask || !white) return;
			for (const [name, value] of Object.entries(region)) {
				mask.setAttribute(name, String(value));
				white.setAttribute(name, String(value));
			}
			for (const [source, mirror] of mirrors) {
				if (sources.includes(source)) continue;
				options.removed?.(source);
				mirror.parentElement?.remove();
				mirrors.delete(source);
			}
			for (const { source, matrix, geometry } of plans) {
				let mirror = mirrors.get(source);
				if (!mirror) {
					mirror = svg.ownerDocument.createElementNS(
						SVG_NS,
						source.localName
					) as SVGGraphicsElement;
					mirror.setAttribute('id', `${id}-shape-${++serial}`);
					mirror.setAttribute('fill', 'black');
					mirror.setAttribute('fill-opacity', '1');
					mirror.setAttribute('opacity', '1');
					mirror.setAttribute('stroke', 'none');
					const placement = svg.ownerDocument.createElementNS(SVG_NS, 'g');
					placement.append(mirror);
					mask.append(placement);
					mirrors.set(source, mirror);
					options.created?.(source, mirror);
				}
				mirror.parentElement?.setAttribute('transform', matrix);
				for (const [name, value] of geometry) {
					if (value === null) mirror.removeAttribute(name);
					else mirror.setAttribute(name, value);
				}
			}
		};
	}

	return { measure, clear };
}
