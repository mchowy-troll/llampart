import { describe, expect, it } from 'vitest';
import { readMotionDuration, readMotionEasing, revealOpacity } from '$lib/motion/timing';

function node(value: string) {
	return {
		ownerDocument: {
			defaultView: { getComputedStyle: () => ({ getPropertyValue: () => value }) }
		}
	} as unknown as Element;
}

describe('shared motion tokens', () => {
	it('reads seconds/milliseconds and preserves explicit zero', () => {
		expect(readMotionDuration(node('0.3s'), 'dialog')).toBe(300);
		expect(readMotionDuration(node('700ms'), 'conversation')).toBe(700);
		expect(readMotionDuration(node('0ms'), 'dialog')).toBe(0);
	});

	it('uses central defaults for missing/invalid durations', () => {
		for (const value of ['', '-2ms', '300oops', 'NaNms']) {
			expect(readMotionDuration(node(value), 'dialog')).toBe(300);
			expect(readMotionDuration(node(value), 'conversation')).toBe(700);
		}
		expect(readMotionDuration(node(''), 'menu')).toBe(100);
	});

	it('uses the same CSS curve for HTML and live text', () => {
		expect(readMotionEasing(node('linear'), 'text-easing')).toBe('linear');
		expect(revealOpacity(0.25, 'linear')).toBe(0.25);
		expect(revealOpacity(0.25)).toBeCloseTo(
			revealOpacity(0.25, 'cubic-bezier(0.42, 0, 0.58, 1)'),
			6
		);
		expect(readMotionEasing(node('not-an-easing'))).toBe('ease-out');
	});
});
