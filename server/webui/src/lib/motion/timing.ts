/** Adapt only to rendered commits. No transport/token-rate input and no delays. */
export const MOTION_WORK_BUDGET = { clocks: 64, wrappers: 256 } as const;
export const CONVERSATION_ENTRY = { safetyMs: 3000, marginRatio: 0.5 } as const;

export const VISUALIZATION_ENTRY = {
	bar: 1000,
	categoryGap: 120,
	seriesGap: 80,
	line: 1200,
	slice: 760,
	sliceGap: 120,
	point: 400,
	fade: 760,
	maximum: 2600,
	markLimit: 60,
	easing: 'cubic-bezier(.2,.8,.2,1)',
	lineEasing: 'ease-out'
} as const;

export const VISUALIZATION_FOCUS = {
	dim: 0.3,
	nodeDim: 0.45,
	mark: 0.9,
	lift: 1.03
} as const;

/** CSS tokens own presentation; these defaults serve missing styles/terminal tests. */
export const MOTION_DURATION = {
	'text-reveal': 550,
	content: 180,
	menu: 100,
	dialog: 300,
	conversation: 700,
	wallpaper: 600,
	splash: 300,
	'splash-short': 200,
	'splash-delay': 200,
	'splash-long-delay': 400,
	'chart-tooltip': 90,
	'chart-hover': 120,
	'chart-slice': 140,
	'screen-composer': 150,
	'screen-form': 250,
	screen: 300,
	'screen-delay': 300,
	hover: 200,
	'image-hover': 300,
	'agentic-hover': 100,
	'layout-min': 80
} as const;
export type MotionDurationToken = keyof typeof MOTION_DURATION;

export const MOTION_EASING = {
	easing: 'ease-out',
	'text-easing': 'ease-in-out',
	'wallpaper-easing': 'ease-in-out',
	'hover-easing': 'ease',
	'transition-easing': 'linear'
} as const;

/** CSS time in milliseconds; accepts both `225ms` and minified `.225s`. */
export function parseCssDuration(value: string): number | undefined {
	const match = /^(\d*\.?\d+)(ms|s)$/.exec(value.trim());
	return match ? Number(match[1]) * (match[2] === 'ms' ? 1 : 1000) : undefined;
}

export function readMotionDuration(node: Element, token: MotionDurationToken): number {
	const fallback = MOTION_DURATION[token];
	const css = node.ownerDocument?.defaultView?.getComputedStyle(node);
	const value = css?.getPropertyValue(`--llampart-motion-${token}`);
	return parseCssDuration(value ?? '') ?? fallback;
}

export function readMotionEasing(node: Element, token: keyof typeof MOTION_EASING = 'easing') {
	const value = node.ownerDocument?.defaultView
		?.getComputedStyle(node)
		.getPropertyValue(`--llampart-motion-${token}`)
		.trim();
	return value && easingPoints(value) ? value : MOTION_EASING[token];
}

export class RevealTiming {
	private base: number = MOTION_DURATION['text-reveal'];
	private minimum: number = MOTION_DURATION['layout-min'];
	setBaseDuration(value: number, minimum: number = MOTION_DURATION['layout-min']) {
		if (Number.isFinite(value) && value > 0) this.base = value;
		if (Number.isFinite(minimum) && minimum >= 0) this.minimum = minimum;
	}
	private last = 0;
	private cadence = 0;
	next(now: number, graphemes: number): number {
		const gap = this.last ? Math.max(1, now - this.last) : 0;
		const irregularity = gap && this.cadence ? Math.abs(gap - this.cadence) / this.cadence : 0;
		if (gap) this.cadence += (gap - this.cadence) * 0.25;
		this.last = now;
		// A quiet small commit always recovers the full wave; history size is irrelevant.
		const burst = Math.max(1, graphemes / 160);
		const uneven = graphemes > 48 ? 1 + Math.min(irregularity, 2) * 0.35 : 1;
		return Math.max(Math.min(this.minimum, this.base), this.base / burst / uneven);
	}
}

const NAMED_EASING_POINTS: Record<string, number[]> = {
	linear: [0, 0, 1, 1],
	ease: [0.25, 0.1, 0.25, 1],
	'ease-in': [0.42, 0, 1, 1],
	'ease-out': [0, 0, 0.58, 1],
	'ease-in-out': [0.42, 0, 0.58, 1]
};
function easingPoints(value: string): number[] | undefined {
	if (Array.isArray(NAMED_EASING_POINTS[value])) return NAMED_EASING_POINTS[value];
	const match = /^cubic-bezier\(([^)]+)\)$/.exec(value);
	const points = match?.[1].split(',').map(Number);
	return points?.length === 4 &&
		points.every(Number.isFinite) &&
		points[0] >= 0 &&
		points[0] <= 1 &&
		points[2] >= 0 &&
		points[2] <= 1
		? points
		: undefined;
}

/** CSS easing evaluated on the original clock, shared by HTML and live spans. */
export function revealOpacity(
	progress: number,
	easing: string = MOTION_EASING['text-easing']
): number {
	const x = Math.max(0, Math.min(1, progress));
	if (easing === 'linear') return x;
	const [x1, y1, x2, y2] = easingPoints(easing) ?? easingPoints(MOTION_EASING['text-easing'])!;
	let lo = 0,
		hi = 1;
	for (let i = 0; i < 16; i++) {
		const t = (lo + hi) / 2;
		const bx = 3 * (1 - t) ** 2 * t * x1 + 3 * (1 - t) * t ** 2 * x2 + t ** 3;
		if (bx < x) lo = t;
		else hi = t;
	}
	const t = (lo + hi) / 2;
	return x === 0 || x === 1 ? x : 3 * (1 - t) ** 2 * t * y1 + 3 * (1 - t) * t ** 2 * y2 + t ** 3;
}
