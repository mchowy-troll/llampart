import { describe, expect, it } from 'vitest';
import { isHistoricalPresentation } from '$lib/contexts/message-presentation.context';

describe('one message entrance baseline', () => {
	it('never makes a restored message new when streaming resumes or finishes', () => {
		const restored = { historical: true };
		expect(isHistoricalPresentation(restored)).toBe(true);
		expect(isHistoricalPresentation(restored, { streamingCode: true })).toBe(true);
		expect(isHistoricalPresentation(restored, { streamingCode: false })).toBe(true);
	});

	it('keeps new content animated, but incremental argument code remains a baseline', () => {
		expect(isHistoricalPresentation({ historical: false })).toBe(false);
		expect(isHistoricalPresentation({ historical: false }, { streamingCode: true })).toBe(true);
		expect(isHistoricalPresentation(undefined)).toBe(false);
	});

	it('uses the result origin instead of inheriting its restored parent assistant', () => {
		expect(isHistoricalPresentation({ historical: true }, { live: true })).toBe(false);
		expect(isHistoricalPresentation({ historical: false }, { live: false })).toBe(true);
	});
});
