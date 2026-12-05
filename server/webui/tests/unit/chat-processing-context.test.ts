import '../fixtures/verified-backend';
import { describe, expect, it, vi } from 'vitest';
import { resolveHistoricalContextTotal } from '$lib/stores/chat.svelte';
import {
	liveInferenceStore,
	backendGenerationRate,
	mergeGenerationTimings
} from '$lib/stores/live-inference.svelte';
import { ChatService } from '$lib/services/chat.service';
import { settingsStore } from '$lib/stores/settings.svelte';
import { projectComposerRates, preserveInitialPromptTimings } from '$lib/utils/provider-statistics';
import type { ChatMessageTimings } from '$lib/types/chat';
import { projectMessageContext } from '$lib/utils/context-statistics';

describe('selected message-owned context projection', () => {
	const answer = (model: string, timings: ChatMessageTimings) => ({
		role: 'assistant' as const,
		model,
		timings
	});
	it('keeps A through sparse B/new request, accepts B, keeps it after Stop/terminal C', () => {
		const a = answer('A', { context_total: 8192, prompt_n: 100, cache_n: 10, predicted_n: 20 });
		const b = answer('A', { predicted_per_second: 10 });
		const branch = [a, b];
		expect(projectMessageContext(branch, 'A')).toEqual({ used: 130, total: 8192, percent: 2 });
		b.timings = mergeGenerationTimings(b.timings, {
			context_total: 8192,
			prompt_n: 200,
			predicted_n: 30
		})!;
		expect(projectMessageContext(branch, 'A')?.used).toBe(230);
		b.timings = mergeGenerationTimings(b.timings, {
			context_total: NaN,
			prompt_n: 0,
			predicted_n: 0
		})!;
		expect(projectMessageContext(branch, 'A')?.used).toBe(230);
		branch.push(answer('A', { context_total: 0, prompt_n: 0 }));
		expect(projectMessageContext(branch, 'A')?.used).toBe(230);
		expect(projectMessageContext(branch.slice(0, 1), 'A')?.used).toBe(130);
		expect(projectMessageContext(branch, 'B')).toBeNull();
		expect(projectMessageContext([], 'A')).toBeNull();
	});
	it('never invents a denominator or uses malformed/rate-only records', () => {
		const lookup = vi.fn((name: string) => (name === 'A' ? 4096 : null));
		expect(projectMessageContext([answer('A', { prompt_n: 10 })], 'A', lookup)?.total).toBe(4096);
		expect(lookup).toHaveBeenCalledWith('A');
		for (const timings of [
			{ context_total: Infinity, prompt_n: 10 },
			{ context_total: 100, prompt_n: NaN },
			{ context_total: 100, predicted_n: 10 },
			{ context_total: 100, prompt_n: 10, cache_n: -1 }
		])
			expect(projectMessageContext([answer('A', timings)], 'A')).toBeNull();
	});
	it('uses provider usage without counting cache twice', () => {
		expect(
			projectMessageContext(
				[
					answer('A', {
						context_total: 1000,
						provider: { usage: { promptTokens: 100, cachedTokens: 80, completionTokens: 20 } }
					})
				],
				'A'
			)?.used
		).toBe(120);
	});
});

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
	it('persists PP A through completion, B without PP, PP B, dispose and a serialized reload of the selected branch', async () => {
		const previousFetch = globalThis.fetch;
		const previousConfig = { ...settingsStore.config };
		const branch: {
			id: string;
			role: 'user' | 'assistant' | 'tool';
			timings?: ChatMessageTimings;
		}[] = [
			{ id: 'user-A', role: 'user' },
			{ id: 'answer-A', role: 'assistant' }
		];
		const durable = new Map<string, string>();
		const rates = () => projectComposerRates(branch, liveInferenceStore.getRate('pp-durability'));
		const send = async (id: string, pp: number, tg: number) => {
			const message = branch.find((item) => item.id === id)!;
			const request = liveInferenceStore.beginRequest(
				'pp-durability',
				new AbortController().signal,
				() => true,
				() => id
			);
			// A new live request with no measurements may not erase the last PP.
			if (id === 'answer-B')
				expect(rates().prompt).toEqual({ tokensPerSecond: 123, current: false });
			const records = [
				{ choices: [{ delta: { content: 'answer' } }], timings: { prompt_per_second: pp } },
				{ choices: [], timings: { predicted_per_second: tg } },
				{
					choices: [],
					timings: { prompt_per_second: 0, predicted_per_second: 0 },
					usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 }
				}
			];
			const raw =
				records.map((record) => `data: ${JSON.stringify(record)}\n\n`).join('') +
				'data: [DONE]\n\n';
			globalThis.fetch = vi
				.fn()
				.mockResolvedValue(new Response(raw, { headers: { 'Content-Type': 'text/event-stream' } }));
			let merged: ChatMessageTimings | undefined;
			try {
				await ChatService.sendMessage([{ role: 'user', content: 'synthetic' }], {
					stream: true,
					model: 'synthetic-model',
					onTimings(timings) {
						merged = mergeGenerationTimings(merged, timings);
						request.onTimings(timings);
						message.timings = merged;
						if (timings?.prompt_per_second === pp)
							expect(rates().prompt).toEqual({ tokensPerSecond: pp, current: true });
					},
					async onStreamCheckpoint(snapshot) {
						await Promise.resolve(); // awaited persistence barrier, not component-local memory
						message.timings = snapshot.timings;
						durable.set(id, JSON.stringify(message));
					},
					onComplete(_content, _reasoning, timings) {
						message.timings = mergeGenerationTimings(merged, timings);
						durable.set(id, JSON.stringify(message));
					}
				});
			} finally {
				request.dispose();
			}
		};
		try {
			settingsStore.config = { ...previousConfig, apiProvider: 'llama-server' };
			expect(rates().prompt.tokensPerSecond).toBeNull();
			await send('answer-A', 123, 20);
			expect(rates().prompt).toEqual({ tokensPerSecond: 123, current: false });
			branch.push({ id: 'user-B', role: 'user' }, { id: 'answer-B', role: 'assistant' });
			expect(rates().prompt).toEqual({ tokensPerSecond: 123, current: false });
			await send('answer-B', 456, 30);
			expect(rates().prompt).toEqual({ tokensPerSecond: 456, current: false });
			const reloaded = branch.map((message) =>
				durable.has(message.id)
					? JSON.parse(durable.get(message.id)!)
					: JSON.parse(JSON.stringify(message))
			);
			expect(projectComposerRates(reloaded, null).prompt).toEqual({
				tokensPerSecond: 456,
				current: false
			});
			expect(projectComposerRates(reloaded.slice(0, 2), null).prompt.tokensPerSecond).toBe(123);
			// A selected sibling/fork never receives B's current measurement.
			expect(
				projectComposerRates([], {
					messageId: 'answer-B',
					promptPerSecond: 456,
					tokensPerSecond: 30
				}).prompt.tokensPerSecond
			).toBeNull();
			// Agentic aggregate preserves request PP, not a later tool prompt.
			const first = reloaded.at(-1)!.timings;
			const aggregate = preserveInitialPromptTimings(first, {
				prompt_per_second: 999,
				predicted_per_second: 40
			});
			expect(aggregate?.prompt_per_second).toBe(456);
		} finally {
			globalThis.fetch = previousFetch;
			settingsStore.config = previousConfig;
		}
	});
	it('keeps PP/TG independent through finishReason and protects a replacement owner/turn', async () => {
		const first = new AbortController();
		let id = 'assistant-1';
		const a = liveInferenceStore.beginRequest(
			'independent',
			first.signal,
			() => true,
			() => id
		);
		a.onTimings({ prompt_per_second: 100 });
		expect(liveInferenceStore.getRate('independent')).toMatchObject({
			promptPerSecond: 100,
			tokensPerSecond: null
		});
		a.onTimings({ predicted_per_second: 20 });
		id = 'assistant-2';
		a.onTimings({ prompt_per_second: 999, predicted_per_second: 25 });
		expect(liveInferenceStore.getRate('independent')).toMatchObject({
			messageId: id,
			promptPerSecond: 100,
			tokensPerSecond: 25
		});
		const second = new AbortController();
		const b = liveInferenceStore.beginRequest(
			'independent',
			second.signal,
			() => true,
			() => 'assistant-new'
		);
		a.onTimings({ prompt_per_second: 9999 });
		a.dispose();
		first.abort();
		expect(liveInferenceStore.getRate('independent')).toMatchObject({
			messageId: 'assistant-new',
			promptPerSecond: null,
			tokensPerSecond: null
		});
		b.onTimings({
			provider: {
				metrics: [
					{
						name: 'tokensPerSecond',
						unit: 'tokens/s',
						source: 'backend',
						available: true,
						value: 0
					}
				]
			}
		});
		expect(liveInferenceStore.getRate('independent')?.tokensPerSecond).toBe(0);
		b.dispose();
		expect(liveInferenceStore.getRate('independent')).toBeNull();
	});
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
	it('exposes backend PP during prompt processing and TG only once the backend reports it', async () => {
		await liveInferenceStore.withRequest(
			'live-footer',
			new AbortController().signal,
			() => true,
			async (callbacks) => {
				callbacks.onTimings?.({ prompt_n: 2048, prompt_ms: 1000 });
				expect(liveInferenceStore.getRate('live-footer')).toMatchObject({
					promptPerSecond: null,
					tokensPerSecond: null
				});
				callbacks.onTimings?.({ prompt_n: 4096, prompt_ms: 2000, prompt_per_second: 2048 });
				expect(liveInferenceStore.getRate('live-footer')).toMatchObject({
					promptPerSecond: 2048,
					tokensPerSecond: null
				});
				callbacks.onTimings?.({ predicted_n: 1, predicted_ms: 20, predicted_per_second: 50 });
				expect(liveInferenceStore.getRate('live-footer')).toMatchObject({
					promptPerSecond: 2048,
					tokensPerSecond: 50
				});
			}
		);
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
