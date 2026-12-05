import { verifiedDiagramSvg } from './mermaid-policy';
import type { MotionPolicy } from '$lib/motion/types';

/** Isolate engine CSS and SVG ids from Markdown, other diagrams and the preview.
 * No raw HTML insertion; only verified SVG nodes cross this boundary.
 */
export function mountDiagram(
	node: HTMLElement,
	options: {
		svg: string;
		preview?: boolean;
		label: string;
		onready?: () => void;
		policy?: MotionPolicy;
	}
) {
	const root = node.attachShadow({ mode: 'open' });
	let revision = 0;
	const motionStyle = node.ownerDocument.createElement('style');
	motionStyle.textContent = `:host([data-diagram-motion="off"]) :is(.edge-animation-slow,.edge-animation-fast,.flowchart-link){animation:none!important;transition:none!important}`;
	let unsubscribe: (() => void) | undefined;
	let policy: MotionPolicy | undefined;
	const applyMotion = () => {
		node.dataset.diagramMotion = policy?.enabled ? 'on' : 'off';
	};
	function update(value: typeof options) {
		if (value.policy !== policy) {
			unsubscribe?.();
			policy = value.policy;
			unsubscribe = policy?.subscribe(applyMotion);
		}
		applyMotion();
		const svg = verifiedDiagramSvg(value.svg);
		const box = svg.viewBox.baseVal;
		svg.setAttribute('width', String(Math.ceil(box.width)));
		svg.setAttribute('height', String(Math.ceil(box.height)));
		svg.setAttribute('role', 'img');
		svg.setAttribute('aria-label', value.label);
		svg.style.cssText = value.preview
			? 'display:block;max-width:none;height:auto;margin:auto'
			: 'display:block;max-width:100%;height:auto;margin:auto';
		root.replaceChildren(svg, motionStyle);
		const current = ++revision;
		void node.ownerDocument.fonts.ready.then(() => {
			if (current === revision && svg.isConnected && box.width > 0 && box.height > 0)
				value.onready?.();
		});
	}
	update(options);
	return {
		update,
		destroy() {
			revision++;
			unsubscribe?.();
			delete node.dataset.diagramMotion;
			root.replaceChildren();
		}
	};
}
