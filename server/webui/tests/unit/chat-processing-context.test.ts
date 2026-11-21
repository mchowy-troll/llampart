import { describe, expect, it, vi } from 'vitest';
import { resolveHistoricalContextTotal } from '$lib/stores/chat.svelte';
import {
	liveInferenceStore,
	backendGenerationRate,
	mergeGenerationTimings
} from '$lib/stores/live-inference.svelte';

describe('historical chat context total', () => {
	it('keeps persisted model A context after reload and selection of model B', () => {
		const getModelContextSize = vi.fn((model: string) => (model === 'model-b' ? 65536 : null));
		const restoredMessage = JSON.parse(
			JSON.stringify({ model: 'model-a', timings: { context_total: 8192 } })
		);

		expect(resolveHistoricalContextTotal(restoredMessage, getModelContextSize)).toBe(8192);
		expect(getModelContextSize).not.toHaveBeenCalled();
	});

	it('uses the message model for legacy timings', () => {
		const getModelContextSize = vi.fn((model: string) => (model === 'model-a' ? 4096 : null));

		expect(
			resolveHistoricalContextTotal(
				{ model: 'model-a', timings: { prompt_n: 12, predicted_n: 4 } },
				getModelContextSize
			)
		).toBe(4096);
		expect(getModelContextSize).toHaveBeenCalledWith('model-a');
	});

	it('returns null when the historical message has no model', () => {
		const getModelContextSize = vi.fn(() => 32768);

		expect(
			resolveHistoricalContextTotal(
				{ model: undefined, timings: { prompt_n: 12, predicted_n: 4 } },
				getModelContextSize
			)
		).toBeNull();
		expect(getModelContextSize).not.toHaveBeenCalled();
	});
});

describe('request-owned inference measurements', () => {
	it('retains the last backend metric on empty events and rejects callbacks after Stop', async () => {
		const controller = new AbortController();
		await liveInferenceStore.withRequest(
			'measurement-test',
			controller.signal,
			() => true,
			async (callbacks) => {
				callbacks.onTimings?.({ predicted_per_second: 35 });
				expect(liveInferenceStore.getRate('measurement-test')?.tokensPerSecond).toBe(35);
				callbacks.onTimings?.();
				expect(liveInferenceStore.getRate('measurement-test')?.tokensPerSecond).toBe(35);
				controller.abort();
				callbacks.onTimings?.({ predicted_per_second: 999 });
				expect(liveInferenceStore.getRate('measurement-test')).toBeNull();
			}
		);
		expect(liveInferenceStore.getRate('measurement-test')).toBeNull();
	});
	it('persists genuine backend provenance across sparse normalized terminal events', () => {
		const previous = {
			predicted_n: 20,
			provider: {
				metrics: [
					{
						name: 'tokensPerSecond' as const,
						source: 'backend' as const,
						value: 35,
						unit: 'tokens/s' as const,
						available: true
					}
				]
			}
		};
		const next = {
			provider: {
				metrics: [
					{
						name: 'tokensPerSecond' as const,
						source: 'browser' as const,
						value: 999,
						unit: 'tokens/s' as const,
						available: true
					}
				]
			}
		};
		const merged = mergeGenerationTimings(previous, next);
		expect(backendGenerationRate(merged)).toBe(35);
		expect(merged?.provider?.metrics?.[0].source).toBe('backend');
		expect(backendGenerationRate({ predicted_n: -10, predicted_ms: -1 })).toBeUndefined();
	});
});
