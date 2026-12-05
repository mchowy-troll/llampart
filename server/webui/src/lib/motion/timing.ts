/** Adapt only to rendered commits. No transport/token-rate input and no delays. */
export const MOTION_WORK_BUDGET = { clocks: 64, wrappers: 256 } as const;

export function readMotionDuration(
	node: Element,
	token: 'text-reveal' | 'content' | 'menu',
	fallback: number
): number {
	const css = node.ownerDocument?.defaultView?.getComputedStyle(node);
	const value = css?.getPropertyValue(`--llampart-motion-${token}`).trim();
	if (!value) return fallback;
	const number = Number.parseFloat(value);
	return Number.isFinite(number) && number >= 0
		? number * (value.endsWith('ms') ? 1 : 1000)
		: fallback;
}

export class RevealTiming {
	private base = 550;
	setBaseDuration(value: number) {
		if (Number.isFinite(value) && value > 0) this.base = value;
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
		return Math.max(Math.min(80, this.base), this.base / burst / uneven);
	}
}

/** CSS ease-in-out, evaluated on the original clock (not a restarted transition). */
export function revealOpacity(progress: number): number {
	const x = Math.max(0, Math.min(1, progress));
	let lo = 0,
		hi = 1;
	for (let i = 0; i < 16; i++) {
		const t = (lo + hi) / 2;
		const bx = 3 * (1 - t) ** 2 * t * 0.42 + 3 * (1 - t) * t ** 2 * 0.58 + t ** 3;
		if (bx < x) lo = t;
		else hi = t;
	}
	const t = (lo + hi) / 2;
	return x === 0 || x === 1 ? x : 3 * (1 - t) * t ** 2 + t ** 3;
}
