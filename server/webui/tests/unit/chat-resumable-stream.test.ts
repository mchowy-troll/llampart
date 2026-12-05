import '../fixtures/verified-backend';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatService } from '$lib/services/chat.service';
import { MessageRole } from '$lib/enums';
import type { ResumableStreamState } from '$lib/utils/resumable-stream-state';
import { createSourceFingerprint } from '$lib/utils/resumable-stream-state';
import { RESUMABLE_STREAM_STATE_TTL_MS } from '$lib/utils/resumable-stream-state';
import { saveResumableStreamState } from '$lib/utils/resumable-stream-state';
import { API_PROVIDER_IDS } from '$lib/constants/api-providers';
import { settingsStore } from '$lib/stores/settings.svelte';
import { chatStore } from '$lib/stores/chat.svelte';
import { conversationsStore } from '$lib/stores/conversations.svelte';
import { DatabaseService } from '$lib/services/database.service';
import type { DatabaseMessage } from '$lib/types/database';
import { projectComposerRates } from '$lib/utils/provider-statistics';
import type { ChatStreamCheckpoint } from '$lib/types/settings';

const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;
const originalConfig = { ...settingsStore.config };
type ResponseStreamReader = ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>;

function streamResponse(raw: string): Response {
	return new Response(encoder.encode(raw), {
		status: 200,
		headers: { 'Content-Type': 'text/event-stream' }
	});
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	settingsStore.config = { ...originalConfig };
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('ChatService resumable streams', () => {
	it('awaits exactly one durable checkpoint per read, publishes all chunks immediately and reads again only after ack', async () => {
		const values = new Map<string, string>();
		vi.stubGlobal('localStorage', {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => values.delete(key)
		});
		const raw = ['ż', '🙂', 'last']
			.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
			.join('');
		const response = streamResponse('');
		const read = vi
			.fn<ResponseStreamReader['read']>()
			.mockResolvedValueOnce({ done: false, value: encoder.encode(raw) })
			.mockImplementationOnce(async () => {
				expect(ChatService.getResumableState('batch-read')?.bytesReceived).toBe(
					encoder.encode(raw).length
				);
				return { done: false, value: encoder.encode('data: [DONE]\n\n') };
			})
			.mockResolvedValueOnce({ done: true, value: undefined });
		vi.spyOn(response.body!, 'getReader').mockReturnValue({
			read,
			cancel: async () => {},
			releaseLock() {},
			closed: Promise.resolve()
		} satisfies ResponseStreamReader);
		globalThis.fetch = vi.fn().mockResolvedValue(response);
		let ack!: () => void;
		const barrier = new Promise<void>((resolve) => {
			ack = resolve;
		});
		const checkpoint = vi.fn().mockImplementationOnce(() => barrier);
		const onChunk = vi.fn();
		const onComplete = vi.fn();
		const running = ChatService.sendMessage(
			[{ role: MessageRole.USER, content: 'hello' }],
			{
				stream: true,
				model: 'model',
				assistantMessageId: 'batch-assistant',
				onChunk,
				onStreamCheckpoint: checkpoint,
				onComplete
			},
			'batch-read'
		);
		await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
		expect(read).toHaveBeenCalledOnce();
		expect(ChatService.getResumableState('batch-read')?.bytesReceived).toBe(0);
		expect(onChunk.mock.calls).toEqual([['ż'], ['🙂'], ['last']]);
		expect(checkpoint.mock.calls[0][0]).toMatchObject({
			content: 'ż🙂last',
			bytesReceived: encoder.encode(raw).length
		});
		ack();
		await running;
		expect(checkpoint).toHaveBeenCalledTimes(2);
		expect(onComplete).toHaveBeenCalledOnce();
	});
	it.each([91, 150])(
		'rehydrates the exact assistant using its durable cursor instead of localStorage cursor %i',
		async (storedOffset) => {
			const state: ResumableStreamState = {
				schemaVersion: 2,
				conversationId: 'durable-window',
				assistantMessageId: 'durable-answer',
				providerId: API_PROVIDER_IDS.LLAMA_SERVER,
				sourceFingerprint: 'sha256:durable',
				streamIdentity: 'durable-stream',
				model: null,
				bytesReceived: storedOffset,
				updatedAt: Date.now()
			};
			const assistant = {
				id: state.assistantMessageId,
				convId: state.conversationId,
				role: MessageRole.ASSISTANT,
				content: 'durably accepted ż🙂',
				timings: { prompt_per_second: 123 },
				streamCheckpoint: { streamIdentity: state.streamIdentity, bytesReceived: 125 }
			} as DatabaseMessage;
			vi.spyOn(ChatService, 'getResumableState').mockReturnValue(state);
			vi.spyOn(ChatService, 'canResumeStream').mockResolvedValue(true);
			vi.spyOn(conversationsStore, 'getConversationMessages').mockResolvedValue([assistant]);
			const update = vi.spyOn(DatabaseService, 'updateMessage').mockResolvedValue(undefined);
			const resume = vi
				.spyOn(ChatService, 'resumeStream')
				.mockImplementation(async (cursor, options) => {
					expect(cursor.bytesReceived).toBe(125);
					expect(options.resumeSeed?.content).toBe(assistant.content);
					expect(options.resumeSeed?.timings?.prompt_per_second).toBe(123);
					await options.onComplete?.(assistant.content + ' next', undefined, {
						predicted_per_second: 45
					});
					return true;
				});
			await chatStore.resumeStreamForChat(state.conversationId);
			expect(resume).toHaveBeenCalledOnce();
			expect(update).toHaveBeenCalledWith(
				assistant.id,
				expect.objectContaining({
					content: 'durably accepted ż🙂 next',
					timings: expect.objectContaining({ prompt_per_second: 123, predicted_per_second: 45 })
				}),
				expect.any(Function)
			);
		}
	);

	it('persists only the accepted UTF-8 prefix once before propagating a later record parse error', async () => {
		const prefix = 'data: {"choices":[{"delta":{"content":"ż🙂"}}]}\n\n';
		globalThis.fetch = vi.fn().mockResolvedValue(streamResponse(prefix + 'data: {bad-json}\n\n'));
		const checkpoint = vi.fn();
		const complete = vi.fn();
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		await expect(
			ChatService.sendMessage([{ role: MessageRole.USER, content: 'hello' }], {
				stream: true,
				model: 'model',
				onStreamCheckpoint: checkpoint,
				onComplete: complete
			})
		).rejects.toMatchObject({ name: 'StreamProtocolError' });
		expect(checkpoint).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ content: 'ż🙂', bytesReceived: encoder.encode(prefix).length })
		);
		expect(complete).not.toHaveBeenCalled();
		log.mockRestore();
	});

	it('flushes parser.finish and preserves terminal backend timings after finishReason', async () => {
		const raw =
			'data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\n' +
			'data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":4,"total_tokens":24},"timings":{"prompt_per_second":123,"predicted_per_second":45}}\r\r';
		globalThis.fetch = vi.fn().mockResolvedValue(streamResponse(raw + 'data: [DONE]\r\r'));
		const checkpoint = vi.fn();
		const complete = vi.fn();
		await ChatService.sendMessage([{ role: MessageRole.USER, content: 'hello' }], {
			stream: true,
			model: 'model',
			onStreamCheckpoint: checkpoint,
			onComplete: complete
		});
		expect(complete.mock.calls[0][2]).toMatchObject({
			prompt_per_second: 123,
			predicted_per_second: 45
		});
		expect(checkpoint.mock.calls.at(-1)?.[0].bytesReceived).toBe(
			encoder.encode(raw + 'data: [DONE]\r\r').length
		);
	});

	it('does not turn a checkpoint AbortError into a persistence/network failure', async () => {
		globalThis.fetch = vi
			.fn()
			.mockResolvedValue(streamResponse('data: {"choices":[{"delta":{"content":"prefix"}}]}\n\n'));
		const abort = new DOMException('Owner replaced', 'AbortError');
		const onError = vi.fn();
		await expect(
			ChatService.sendMessage([{ role: MessageRole.USER, content: 'hello' }], {
				stream: true,
				model: 'model',
				onStreamCheckpoint: () => {
					throw abort;
				},
				onError
			})
		).resolves.toBeUndefined(); // sendMessage's established cancellation contract
		expect(onError).not.toHaveBeenCalled();
	});
	it('rejects a failed durable barrier without acknowledging its cursor or issuing another read', async () => {
		const values = new Map<string, string>();
		vi.stubGlobal('localStorage', {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => values.delete(key)
		});
		const response = streamResponse('');
		const read = vi.fn<ResponseStreamReader['read']>().mockResolvedValue({
			done: false,
			value: encoder.encode('data: {"choices":[{"delta":{"content":"accepted"}}]}\n\n')
		});
		const cancel = vi.fn<ResponseStreamReader['cancel']>().mockResolvedValue(undefined);
		vi.spyOn(response.body!, 'getReader').mockReturnValue({
			read,
			cancel,
			releaseLock() {},
			closed: Promise.resolve()
		} satisfies ResponseStreamReader);
		globalThis.fetch = vi.fn().mockResolvedValue(response);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const complete = vi.fn();
		await expect(
			ChatService.sendMessage(
				[{ role: MessageRole.USER, content: 'hello' }],
				{
					stream: true,
					model: 'model',
					assistantMessageId: 'failed-assistant',
					onStreamCheckpoint: () => {
						throw new Error('disk unavailable');
					},
					onComplete: complete
				},
				'failed-checkpoint'
			)
		).rejects.toMatchObject({ name: 'StreamCheckpointError' });
		expect(ChatService.getResumableState('failed-checkpoint')?.bytesReceived).toBe(0);
		expect(read).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
		expect(complete).not.toHaveBeenCalled();
	});
	it('never publishes the content/timings of a record rejected for a changed tool ID', async () => {
		settingsStore.config = {
			...originalConfig,
			apiProvider: API_PROVIDER_IDS.OPENAI_COMPATIBLE,
			serverBaseUrl: 'http://synthetic.invalid',
			openAiCompatibleBaseUrl: 'http://synthetic.invalid'
		};
		const record = (delta: unknown, extra = {}) =>
			`data: ${JSON.stringify({ choices: [{ delta }], ...extra })}\n\n`;
		const prefix = record({
			tool_calls: [
				{ index: 0, id: 'tool-A', type: 'function', function: { name: 'f', arguments: '{' } }
			]
		});
		const rejected = record(
			{
				content: 'must-not-publish',
				tool_calls: [{ index: 0, id: 'tool-B', function: { arguments: '}' } }]
			},
			{
				metrics: [
					{
						name: 'promptTokensPerSecond',
						unit: 'tokens/s',
						source: 'backend',
						available: true,
						value: 999
					}
				]
			}
		);
		globalThis.fetch = vi.fn().mockResolvedValue(streamResponse(prefix + rejected));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const onChunk = vi.fn(),
			onTimings = vi.fn(),
			checkpoint = vi.fn();
		await expect(
			ChatService.sendMessage([{ role: MessageRole.USER, content: 'hello' }], {
				stream: true,
				model: 'model',
				onChunk,
				onTimings,
				onStreamCheckpoint: checkpoint
			})
		).rejects.toMatchObject({ name: 'StreamProtocolError' });
		expect(onChunk).not.toHaveBeenCalled();
		expect(onTimings).not.toHaveBeenCalled();
		expect(checkpoint).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				content: '',
				timings: undefined,
				bytesReceived: encoder.encode(prefix).length,
				toolCalls: [
					expect.objectContaining({ id: 'tool-A', function: { name: 'f', arguments: '{' } })
				]
			})
		);
	});
	it('does not acknowledge or read again if Stop arrives during the awaited checkpoint', async () => {
		const values = new Map<string, string>();
		vi.stubGlobal('localStorage', {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => values.delete(key)
		});
		const response = streamResponse('');
		const read = vi.fn<ResponseStreamReader['read']>().mockResolvedValue({
			done: false,
			value: encoder.encode(
				'data: {"choices":[{"delta":{"content":"prefix"}}],"timings":{"prompt_per_second":123}}\n\n'
			)
		});
		vi.spyOn(response.body!, 'getReader').mockReturnValue({
			read,
			cancel: async () => {},
			releaseLock() {},
			closed: Promise.resolve()
		} satisfies ResponseStreamReader);
		globalThis.fetch = vi.fn().mockResolvedValue(response);
		let ack!: () => void;
		const controller = new AbortController();
		const checkpoint = vi.fn<(snapshot: ChatStreamCheckpoint) => Promise<void>>(
			() =>
				new Promise<void>((resolve) => {
					ack = resolve;
				})
		);
		const complete = vi.fn();
		const running = ChatService.sendMessage(
			[{ role: MessageRole.USER, content: 'hello' }],
			{
				stream: true,
				model: 'model',
				assistantMessageId: 'stopping-assistant',
				onStreamCheckpoint: checkpoint,
				onComplete: complete
			},
			'stopping-checkpoint',
			controller.signal
		);
		await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
		controller.abort();
		ack();
		await running;
		expect(checkpoint.mock.calls[0][0]).toMatchObject({
			content: 'prefix',
			timings: expect.objectContaining({ prompt_per_second: 123 })
		});
		expect(ChatService.getResumableState('stopping-checkpoint')?.bytesReceived).toBe(0);
		expect(read).toHaveBeenCalledOnce();
		expect(complete).not.toHaveBeenCalled();
	});
	it.each([404, 405, 501])(
		'reconnects from parsed UTF-8 bytes without reporting unsupported replay as success (%s)',
		async (status) => {
			const values = new Map<string, string>();
			vi.stubGlobal('localStorage', {
				getItem: (key: string) => values.get(key) ?? null,
				setItem: (key: string, value: string) => values.set(key, value),
				removeItem: (key: string) => values.delete(key)
			});
			const otherState: ResumableStreamState = {
				schemaVersion: 2,
				conversationId: 'chat/other',
				assistantMessageId: 'assistant-other',
				providerId: API_PROVIDER_IDS.LLAMA_SERVER,
				sourceFingerprint: 'sha256:other-source',
				streamIdentity: 'stream-other',
				model: null,
				bytesReceived: 17,
				updatedAt: Date.now()
			};
			saveResumableStreamState(otherState);
			const firstEvent = `data: ${JSON.stringify({ choices: [{ delta: { content: 'ż' } }] })}\r\n\r\n`;
			const fetchMock = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(streamResponse(firstEvent))
				.mockResolvedValueOnce(new Response(null, { status }));
			globalThis.fetch = fetchMock;
			const onComplete = vi.fn();
			const onError = vi.fn();
			const onChunk = vi.fn();
			const onStreamCheckpoint = vi.fn();
			const originalError = console.error;
			const errorLog = vi.spyOn(console, 'error').mockImplementation((...args) => {
				if (
					args.length !== 3 ||
					args[0] !== 'Error in sendMessage:' ||
					args[1] !== 'IncompleteStreamError' ||
					args[2] !== 'Stream ended before a terminal event'
				) {
					originalError(...args);
				}
			});

			const result = await ChatService.sendMessage(
				[{ role: MessageRole.USER, content: 'hello' }],
				{
					stream: true,
					model: 'org/repo/model',
					assistantMessageId: 'assistant-one',
					onChunk,
					onStreamCheckpoint,
					onComplete,
					onError
				},
				'chat/one'
			).then(
				() => undefined,
				(error: unknown) => error
			);

			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
			expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages).toContainEqual({
				role: MessageRole.USER,
				content: 'hello'
			});
			const originalHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);
			const streamIdentity = originalHeaders.get('X-Conversation-Id');
			expect(streamIdentity).toBeTruthy();
			const replayRequest = new URL(String(fetchMock.mock.calls[1][0]), 'http://localhost');
			expect(fetchMock.mock.calls[1][1]?.method).toBe('GET');
			expect(replayRequest.pathname).toBe('/__llampart/api/llama-server/v1/stream');
			expect(replayRequest.searchParams.get('conv_id')).toBe(streamIdentity);
			expect(replayRequest.searchParams.get('from')).toBe(
				String(encoder.encode(firstEvent).length)
			);
			expect(onChunk.mock.calls).toEqual([['ż']]);
			expect(onComplete).not.toHaveBeenCalled();
			expect(onError).toHaveBeenCalledExactlyOnceWith(result);
			expect(result).toMatchObject({
				name: 'IncompleteStreamError',
				message: 'Stream ended before a terminal event'
			});
			expect(errorLog).toHaveBeenCalledExactlyOnceWith(
				'Error in sendMessage:',
				'IncompleteStreamError',
				'Stream ended before a terminal event'
			);
			expect(onStreamCheckpoint).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ content: 'ż', bytesReceived: encoder.encode(firstEvent).length })
			);
			expect(ChatService.getResumableState('chat/one')).toBeNull();
			expect(ChatService.getResumableState(otherState.conversationId)).toEqual(otherState);
		}
	);

	it('looks up a persisted stream and attaches replay to seeded content', async () => {
		const sourceFingerprint = await createSourceFingerprint({
			providerId: API_PROVIDER_IDS.LLAMA_SERVER,
			serverBaseUrl: String(settingsStore.config.serverBaseUrl ?? ''),
			apiKey: String(settingsStore.config.apiKey ?? '')
		});
		const state: ResumableStreamState = {
			schemaVersion: 2,
			conversationId: 'chat-1',
			assistantMessageId: 'assistant-1',
			providerId: API_PROVIDER_IDS.LLAMA_SERVER,
			sourceFingerprint,
			streamIdentity: 'conversation=chat-1&model=org%2Frepo%2Fmodel&request=req-1',
			model: 'org/repo/model',
			bytesReceived: 91,
			updatedAt: Date.now()
		};
		const replay =
			`data: ${JSON.stringify({ choices: [{ delta: { content: ' new' } }] })}\n\n` +
			'data: [DONE]\n\n';
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response('{}', { status: 200 }))
			.mockResolvedValueOnce(streamResponse(replay));
		globalThis.fetch = fetchMock;
		const onComplete = vi.fn();
		const onError = vi.fn();
		const onChunk = vi.fn();

		const resumed = await ChatService.resumeStream(state, {
			resumeSeed: { content: 'prior', reasoningContent: 'plan', toolCalls: [] },
			onChunk,
			onComplete,
			onError
		});

		expect(resumed).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
		expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
			conversation_ids: [state.streamIdentity]
		});
		const replayRequest = new URL(String(fetchMock.mock.calls[1][0]), 'http://localhost');
		expect(replayRequest.searchParams.get('conv_id')).toBe(state.streamIdentity);
		expect(replayRequest.searchParams.get('from')).toBe('91');
		expect(onChunk.mock.calls).toEqual([[' new']]);
		expect(onComplete).toHaveBeenCalledOnce();
		expect(onComplete.mock.calls[0][0]).toBe('prior new');
		expect(onComplete.mock.calls[0][1]).toBe('plan');
		expect(onError).not.toHaveBeenCalled();
	});

	it('returns false when the optional lookup endpoint is unavailable', async () => {
		const sourceFingerprint = await createSourceFingerprint({
			providerId: API_PROVIDER_IDS.LLAMA_SERVER,
			serverBaseUrl: String(settingsStore.config.serverBaseUrl ?? ''),
			apiKey: String(settingsStore.config.apiKey ?? '')
		});
		const state: ResumableStreamState = {
			schemaVersion: 2,
			conversationId: 'chat-fallback',
			assistantMessageId: 'assistant-fallback',
			providerId: API_PROVIDER_IDS.LLAMA_SERVER,
			sourceFingerprint,
			streamIdentity: 'stream-fallback',
			model: 'frozen-model',
			bytesReceived: 10,
			updatedAt: Date.now()
		};
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
		globalThis.fetch = fetchMock;

		await expect(ChatService.resumeStream(state, {})).resolves.toBe(false);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('stops an active replay, preserving committed content and the other conversation', async () => {
		const values = new Map<string, string>();
		vi.stubGlobal('localStorage', {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => values.set(key, value),
			removeItem: (key: string) => values.delete(key)
		});
		const state: ResumableStreamState = {
			schemaVersion: 2,
			conversationId: 'chat-stop',
			assistantMessageId: 'assistant-stop',
			providerId: API_PROVIDER_IDS.LLAMA_SERVER,
			sourceFingerprint: await createSourceFingerprint({
				providerId: API_PROVIDER_IDS.LLAMA_SERVER,
				serverBaseUrl: String(settingsStore.config.serverBaseUrl ?? ''),
				apiKey: String(settingsStore.config.apiKey ?? '')
			}),
			streamIdentity: 'stream-stop',
			model: null,
			bytesReceived: 91,
			updatedAt: Date.now()
		};
		const otherState = { ...state, conversationId: 'chat-other', streamIdentity: 'stream-other' };
		saveResumableStreamState(state);
		saveResumableStreamState(otherState);
		const history = {
			id: 'user-stop',
			convId: state.conversationId,
			role: MessageRole.USER,
			content: 'committed history'
		} as DatabaseMessage;
		const assistant = {
			id: state.assistantMessageId,
			convId: state.conversationId,
			role: MessageRole.ASSISTANT,
			content: 'prior',
			timings: { prompt_per_second: 23, predicted_per_second: 15 }
		} as DatabaseMessage;
		vi.spyOn(conversationsStore, 'getConversationMessages').mockResolvedValue([history, assistant]);
		const update = vi.spyOn(DatabaseService, 'updateMessage').mockResolvedValue(undefined);
		const advanceHistory = vi
			.spyOn(conversationsStore, 'updateConversationCurrentNode')
			.mockResolvedValue(undefined);
		let replaySignal: AbortSignal | undefined;
		const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
			if (init?.method !== 'GET') return new Response('{}', { status: 200 });
			replaySignal = init.signal ?? undefined;
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(
							encoder.encode(
								`data: ${JSON.stringify({ choices: [{ delta: { content: ' new' } }], timings: { prompt_per_second: 123, predicted_per_second: 45 } })}\n\n`
							)
						);
						replaySignal?.addEventListener(
							'abort',
							() => {
								controller.error(new DOMException('Stopped', 'AbortError'));
							},
							{ once: true }
						);
					}
				})
			);
		});
		globalThis.fetch = fetchMock;

		const resuming = chatStore.resumeStreamForChat(state.conversationId);
		let stoppedSynchronously: boolean;
		try {
			await vi.waitFor(() => {
				expect(update).toHaveBeenCalledWith(
					assistant.id,
					expect.objectContaining({ content: 'prior new' }),
					expect.any(Function)
				);
			});
		} finally {
			const stopping = chatStore.stopGenerationForChat(state.conversationId);
			stoppedSynchronously = replaySignal?.aborted ?? false;
			await stopping;
			await resuming;
		}

		expect(stoppedSynchronously).toBe(true);
		expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'DELETE']);
		const stopUrl = new URL(String(fetchMock.mock.calls[2][0]), 'http://localhost');
		expect(stopUrl.searchParams.get('conv_id')).toBe(state.streamIdentity);
		expect(stopUrl.searchParams.has('from')).toBe(false);
		expect(ChatService.getResumableState(state.conversationId)).toBeNull();
		expect(ChatService.getResumableState(otherState.conversationId)).toEqual(otherState);
		expect(assistant.content).toBe('prior new');
		expect(history.content).toBe('committed history');
		expect(update.mock.calls.every(([id]) => id === assistant.id)).toBe(true);
		const reloaded = JSON.parse(
			JSON.stringify({
				...assistant,
				...update.mock.calls.at(-1)?.[1]
			})
		) as DatabaseMessage;
		const rates = projectComposerRates([history, reloaded], null);
		expect(rates.prompt).toEqual({ tokensPerSecond: 123, current: false });
		expect(rates.generation).toEqual({ tokensPerSecond: 45, current: false });
		expect(advanceHistory).not.toHaveBeenCalled();
		expect(chatStore.isChatLoadingPublic(state.conversationId)).toBe(false);
		expect(chatStore.getChatStreamingPublic(state.conversationId)).toBeUndefined();
	});

	it('rejects a source mismatch before issuing a lookup request', async () => {
		const state: ResumableStreamState = {
			schemaVersion: 2,
			conversationId: 'chat-source-a',
			assistantMessageId: 'assistant-source-a',
			providerId: API_PROVIDER_IDS.LLAMA_SERVER,
			sourceFingerprint: await createSourceFingerprint({
				providerId: API_PROVIDER_IDS.LLAMA_SERVER,
				serverBaseUrl: 'https://a.example.test',
				apiKey: 'secret-a'
			}),
			streamIdentity: 'stream-source-a',
			model: null,
			bytesReceived: 0,
			updatedAt: Date.now()
		};
		settingsStore.updateMultipleConfig({
			apiProvider: API_PROVIDER_IDS.LLAMA_SERVER,
			serverBaseUrl: 'https://b.example.test',
			apiKey: 'secret-b'
		});
		const fetchMock = vi.fn<typeof fetch>();
		globalThis.fetch = fetchMock;

		await expect(ChatService.resumeStream(state, {})).resolves.toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects an expired state before issuing a lookup request', async () => {
		const state: ResumableStreamState = {
			schemaVersion: 2,
			conversationId: 'chat-expired',
			assistantMessageId: 'assistant-expired',
			providerId: API_PROVIDER_IDS.LLAMA_SERVER,
			sourceFingerprint: await createSourceFingerprint({
				providerId: API_PROVIDER_IDS.LLAMA_SERVER,
				serverBaseUrl: String(settingsStore.config.serverBaseUrl ?? ''),
				apiKey: String(settingsStore.config.apiKey ?? '')
			}),
			streamIdentity: 'stream-expired',
			model: null,
			bytesReceived: 0,
			updatedAt: Date.now() - RESUMABLE_STREAM_STATE_TTL_MS - 1
		};
		const fetchMock = vi.fn<typeof fetch>();
		globalThis.fetch = fetchMock;

		await expect(ChatService.resumeStream(state, {})).resolves.toBe(false);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects a missing exact assistant message without resuming or mutating another message', async () => {
		const state: ResumableStreamState = {
			schemaVersion: 2,
			conversationId: 'chat-exact',
			assistantMessageId: 'missing-assistant',
			providerId: API_PROVIDER_IDS.LLAMA_SERVER,
			sourceFingerprint: 'sha256:test',
			streamIdentity: 'stream-exact',
			model: null,
			bytesReceived: 0,
			updatedAt: Date.now()
		};
		const otherAssistant = {
			id: 'other-assistant',
			convId: state.conversationId,
			role: MessageRole.ASSISTANT,
			content: 'must remain unchanged'
		} as DatabaseMessage;
		vi.spyOn(ChatService, 'getResumableState').mockReturnValue(state);
		vi.spyOn(ChatService, 'canResumeStream').mockResolvedValue(true);
		const discard = vi.spyOn(ChatService, 'discardResumableStream').mockImplementation(() => {});
		const resume = vi.spyOn(ChatService, 'resumeStream');
		vi.spyOn(conversationsStore, 'getConversationMessages').mockResolvedValue([otherAssistant]);
		const update = vi.spyOn(DatabaseService, 'updateMessage');

		await chatStore.resumeStreamForChat(state.conversationId);

		expect(discard).toHaveBeenCalledWith(state.conversationId);
		expect(resume).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(otherAssistant.content).toBe('must remain unchanged');
	});
});
