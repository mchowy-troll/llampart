import { describe, expect, it } from 'vitest';
import {
	getProviderStatistics,
	getMessageStatistics,
	mergeGenerationTimings,
	projectReportedRates
} from '$lib/utils/provider-statistics';
import type { ChatMessageTimings } from '$lib/types/chat';
import { getApiProvider } from '$lib/services/providers';

describe('provider statistics badges', () => {
	it.each(['openai-compatible', 'vllm'] as const)(
		'accepts a rate-only backend extension for %s but never a browser estimate or usage-derived rate',
		(providerId) => {
			const provider = getApiProvider(providerId);
			const data = JSON.stringify({
				choices: [],
				metrics: [
					{
						name: 'promptTokensPerSecond',
						value: 123,
						unit: 'tokens/s',
						source: 'backend',
						available: true
					}
				]
			});
			const event = provider.parseChatCompletionStreamData(data);
			expect(
				getMessageStatistics({ provider: { metrics: event?.usage?.metrics } }, 'reading')
					.tokensPerSecond
			).toBe(123);
			expect(() =>
				provider.parseChatCompletionStreamData(
					JSON.stringify({
						choices: [],
						metrics: [
							{
								name: 'promptTokensPerSecond',
								value: 999,
								unit: 'tokens/s',
								source: 'browser',
								available: true
							}
						]
					})
				)
			).toThrow('without usage');
		}
	);
	it('never derives native PP/TG from n/ms or usage; native rates survive provider usage', () => {
		const timings = {
			prompt_n: 20,
			prompt_ms: 10,
			predicted_n: 50,
			predicted_ms: 100,
			provider: { usage: { promptTokens: 20, completionTokens: 50 } }
		};
		expect(getMessageStatistics(timings, 'reading').tokensPerSecond).toBeUndefined();
		expect(getMessageStatistics(timings, 'generation').tokensPerSecond).toBeUndefined();
		expect(
			getMessageStatistics({ ...timings, prompt_per_second: 123 }, 'reading').tokensPerSecond
		).toBe(123);
		expect(
			getMessageStatistics({ ...timings, predicted_per_second: 45 }, 'generation').tokensPerSecond
		).toBe(45);
		expect(
			getMessageStatistics({ predicted_per_second: 0 }, 'generation').tokensPerSecond
		).toBeUndefined();
	});
	it('merges sparse terminal PP and TG independently without laundering browser metrics into native rates', () => {
		const previous: ChatMessageTimings = { prompt_per_second: 100, predicted_per_second: 20 };
		const next: ChatMessageTimings = {
			prompt_per_second: 0,
			predicted_per_second: 0,
			provider: { usage: { completionTokens: 33 } }
		};
		const merged = mergeGenerationTimings(previous, next);
		expect(getMessageStatistics(merged, 'reading').tokensPerSecond).toBe(100);
		expect(getMessageStatistics(merged, 'generation').tokensPerSecond).toBe(20);
		expect(
			getMessageStatistics(
				{
					provider: {
						metrics: [
							{
								name: 'liveTokensPerSecond',
								unit: 'tokens/s',
								source: 'browser',
								available: true,
								value: 999
							}
						]
					}
				},
				'generation'
			).tokensPerSecond
		).toBeUndefined();
	});
	it('projects two independent last rates from the supplied branch and preserves the first agentic PP', () => {
		const branch: { role: 'user' | 'assistant' | 'tool'; timings?: ChatMessageTimings }[] = [
			{ role: 'user' },
			{ role: 'assistant', timings: { prompt_per_second: 100, predicted_per_second: 20 } },
			{ role: 'tool' },
			{ role: 'assistant', timings: { prompt_per_second: 999, predicted_per_second: 30 } },
			{ role: 'user' },
			{ role: 'assistant' }
		];
		expect(projectReportedRates([])).toEqual({ prompt: null, generation: null });
		expect(projectReportedRates(branch)).toEqual({ prompt: 100, generation: 30 });
		expect(
			projectReportedRates([
				...branch,
				{ role: 'assistant', timings: { prompt_per_second: 500, predicted_per_second: 40 } }
			])
		).toEqual({ prompt: 100, generation: 40 });
		expect(
			projectReportedRates([
				{ role: 'user' },
				{ role: 'assistant', timings: { predicted_per_second: 8 } }
			])
		).toEqual({ prompt: null, generation: 8 });
	});
	const provider: NonNullable<ChatMessageTimings['provider']> = {
		usage: { promptTokens: 79, completionTokens: 12 },
		metrics: [
			{ name: 'generationTime', value: 200, unit: 'ms', source: 'backend', available: true },
			{
				name: 'tokensPerSecond',
				value: 69.98,
				unit: 'tokens/s',
				source: 'backend',
				available: true
			},
			{ name: 'timeToFirstToken', value: 100, unit: 'ms', source: 'backend', available: true },
			{ name: 'elapsedTime', value: 500, unit: 'ms', source: 'browser', available: true }
		]
	};

	it('does not substitute TTFT or browser elapsed time for prompt processing', () => {
		expect(getProviderStatistics(provider, 'reading')).toEqual({
			tokens: 79,
			timeMs: undefined,
			tokensPerSecond: undefined
		});
	});

	it('does not synthesize rates or zero values when metrics are missing', () => {
		expect(getProviderStatistics({ usage: { completionTokens: 12 } }, 'generation')).toEqual({
			tokens: 12,
			timeMs: undefined,
			tokensPerSecond: undefined
		});
	});

	it('preserves reported zeros while rejecting unavailable, non-finite, wrong-unit or browser metrics', () => {
		expect(
			getProviderStatistics(
				{
					usage: { completionTokens: 0 },
					metrics: [
						{ name: 'generationTime', value: 0, unit: 'ms', source: 'backend', available: true },
						{
							name: 'tokensPerSecond',
							value: 0,
							unit: 'tokens/s',
							source: 'backend',
							available: true
						}
					]
				},
				'generation'
			)
		).toEqual({ tokens: 0, timeMs: 0, tokensPerSecond: 0 });
		for (const override of [
			{ source: 'browser' as const },
			{ available: false },
			{ value: NaN },
			{ value: -1 },
			{ unit: 'tokens' as const }
		]) {
			expect(
				getProviderStatistics(
					{
						metrics: [
							{
								name: 'generationTime',
								value: 200,
								unit: 'ms',
								source: 'backend',
								available: true,
								...override
							}
						]
					},
					'generation'
				).timeMs
			).toBeUndefined();
		}
	});
});
