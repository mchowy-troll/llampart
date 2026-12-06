import { describe, expect, it } from 'vitest';
import {
	checkpointToMessageUpdate,
	serializeToolCalls
} from '$lib/services/chat-stream-persistence';
import { isSuccessfulFinishReason } from '$lib/services/providers/provider-capabilities';
import type { ChatStreamCheckpoint } from '$lib/types/settings';

describe('stream persistence projections', () => {
	it('preserves the checkpoint cursor and does not invent absent timings', () => {
		const checkpoint: ChatStreamCheckpoint = {
			content: 'Answer',
			reasoningContent: '',
			toolCalls: [],
			bytesReceived: 42,
			streamIdentity: 'stream'
		};
		const before = structuredClone(checkpoint);
		expect(checkpointToMessageUpdate(checkpoint, undefined)).toEqual({
			content: 'Answer',
			reasoningContent: undefined,
			toolCalls: '',
			providerContinuation: undefined,
			streamCheckpoint: { streamIdentity: 'stream', bytesReceived: 42 }
		});
		expect(checkpointToMessageUpdate(checkpoint, undefined, true)).toHaveProperty(
			'timings',
			undefined
		);
		expect(checkpoint).toEqual(before);
	});

	it('retains the distinction between empty checkpoint calls and live call arrays', () => {
		expect(serializeToolCalls(undefined)).toBe('');
		expect(serializeToolCalls([])).toBe('');
		expect(serializeToolCalls([], '[]')).toBe('[]');
		const calls = [{ id: 'tool', function: { name: 'test', arguments: '{}' } }];
		expect(serializeToolCalls(calls)).toBe(JSON.stringify(calls));
	});

	it('recognizes exactly the existing successful terminal reasons', () => {
		for (const reason of ['stop', 'end_turn', 'completed'])
			expect(isSuccessfulFinishReason(reason)).toBe(true);
		for (const reason of ['', 'length', 'tool_calls', 'error', 'cancelled'])
			expect(isSuccessfulFinishReason(reason)).toBe(false);
	});
});
