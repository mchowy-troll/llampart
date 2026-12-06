import type { ChatMessageTimings, DatabaseMessage } from '$lib/types';
import type { ChatStreamCheckpoint } from '$lib/types/settings';

export function serializeToolCalls(calls: readonly unknown[] | undefined, empty: '' | '[]' = '') {
	return calls && (calls.length > 0 || empty === '[]') ? JSON.stringify(calls) : '';
}

/** Pure projection only: the store retains leases, ordering and publication. */
export function checkpointToMessageUpdate(
	checkpoint: ChatStreamCheckpoint,
	timings: ChatMessageTimings | undefined,
	includeUndefinedTimings = false
): Partial<DatabaseMessage> {
	return {
		...(checkpoint.streamIdentity
			? {
					streamCheckpoint: {
						streamIdentity: checkpoint.streamIdentity,
						bytesReceived: checkpoint.bytesReceived
					}
				}
			: {}),
		providerContinuation: checkpoint.providerContinuation,
		content: checkpoint.content,
		reasoningContent: checkpoint.reasoningContent || undefined,
		toolCalls: serializeToolCalls(checkpoint.toolCalls),
		...(timings || includeUndefinedTimings ? { timings } : {})
	};
}
