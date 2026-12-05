import type { ChatMessageTimings } from '$lib/types/chat';

const finite = (value: number | undefined) =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** Counts and durations may be displayed, but NEVER used to derive backend rates. */
export function getProviderStatistics(
	provider: NonNullable<ChatMessageTimings['provider']>,
	view: 'reading' | 'generation'
): { tokens?: number; timeMs?: number; tokensPerSecond?: number; approximate?: boolean } {
	const metric = (name: string, unit: 'ms' | 'tokens/s') =>
		finite(
			provider.metrics?.find(
				(item) =>
					item.name === name &&
					item.unit === unit &&
					item.source === 'backend' &&
					item.available === true &&
					finite(item.value) !== undefined
			)?.value
		);
	return view === 'reading'
		? {
				tokens: finite(provider.usage?.promptTokens),
				timeMs: metric('promptTime', 'ms'),
				tokensPerSecond: metric('promptTokensPerSecond', 'tokens/s')
			}
		: {
				tokens: finite(provider.usage?.completionTokens),
				timeMs: metric('generationTime', 'ms'),
				tokensPerSecond: metric('tokensPerSecond', 'tokens/s')
			};
}

export function getMessageStatistics(
	timings: ChatMessageTimings | undefined,
	view: 'reading' | 'generation'
) {
	const provider = timings?.provider ? getProviderStatistics(timings.provider, view) : {};
	const native = view === 'reading' ? timings?.prompt_per_second : timings?.predicted_per_second;
	// Native terminal zeroes are placeholders; explicit backend metric zero is valid.
	const rate =
		provider.tokensPerSecond ?? (finite(native) !== undefined && native! > 0 ? native : undefined);
	return {
		tokens:
			provider.tokens ?? finite(view === 'reading' ? timings?.prompt_n : timings?.predicted_n),
		timeMs:
			provider.timeMs ?? finite(view === 'reading' ? timings?.prompt_ms : timings?.predicted_ms),
		tokensPerSecond: rate
	};
}

/** Sparse terminal payloads preserve PP and TG independently, including provenance. */
export function mergeGenerationTimings(
	previous: ChatMessageTimings | undefined,
	next: ChatMessageTimings | undefined
): ChatMessageTimings | undefined {
	if (!next) return previous;
	const merged = {
		...previous,
		...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined))
	} as ChatMessageTimings;
	if (
		!(finite(next.context_total) !== undefined && next.context_total! > 0) &&
		finite(previous?.context_total) !== undefined &&
		previous!.context_total! > 0
	) {
		merged.context_total = previous?.context_total;
	}
	for (const key of [
		'prompt_per_second',
		'predicted_per_second',
		'prompt_n',
		'prompt_ms',
		'predicted_n',
		'predicted_ms'
	] as const) {
		if (
			!(finite(next[key]) !== undefined && next[key]! > 0) &&
			finite(previous?.[key]) !== undefined &&
			previous![key]! > 0
		)
			merged[key] = previous?.[key];
	}
	if (previous?.provider || next.provider) {
		const metrics = new Map(
			(previous?.provider?.metrics ?? []).map((metric) => [
				JSON.stringify([metric.name, metric.unit, metric.source]),
				metric
			])
		);
		for (const metric of next.provider?.metrics ?? []) {
			const key = JSON.stringify([metric.name, metric.unit, metric.source]);
			if ((metric.available === true && finite(metric.value) !== undefined) || !metrics.has(key))
				metrics.set(key, metric);
		}
		merged.provider = { ...previous?.provider, ...next.provider, metrics: [...metrics.values()] };
	}
	return merged;
}

/** Only the caller's selected branch. A tool round is not another user prompt. */
export function projectReportedRates(
	messages: readonly Pick<import('$lib/types/database').DatabaseMessage, 'role' | 'timings'>[]
) {
	let prompt: number | null = null;
	let generation: number | null = null;
	let firstAssistant = true;
	for (const message of messages) {
		if (message.role === 'user') firstAssistant = true;
		if (message.role !== 'assistant') continue;
		if (firstAssistant) {
			prompt = getMessageStatistics(message.timings, 'reading').tokensPerSecond ?? prompt;
			firstAssistant = false;
		}
		generation = getMessageStatistics(message.timings, 'generation').tokensPerSecond ?? generation;
	}
	return { prompt, generation };
}

/** Request-level PP belongs to the first turn, never to a later tool prompt.
 * The first turn's terminal timings are accepted before constructing aggregates. */
export function preserveInitialPromptTimings(
	initial: ChatMessageTimings | undefined,
	aggregate: ChatMessageTimings | undefined
): ChatMessageTimings | undefined {
	if (!aggregate) return initial;
	return {
		...aggregate,
		prompt_per_second: initial?.prompt_per_second,
		...(aggregate.provider || initial?.provider
			? {
					provider: {
						...aggregate.provider,
						metrics: [
							...(aggregate.provider?.metrics ?? []).filter(
								(metric) => metric.name !== 'promptTokensPerSecond'
							),
							...(initial?.provider?.metrics ?? []).filter(
								(metric) => metric.name === 'promptTokensPerSecond'
							)
						]
					}
				}
			: {})
	};
}

/** Shared presentation projection. Visibility/monitoring cannot erase history,
 * and a live request from an unselected branch cannot supply a current PP. */
export function projectComposerRates(
	messages: readonly Pick<
		import('$lib/types/database').DatabaseMessage,
		'id' | 'role' | 'timings'
	>[],
	live: { messageId: string; promptPerSecond: number | null; tokensPerSecond: number | null } | null
) {
	const history = projectReportedRates(messages);
	const current =
		live && (!live.messageId || messages.some((message) => message.id === live.messageId))
			? live
			: null;
	return {
		prompt: {
			tokensPerSecond: current?.promptPerSecond ?? history.prompt,
			current: current?.promptPerSecond != null
		},
		generation: {
			tokensPerSecond: current?.tokensPerSecond ?? history.generation,
			current: current?.tokensPerSecond != null
		}
	};
}
