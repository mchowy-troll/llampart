import { SvelteMap } from 'svelte/reactivity';
import type { SettingsChatServiceOptions } from '$lib/types/settings';
import type { ChatMessageTimings } from '$lib/types/chat';

/** Preserve metric provenance: no browser-estimated throughput or invented tokens. */
export function backendGenerationRate(timings?: ChatMessageTimings): number | undefined {
	const positive = (value: unknown): value is number =>
		typeof value === 'number' && Number.isFinite(value) && value > 0;
	const rate = timings?.provider
		? timings.provider.metrics?.find(
				(metric) =>
					metric.name === 'tokensPerSecond' && metric.source === 'backend' && metric.available
			)?.value
		: positive(timings?.predicted_per_second)
			? timings.predicted_per_second
			: positive(timings?.predicted_ms) && positive(timings?.predicted_n)
				? (timings.predicted_n / timings.predicted_ms) * 1000
				: undefined;
	return positive(rate) ? rate : undefined;
}

/** Sparse/terminal events must not erase the last genuine measurement of this request. */
export function mergeGenerationTimings(
	previous: ChatMessageTimings | undefined,
	next: ChatMessageTimings | undefined
): ChatMessageTimings | undefined {
	if (!next) return previous;
	const rate = backendGenerationRate(next) ?? backendGenerationRate(previous);
	const merged = {
		...previous,
		...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined))
	} as ChatMessageTimings;
	for (const key of ['predicted_n', 'predicted_ms'] as const) {
		if (!(Number(next[key]) > 0) && Number(previous?.[key]) > 0) merged[key] = previous?.[key];
	}
	if (rate !== undefined) merged.predicted_per_second = rate;
	if (next.provider && previous?.provider) {
		merged.provider = { ...previous.provider, ...next.provider };
		if (
			backendGenerationRate(next) === undefined &&
			backendGenerationRate(previous) !== undefined
		) {
			merged.provider.metrics = [
				...(next.provider.metrics ?? []).filter((metric) => metric.name !== 'tokensPerSecond'),
				...(previous.provider.metrics ?? []).filter((metric) => metric.name === 'tokensPerSecond')
			];
		}
	}
	return merged;
}

/** Request-local throughput only. Never context occupancy or persisted response statistics. */
class LiveInferenceStore {
	private requests = new SvelteMap<
		string,
		{ owner: symbol; isCurrent: () => boolean; tokensPerSecond: number | null }
	>();

	getRate(conversationId: string | undefined): { tokensPerSecond: number | null } | null {
		const request = conversationId ? this.requests.get(conversationId) : undefined;
		return request?.isCurrent() ? { tokensPerSecond: request.tokensPerSecond } : null;
	}

	async withRequest<T>(
		conversationId: string,
		signal: AbortSignal,
		isCurrent: () => boolean,
		run: (
			callbacks: Pick<SettingsChatServiceOptions, 'onTimings' | 'onProviderResult'>
		) => Promise<T>
	): Promise<T> {
		const owner = Symbol();
		const current = () => !signal.aborted && isCurrent();
		const clear = () => {
			if (this.requests.get(conversationId)?.owner === owner) this.requests.delete(conversationId);
		};
		if (current())
			this.requests.set(conversationId, { owner, isCurrent: current, tokensPerSecond: null });
		signal.addEventListener('abort', clear, { once: true });
		try {
			return await run({
				onTimings: (timings) => {
					if (this.requests.get(conversationId)?.owner !== owner || !current()) return;
					// Normalized provider usage may contain browser estimates. Accept only a
					// backend metric, or native backend timings, never estimated token counts.
					const rate = backendGenerationRate(timings);
					if (rate === undefined) return;
					this.requests.set(conversationId, {
						owner,
						isCurrent: current,
						tokensPerSecond: rate
					});
				},
				onProviderResult: (event) => {
					if (event.done || event.finishReason || event.refusal || event.status) clear();
				}
			});
		} finally {
			clear();
			signal.removeEventListener('abort', clear);
		}
	}
}

export const liveInferenceStore = new LiveInferenceStore();
