import type { DatabaseMessage } from '$lib/types/database';

type ContextMessage = Pick<DatabaseMessage, 'model' | 'timings' | 'modelInfo'>;
const nonnegative = (value: unknown): value is number =>
	typeof value === 'number' && Number.isFinite(value) && value >= 0;
const positive = (value: unknown): value is number => nonnegative(value) && value > 0;

/** A historical limit belongs to the measured model, never the selected model. */
export function resolveHistoricalContextTotal(
	message: ContextMessage,
	getModelContextSize: (model: string) => number | null
): number | null {
	if (positive(message.timings?.context_total)) return message.timings.context_total;
	if (positive(message.modelInfo?.contextSize)) return message.modelInfo.contextSize;
	const model = message.modelInfo?.requestedModelId ?? message.modelInfo?.modelId ?? message.model;
	const limit = model ? getModelContextSize(model) : null;
	return positive(limit) ? limit : null;
}

/** One projection for live, Stop and reload. Callers supply only the selected
 * conversation path. Sparse/rate-only terminal records cannot erase a receipt.
 * Live timings are already merged into these same message-owned records. */
export function projectMessageContext(
	messages: readonly (ContextMessage & Pick<DatabaseMessage, 'role'>)[],
	model: string | null,
	getModelContextSize: (model: string) => number | null = () => null
) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		const measuredModel =
			message.modelInfo?.requestedModelId ?? message.modelInfo?.modelId ?? message.model;
		if (message.role !== 'assistant' || (model && measuredModel !== model)) continue;
		const timings = message.timings;
		if (!timings) continue;
		const total = resolveHistoricalContextTotal(message, getModelContextSize);
		if (total === null) continue;
		const usage = timings.provider?.usage;
		let used: number;
		if (nonnegative(usage?.promptTokens)) {
			// Provider prompt usage includes cached tokens.
			if (usage.completionTokens !== undefined && !nonnegative(usage.completionTokens)) continue;
			used = usage.promptTokens + (usage.completionTokens ?? 0);
		} else {
			if (!nonnegative(timings.prompt_n)) continue;
			if (timings.cache_n !== undefined && !nonnegative(timings.cache_n)) continue;
			if (timings.predicted_n !== undefined && !nonnegative(timings.predicted_n)) continue;
			used = timings.prompt_n + (timings.cache_n ?? 0) + (timings.predicted_n ?? 0);
		}
		// Native terminal zeroes are placeholders, not a new context measurement.
		if (!positive(used)) continue;
		return { used, total, percent: Math.round((used / total) * 100) };
	}
	return null;
}
