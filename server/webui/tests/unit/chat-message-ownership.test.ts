import '../fixtures/verified-backend';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageRole, MessageType, ServerRole } from '$lib/enums';
import { ChatService } from '$lib/services/chat.service';
import { DatabaseService } from '$lib/services/database.service';
import { agenticStore } from '$lib/stores/agentic.svelte';
import { chatStore } from '$lib/stores/chat.svelte';
import { conversationsStore } from '$lib/stores/conversations.svelte';
import { settingsStore } from '$lib/stores/settings.svelte';
import { modelsStore } from '$lib/stores/models.svelte';
import { serverStore } from '$lib/stores/backend.svelte';
import { mcpStore } from '$lib/stores/mcp.svelte';
import { toolsStore } from '$lib/stores/tools.svelte';
import { createCapabilitySnapshot } from '$lib/services/providers/provider-capabilities';
import type { McpServerOverride } from '$lib/types/database';
import { FORM_PROPOSAL, formVisibleText } from '$lib/forms/form-protocol';
import { backendGenerationRate } from '$lib/stores/live-inference.svelte';

const originalConfig = { ...settingsStore.config };
const originalServerRole = serverStore.role;
const originalModelName = modelsStore.selectedModelName;
const getAgenticConfig = agenticStore.getConfig.bind(agenticStore);
const runAgenticFlow = agenticStore.runAgenticFlow.bind(agenticStore);

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => (resolve = done));
	return { promise, resolve };
}

function message(id: string, convId: string, parent: string | null): DatabaseMessage {
	return {
		id,
		convId,
		parent,
		children: [],
		content: id,
		timestamp: 1,
		toolCalls: '',
		role: parent ? MessageRole.USER : MessageRole.SYSTEM,
		type: parent ? MessageType.TEXT : MessageType.ROOT
	};
}

let rows: DatabaseMessage[];
let conversations: DatabaseConversation[];
let sequence: number;

beforeEach(async () => {
	sequence = 0;
	rows = ['A', 'B'].flatMap((id) => [
		{ ...message(`${id}-root`, id, null), children: [`${id}-user`] },
		message(`${id}-user`, id, `${id}-root`)
	]);
	conversations = ['A', 'B'].map((id) => ({
		id,
		name: id,
		currNode: `${id}-user`,
		lastModified: 1
	}));
	vi.spyOn(DatabaseService, 'getConversation').mockImplementation(async (id) =>
		structuredClone(conversations.find((item) => item.id === id))
	);
	vi.spyOn(DatabaseService, 'getConversationMessages').mockImplementation(async (id) =>
		structuredClone(rows.filter((item) => item.convId === id))
	);
	// II-A reads pointer and graph through one database boundary. These in-memory
	// mocks model its result; actual transaction isolation is covered separately.
	vi.spyOn(DatabaseService, 'getConversationSnapshot').mockImplementation(async (id) => ({
		conversation: await DatabaseService.getConversation(id),
		messages: await DatabaseService.getConversationMessages(id)
	}));
	vi.spyOn(DatabaseService, 'createMessageBranch').mockImplementation(async (input, parent) => {
		const created = { ...input, parent, id: `created-${++sequence}` } as DatabaseMessage;
		expect(rows.find((item) => item.id === parent)?.convId).toBe(input.convId);
		rows.push(created);
		rows.find((item) => item.id === parent)!.children.push(created.id);
		conversations.find((item) => item.id === input.convId)!.currNode = created.id;
		return structuredClone(created);
	});
	vi.spyOn(DatabaseService, 'createOperationMessageBranch').mockImplementation(
		async (input, parent, selection) => {
			expect(selection.conversationId).toBe(input.convId);
			const target = conversations.find((item) => item.id === input.convId)!;
			const previous = target.currNode;
			const maySelect =
				(previous || null) === selection.expectedCurrentNode && selection.isCurrent();
			const created = await DatabaseService.createMessageBranch(input, parent);
			const selected = maySelect && selection.isCurrent();
			if (!selected) target.currNode = previous;
			return {
				message: created,
				parentIsRoot: rows.find((item) => item.id === parent)?.type === MessageType.ROOT,
				selected,
				lastModified: ++target.lastModified
			};
		}
	);
	vi.spyOn(DatabaseService, 'selectCurrentNode').mockImplementation(async (id, node, isCurrent) => {
		if (!isCurrent()) return false;
		expect(rows.find((item) => item.id === node)?.convId).toBe(id);
		conversations.find((item) => item.id === id)!.currNode = node;
		return true;
	});
	vi.spyOn(DatabaseService, 'updateCurrentNode').mockImplementation(async (id, node) => {
		// Deliberately allow the old broken write; assertions must catch it, not hide it.
		const target = conversations.find((item) => item.id === id)!;
		target.currNode = node;
		target.lastModified++;
	});
	vi.spyOn(DatabaseService, 'updateMessage').mockImplementation(async (id, updates) => {
		Object.assign(
			rows.find((item) => item.id === id)!,
			updates
		);
	});
	vi.spyOn(agenticStore, 'getConfig').mockReturnValue({
		enabled: false,
		maxTurns: 1,
		maxToolPreviewLines: 10
	});
	vi.spyOn(ChatService, 'sendMessage').mockImplementation(async (history, options, convId) => {
		expect(history.every((item) => !('convId' in item) || item.convId === convId)).toBe(true);
		await options?.onComplete?.('Synthetic answer');
	});
	conversationsStore.conversations = structuredClone(conversations);
	await conversationsStore.loadConversation('A');
});

afterEach(() => {
	settingsStore.config = { ...originalConfig };
	serverStore.role = originalServerRole;
	modelsStore.selectedModelName = originalModelName;
	vi.restoreAllMocks();
	conversationsStore.clearActiveConversation();
	conversationsStore.conversations = [];
	chatStore.chatLoadingStates.clear();
	chatStore.chatStreamingStates.clear();
	chatStore.clearUIState();
	vi.unstubAllGlobals();
});

describe('serialized operation ownership', () => {
	it.each(['restored', 'branch'] as const)(
		'marks a sent user live only until the next %s entry',
		async (origin) => {
			settingsStore.config = {
				...originalConfig,
				preEncodeConversation: false,
				titleGenerationUseLLM: false
			};
			modelsStore.selectedModelName = 'synthetic-model';
			const entry = { ...conversationsStore.entry! };
			const { admission } = await chatStore.beginSendMessage('New user message').completion;
			expect(admission.status).toBe('accepted');
			const user = rows.find((item) => item.content === 'New user message')!;
			expect(user.role).toBe(MessageRole.USER);
			expect(conversationsStore.activeMessages.some((item) => item.id === user.id)).toBe(true);
			expect(conversationsStore.entry).toEqual(entry);
			expect(chatStore.isLiveMessage(user.id)).toBe(true);
			expect(chatStore.isLiveMessage('A-user')).toBe(false);
			await conversationsStore.refreshActiveMessages('A');
			expect(conversationsStore.entry).toEqual(entry);
			expect(chatStore.isLiveMessage(user.id)).toBe(true);
			if (origin === 'restored') {
				await conversationsStore.loadConversation('B');
				await conversationsStore.loadConversation('A');
			} else {
				await conversationsStore.updateCurrentNode('A-user');
				await conversationsStore.updateCurrentNode(user.id);
			}
			expect(conversationsStore.entry?.origin).toBe(origin);
			expect(conversationsStore.entry?.key).not.toBe(entry.key);
			expect(conversationsStore.activeMessages.some((item) => item.id === user.id)).toBe(true);
			expect(chatStore.isLiveMessage(user.id)).toBe(false);
		}
	);

	it('marks a new user branch live without marking its edited historical sibling', async () => {
		settingsStore.config = {
			...originalConfig,
			preEncodeConversation: false,
			titleGenerationUseLLM: false
		};
		modelsStore.selectedModelName = 'synthetic-model';
		await chatStore.addMessage(MessageRole.ASSISTANT, 'Old response');
		vi.spyOn(conversationsStore, 'updateConversationTitleWithConfirmation').mockResolvedValue(true);
		const entry = { ...conversationsStore.entry! };
		await chatStore.editMessageWithBranching('A-user', 'Edited user branch');
		const user = rows.find((item) => item.content === 'Edited user branch')!;
		expect(user.role).toBe(MessageRole.USER);
		expect(user.id).not.toBe('A-user');
		expect(user.parent).toBe('A-root');
		expect(conversationsStore.activeMessages.some((item) => item.id === user.id)).toBe(true);
		expect(conversationsStore.entry).toEqual(entry);
		expect(chatStore.isLiveMessage(user.id)).toBe(true);
		expect(chatStore.isLiveMessage('A-user')).toBe(false);
		await conversationsStore.navigateToSibling('A-user');
		await conversationsStore.navigateToSibling(user.id);
		expect(conversationsStore.entry?.origin).toBe('branch');
		expect(conversationsStore.activeMessages.some((item) => item.id === user.id)).toBe(true);
		expect(chatStore.isLiveMessage(user.id)).toBe(false);
	});

	it('marks only locally generated assistants/results in this published view', async () => {
		expect(chatStore.isLiveMessage('A-user')).toBe(false);
		const assistant = await chatStore.addMessage(MessageRole.ASSISTANT, 'new');
		const result = await chatStore.addMessage(MessageRole.TOOL, 'result');
		expect(chatStore.isLiveMessage(assistant.id)).toBe(true);
		expect(chatStore.isLiveMessage(result.id)).toBe(true);
		const entry = { ...conversationsStore.entry! };
		await conversationsStore.refreshActiveMessages('A');
		expect(conversationsStore.entry).toEqual(entry);
		expect(chatStore.isLiveMessage(assistant.id)).toBe(true);
		expect(chatStore.isLiveMessage(result.id)).toBe(true);
		const next = await chatStore.addMessage(MessageRole.ASSISTANT, 'next');
		expect(chatStore.isLiveMessage(next.id)).toBe(true);
		await conversationsStore.loadConversation('B');
		await conversationsStore.loadConversation('A');
		expect(chatStore.isLiveMessage(next.id)).toBe(false);
	});

	it('preserves entry and live messages after editing an assistant', async () => {
		const assistant = await chatStore.addMessage(MessageRole.ASSISTANT, 'new');
		const result = await chatStore.addMessage(MessageRole.TOOL, 'result');
		const entry = { ...conversationsStore.entry! };
		vi.spyOn(DatabaseService, 'updateConversationMessage').mockImplementation(
			async (convId, id, updates) => {
				Object.assign(
					rows.find((item) => item.convId === convId && item.id === id)!,
					updates
				);
			}
		);
		await chatStore.editAssistantMessage(assistant.id, 'edited', false);
		expect(
			conversationsStore.activeMessages.find((item) => item.id === assistant.id)?.content
		).toBe('edited');
		expect(conversationsStore.entry).toEqual(entry);
		expect(chatStore.isLiveMessage(assistant.id)).toBe(true);
		expect(chatStore.isLiveMessage(result.id)).toBe(true);
	});

	it.each(['navigateToSibling', 'updateCurrentNode'] as const)(
		'publishes a new branch entry for explicit selection via %s',
		async (navigate) => {
			const assistant = await chatStore.addMessage(MessageRole.ASSISTANT, 'new');
			const entry = { ...conversationsStore.entry! };
			const sibling = {
				...message('A-sibling', 'A', 'A-user'),
				role: MessageRole.ASSISTANT
			};
			rows.push(sibling);
			rows.find((item) => item.id === 'A-user')!.children.push(sibling.id);
			await conversationsStore[navigate](sibling.id);
			expect(conversationsStore.activeMessages.at(-1)?.id).toBe(sibling.id);
			expect(conversationsStore.entry?.key).not.toBe(entry.key);
			expect(conversationsStore.entry?.origin).toBe('branch');
			expect(chatStore.isLiveMessage(assistant.id)).toBe(false);
			const branchEntry = { ...conversationsStore.entry! };
			await conversationsStore.refreshActiveMessages('A');
			expect(conversationsStore.entry).toEqual(branchEntry);
		}
	);

	// Ownership is provider-independent; one serialized request covers this persistence race.
	it('keeps the A request snapshot when navigation and settings change during persistence', async () => {
		vi.mocked(ChatService.sendMessage).mockRestore();
		settingsStore.updateMultipleConfig({
			apiProvider: 'llama-server',
			serverBaseUrl: 'http://reasoning.test',
			apiKey: 'operation-key',
			top_p: 0.7,
			preEncodeConversation: false
		});
		serverStore.role = ServerRole.ROUTER;
		modelsStore.selectedModelName = 'model-A';
		vi.spyOn(modelsStore, 'fetchRouterModels').mockResolvedValue();
		vi.spyOn(modelsStore, 'refreshCapabilities').mockImplementation((context, model) =>
			createCapabilitySnapshot(context, model ?? null, {})
		);
		const requests: {
			url: string;
			body: Record<string, unknown>;
			headers: Record<string, string>;
		}[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url, init) => {
				requests.push({
					url: String(url),
					body: JSON.parse(String(init.body)),
					headers: init.headers
				});
				const event = {
					model: 'model-A',
					choices: [{ delta: { content: 'A answer' }, finish_reason: 'stop' }]
				};
				return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
					headers: { 'Content-Type': 'text/event-stream' }
				});
			})
		);
		const ready = deferred(),
			gate = deferred();
		const create = vi.mocked(DatabaseService.createMessageBranch).getMockImplementation()!;
		vi.mocked(DatabaseService.createMessageBranch).mockImplementation(async (...args) => {
			const created = await create(...args);
			if (created.role === MessageRole.USER) {
				ready.resolve();
				await gate.promise;
			}
			return created;
		});
		const pending = chatStore.beginSendMessage('Synthetic operation A').completion;
		await ready.promise;
		await conversationsStore.loadConversation('B');
		modelsStore.selectedModelName = 'model-B';
		settingsStore.updateConfig('top_p', 0.9);
		gate.resolve();
		await pending;
		expect(chatStore.errorDialogState).toBeNull();
		expect(requests).toHaveLength(1);
		expect(requests[0].body).toMatchObject({
			model: 'model-A',
			top_p: 0.7
		});
		expect(requests[0].url).toContain('/api/llama-server/');
		expect(requests[0].headers.Authorization).toBe('Bearer operation-key');
		assertOwned('B');
		expect(rows.find((item) => item.content === 'A answer')?.convId).toBe('A');
	});
});

describe('conversation-owned MCP operation snapshot', () => {
	const overridesA = [{ serverId: 'synthetic-mcp-A', enabled: true }];
	const overridesB = [{ serverId: 'synthetic-mcp-B', enabled: true }];

	beforeEach(() => {
		settingsStore.config = {
			...originalConfig,
			apiProvider: 'llama-server',
			preEncodeConversation: false
		};
		serverStore.role = ServerRole.ROUTER;
		modelsStore.selectedModelName = 'synthetic-model';
		vi.spyOn(modelsStore, 'getModelProps').mockReturnValue(null);
		vi.spyOn(modelsStore, 'fetchModelProps').mockResolvedValue(null);
		vi.spyOn(modelsStore, 'fetchRouterModels').mockResolvedValue();
		for (const conversation of conversations) {
			conversation.mcpServerOverrides = structuredClone(
				conversation.id === 'A' ? overridesA : overridesB
			);
		}
		conversationsStore.conversations = structuredClone(conversations);
		conversationsStore.activeConversation!.mcpServerOverrides = structuredClone(overridesA);
		vi.mocked(agenticStore.getConfig).mockImplementation(getAgenticConfig);
		vi.spyOn(mcpStore, 'hasEnabledServers').mockImplementation((overrides) =>
			Boolean(overrides?.some((override) => override.enabled))
		);
		vi.spyOn(mcpStore, 'ensureInitialized').mockResolvedValue(false);
		vi.spyOn(toolsStore, 'builtinTools', 'get').mockReturnValue([]);
		vi.spyOn(toolsStore, 'executeTool').mockRejectedValue(new Error('No real tools in this test'));
		vi.spyOn(agenticStore, 'runAgenticFlow').mockResolvedValue({ handled: false });
	});

	function pauseModelProps() {
		const ready = deferred(),
			gate = deferred();
		vi.mocked(modelsStore.fetchModelProps).mockImplementation(async () => {
			ready.resolve();
			await gate.promise;
			return null;
		});
		return { ready, gate };
	}

	function expectSnapshot(expected: McpServerOverride[] | undefined) {
		expect(agenticStore.getConfig).toHaveBeenCalled();
		for (const [, overrides] of vi.mocked(agenticStore.getConfig).mock.calls) {
			expect(overrides).toEqual(expected);
		}
		if (expected?.some((override) => override.enabled)) {
			expect(agenticStore.runAgenticFlow).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ conversationId: 'A', perChatOverrides: expected })
			);
		} else {
			expect(agenticStore.runAgenticFlow).not.toHaveBeenCalled();
		}
		expect(mcpStore.ensureInitialized).not.toHaveBeenCalled();
		expect(toolsStore.executeTool).not.toHaveBeenCalled();
	}

	it('uses A overrides when navigation happens before streamChatCompletion starts', async () => {
		const ready = deferred(),
			gate = deferred();
		const create = vi.mocked(DatabaseService.createMessageBranch).getMockImplementation()!;
		vi.mocked(DatabaseService.createMessageBranch).mockImplementation(async (...args) => {
			const created = await create(...args);
			if (created.role === MessageRole.USER) {
				ready.resolve();
				await gate.promise;
			}
			return created;
		});
		const pending = chatStore.beginSendMessage('Synthetic MCP ownership').completion;
		await ready.promise;
		await conversationsStore.loadConversation('B');
		gate.resolve();
		await pending;
		expectSnapshot(overridesA);
		assertOwned('B');
		expect(ChatService.sendMessage).toHaveBeenCalledOnce();
		expect(rows.find((item) => item.content === 'Synthetic answer')?.convId).toBe('A');
		expect(chatStore.isChatLoadingPublic('A')).toBe(false);
		expect(chatStore.errorDialogState).toBeNull();
	});

	// A -> B at this await is covered by the real orchestration test below.
	it.each(['A-B-A', 'clear'])(
		'keeps the A snapshot during model props preparation (%s)',
		async (navigation) => {
			const { ready, gate } = pauseModelProps();
			const pending = chatStore.beginSendMessage('Synthetic MCP ownership').completion;
			await ready.promise;
			if (navigation === 'clear') conversationsStore.clearActiveConversation();
			else {
				await conversationsStore.loadConversation('B');
				if (navigation === 'A-B-A') await conversationsStore.loadConversation('A');
			}
			gate.resolve();
			await pending;
			expectSnapshot(overridesA);
		}
	);

	it('copies override entries before awaiting so later edits do not mutate the operation', async () => {
		const { ready, gate } = pauseModelProps();
		const pending = chatStore.beginSendMessage('Synthetic MCP snapshot').completion;
		await ready.promise;
		conversationsStore.activeConversation!.mcpServerOverrides![0].enabled = false;
		conversationsStore.activeConversation!.mcpServerOverrides!.push(...overridesB);
		gate.resolve();
		await pending;
		expectSnapshot(overridesA);
	});

	it.each(['update', 'regenerate', 'regenerate-branch', 'edit-branch'])(
		'passes the owner snapshot through %s after navigation during persistence',
		async (operation) => {
			const assistant = {
				...message('A-answer', 'A', 'A-user'),
				role: MessageRole.ASSISTANT
			};
			rows.push(assistant);
			rows.find((row) => row.id === 'A-user')!.children.push(assistant.id);
			conversations[0].currNode = assistant.id;
			await conversationsStore.loadConversation('A');
			vi.spyOn(conversationsStore, 'updateConversationTitleWithConfirmation').mockResolvedValue(
				true
			);
			vi.spyOn(DatabaseService, 'replaceUserMessageAndTruncateBranch').mockResolvedValue({
				deletedIds: [assistant.id],
				lastModified: 2
			});
			vi.spyOn(DatabaseService, 'truncateBranchForRegeneration').mockResolvedValue({
				parentId: 'A-user',
				deletedIds: [assistant.id],
				lastModified: 2
			});
			const ready = deferred(),
				gate = deferred();
			const create = vi.mocked(DatabaseService.createMessageBranch).getMockImplementation()!;
			vi.mocked(DatabaseService.createMessageBranch).mockImplementationOnce(async (...args) => {
				const created = await create(...args);
				ready.resolve();
				await gate.promise;
				return created;
			});
			const pending =
				operation === 'update'
					? chatStore.updateMessage('A-user', 'Synthetic edit')
					: operation === 'regenerate'
						? chatStore.regenerateMessage(assistant.id)
						: operation === 'regenerate-branch'
							? chatStore.regenerateMessageWithBranching(assistant.id)
							: chatStore.editMessageWithBranching('A-user', 'Synthetic branch');
			await ready.promise;
			await conversationsStore.loadConversation('B');
			gate.resolve();
			await pending;
			expectSnapshot(overridesA);
			assertOwned('B');
		}
	);

	it('passes A overrides into the real agent orchestration with mocked MCP and tools', async () => {
		vi.mocked(agenticStore.runAgenticFlow).mockImplementation(runAgenticFlow);
		vi.spyOn(toolsStore, 'hasBuiltinToolsForContext').mockReturnValue(true);
		vi.spyOn(toolsStore, 'fetchBuiltinTools').mockResolvedValue();
		vi.spyOn(toolsStore, 'getEnabledToolEntriesForLLM').mockReturnValue([]);
		const { ready, gate } = pauseModelProps();
		const pending = chatStore.beginSendMessage('Synthetic orchestration').completion;
		await ready.promise;
		await conversationsStore.loadConversation('B');
		gate.resolve();
		await pending;
		expect(agenticStore.getConfig).toHaveBeenCalled();
		for (const [, overrides] of vi.mocked(agenticStore.getConfig).mock.calls) {
			expect(overrides).toEqual(overridesA);
		}
		expect(mcpStore.ensureInitialized).toHaveBeenCalledExactlyOnceWith(overridesA);
		expect(toolsStore.fetchBuiltinTools).not.toHaveBeenCalled();
		expect(toolsStore.executeTool).not.toHaveBeenCalled();
		assertOwned('B');
	});

	it.each([
		{ overrides: undefined },
		{ overrides: [{ serverId: 'synthetic-mcp-A', enabled: false }] }
	])('preserves A overrides $overrides instead of enabling B MCP', async ({ overrides }) => {
		// The active A view is authoritative, including undefined; its sidebar entry may be older.
		conversationsStore.activeConversation!.mcpServerOverrides = overrides;
		const { ready, gate } = pauseModelProps();
		const pending = chatStore.beginSendMessage('Synthetic MCP disabled').completion;
		await ready.promise;
		await conversationsStore.loadConversation('B');
		gate.resolve();
		await pending;
		expectSnapshot(overrides);
	});
});

function assertOwned(activeId: string, unadmittedConversationId?: string) {
	expect(conversationsStore.activeConversation?.id).toBe(activeId);
	expect(conversationsStore.activeMessages.every((item) => item.convId === activeId)).toBe(true);
	for (const conversation of conversations) {
		// Pre-admission navigation may leave a new conversation without a selected user.
		if (conversation.id === unadmittedConversationId) {
			expect(conversation.currNode).toBe('');
			continue;
		}
		expect(rows.find((item) => item.id === conversation.currNode)?.convId).toBe(conversation.id);
	}
	expect(conversations.find((item) => item.id === 'B')?.currNode).toBe('B-user');
}

describe('single-pass forms and normal generation statistics', () => {
	const raw =
		FORM_PROPOSAL +
		JSON.stringify({
			intro: 'Introduction',
			fields: [
				{ type: 'text', label: 'Name' },
				{ type: 'select', label: 'Choice', options: ['A', 'B'] }
			]
		});
	const timings = { prompt_n: 10, predicted_n: 20, predicted_ms: 500, predicted_per_second: 40 };
	beforeEach(() => {
		settingsStore.config = {
			...originalConfig,
			apiProvider: 'llama-server',
			interactiveFormsEnabled: true,
			minimalContextMode: false,
			preEncodeConversation: false,
			titleGenerationUseLLM: false
		};
		modelsStore.selectedModelName = 'synthetic-model';
		vi.spyOn(DatabaseService, 'deleteEmptyAssistantMessage').mockResolvedValue(null);
		vi.spyOn(modelsStore, 'refreshCapabilities').mockImplementation((context, model) =>
			createCapabilitySnapshot(context, model ?? null, {})
		);
		vi.mocked(DatabaseService.updateMessage).mockImplementation(async (id, updates, isCurrent) => {
			if (!isCurrent || isCurrent())
				Object.assign(
					rows.find((item) => item.id === id)!,
					updates
				);
		});
	});

	it('updates TG behind hidden JSON, retains valid measurements and persists final TG without another request', async () => {
		vi.mocked(ChatService.sendMessage).mockImplementation(async (_history, options) => {
			options?.onReasoningChunk?.('Thinking');
			options?.onChunk?.(raw);
			expect(formVisibleText(raw)).toBe('');
			options?.onTimings?.(timings);
			expect(chatStore.getProcessingState('A')?.tokensPerSecond).toBe(40);
			options?.onTimings?.(undefined, { total: 10, cache: 0, processed: 10, time_ms: 5 });
			expect(chatStore.getProcessingState('A')).toMatchObject({
				tokensPerSecond: 40,
				tokensDecoded: 20,
				status: 'generating'
			});
			options?.onProviderResult?.({ finishReason: 'stop' });
			await options?.onComplete?.(raw, 'Thinking', {
				...timings,
				predicted_n: 30,
				predicted_ms: 500,
				predicted_per_second: 60
			});
			options?.onTimings?.({ ...timings, predicted_per_second: 999 });
		});
		await chatStore.beginSendMessage('Collect answers').completion;
		expect(ChatService.sendMessage).toHaveBeenCalledOnce();
		const saved = rows.find((m) => m.interactiveForm)!;
		expect(saved).toMatchObject({
			convId: 'A',
			role: 'assistant',
			content: 'Introduction',
			interactiveForm: { messageId: saved.id, conversationId: 'A', status: 'draft' },
			timings: { predicted_per_second: 60 }
		});
		expect(rows.filter((m) => m.role === 'assistant')).toHaveLength(1);
		chatStore.restoreProcessingStateFromMessages([saved], 'A');
		expect(chatStore.getProcessingState('A')?.tokensPerSecond).toBe(60);
	});

	it.each([
		['llama-server', 'chat-completions'],
		['openai-compatible', 'chat-completions'],
		['vllm', 'chat-completions'],
		['openai-compatible', 'responses'],
		['vllm', 'responses']
	] as const)(
		'uses one mocked HTTP generation for %s / %s without forced structured output',
		async (provider, protocol) => {
			settingsStore.config = {
				...settingsStore.config,
				apiProvider: provider,
				serverBaseUrl: 'http://forms.invalid'
			};
			vi.mocked(modelsStore.refreshCapabilities).mockImplementation((context, model) =>
				createCapabilitySnapshot(context, model ?? null, {
					capabilities: { required_protocol: protocol }
				})
			);
			vi.mocked(ChatService.sendMessage).mockRestore();
			const frames =
				protocol === 'responses'
					? [
							{ type: 'response.output_text.delta', delta: raw },
							{
								type: 'response.completed',
								response: {
									id: 'response',
									status: 'completed',
									output: [
										{
											type: 'message',
											role: 'assistant',
											content: [{ type: 'output_text', text: raw }]
										}
									]
								}
							}
						]
					: [{ choices: [{ index: 0, delta: { content: raw }, finish_reason: 'stop' }], timings }];
			const fetch = vi.fn(async (_url, init) => {
				const body = JSON.parse(String(init.body));
				expect(body).not.toHaveProperty('response_format');
				expect(body).not.toHaveProperty('grammar');
				expect(JSON.stringify(body)).toContain('Each field requires type and label');
				expect(JSON.stringify(body)).not.toContain('FIRST-PHASE');
				return new Response(
					frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
					{ headers: { 'Content-Type': 'text/event-stream' } }
				);
			});
			vi.stubGlobal('fetch', fetch);
			await chatStore.beginSendMessage('Collect answers').completion;
			expect(chatStore.errorDialogState).toBeNull();
			expect(fetch).toHaveBeenCalledOnce();
			expect(rows.find((m) => m.interactiveForm)?.interactiveForm?.status).toBe('draft');
		}
	);

	it.each([
		'length',
		'missing-terminal',
		'refusal',
		'tools',
		'disabled',
		'minimal',
		'navigation',
		'return',
		'invalid',
		'legacy'
	])('does not compile or retry on %s', async (outcome) => {
		if (outcome === 'disabled') settingsStore.config.interactiveFormsEnabled = false;
		if (outcome === 'minimal') settingsStore.config.minimalContextMode = true;
		const content =
			outcome === 'invalid'
				? raw.replace('"type":"text"', '"type":"unknown"')
				: outcome === 'legacy'
					? FORM_PROPOSAL + '{"questions":"Old questions"}'
					: raw;
		vi.mocked(ChatService.sendMessage).mockImplementation(async (_history, options) => {
			options?.onChunk?.(content);
			options?.onTimings?.(timings);
			if (outcome === 'navigation' || outcome === 'return') {
				await conversationsStore.loadConversation('B');
				if (outcome === 'return') await conversationsStore.loadConversation('A');
			}
			if (outcome !== 'missing-terminal')
				options?.onProviderResult?.({
					finishReason: outcome === 'length' ? 'length' : 'stop',
					...(outcome === 'refusal' ? { refusal: 'No' } : {}),
					...(outcome === 'tools'
						? {
								toolCalls: [
									{
										index: 0,
										id: 't',
										type: 'function',
										function: { name: 'tool', arguments: '{}' }
									}
								]
							}
						: {})
				});
			await options?.onComplete?.(content, undefined, timings);
		});
		await chatStore.beginSendMessage('Collect answers').completion;
		expect(ChatService.sendMessage).toHaveBeenCalledOnce();
		expect(rows.some((m) => m.interactiveForm)).toBe(false);
		if (outcome === 'legacy') expect(rows.at(-1)?.content).toBe('Old questions');
		if (outcome === 'invalid') expect(rows.at(-1)?.content).toContain('- A\n- B');
	});

	it.each(['stop', 'transport-error'])(
		'does not compile closed JSON on %s or late completion',
		async (outcome) => {
			const ready = deferred(),
				gate = deferred();
			vi.mocked(ChatService.sendMessage).mockImplementation(async (_history, options) => {
				options?.onChunk?.(raw);
				options?.onTimings?.(timings);
				options?.onProviderResult?.({ finishReason: 'stop' });
				ready.resolve();
				await gate.promise;
				if (outcome === 'transport-error') throw new Error('Synthetic transport failure');
				options?.onTimings?.({ ...timings, predicted_per_second: 999 });
				await options?.onComplete?.(raw, undefined, timings);
			});
			const pending = chatStore.beginSendMessage('Collect answers').completion;
			await ready.promise;
			if (outcome === 'stop') await chatStore.stopGenerationForChat('A');
			gate.resolve();
			await pending;
			expect(rows.some((m) => m.interactiveForm)).toBe(false);
			expect(ChatService.sendMessage).toHaveBeenCalledOnce();
		}
	);

	it('keeps ordinary streaming immediate and uses the same timings path', async () => {
		vi.mocked(ChatService.sendMessage).mockImplementation(async (_history, options) => {
			options?.onChunk?.('Ordinary text');
			expect(conversationsStore.activeMessages.at(-1)?.content).toBe('Ordinary text');
			options?.onTimings?.(timings);
			expect(chatStore.getProcessingState('A')?.tokensPerSecond).toBe(40);
			await options?.onComplete?.('Ordinary text', undefined, timings);
		});
		await chatStore.beginSendMessage('Explain').completion;
		expect(rows.at(-1)?.content).toBe('Ordinary text');
		expect(rows.at(-1)?.interactiveForm).toBeUndefined();
	});
	it.each([undefined, {}, { predicted_n: 0, predicted_ms: 0, predicted_per_second: 0 }])(
		'retains the last valid TG with sparse terminal timings %j',
		async (terminal) => {
			vi.mocked(ChatService.sendMessage).mockImplementation(async (_history, options) => {
				options?.onChunk?.(raw);
				options?.onTimings?.(timings);
				options?.onTimings?.(terminal);
				expect(chatStore.getProcessingState('A')).toMatchObject({
					tokensPerSecond: 40,
					status: 'generating'
				});
				options?.onProviderResult?.({ finishReason: 'stop' });
				await options?.onComplete?.(raw, undefined, terminal);
			});
			await chatStore.beginSendMessage('Collect answers').completion;
			const saved = rows.find((m) => m.interactiveForm)!;
			chatStore.restoreProcessingStateFromMessages([saved], 'A');
			expect(chatStore.getProcessingState('A')).toMatchObject({
				tokensPerSecond: 40,
				status: 'generating'
			});
		}
	);

	it('never invents backend TG from browser metrics or absent timings', () => {
		expect(backendGenerationRate()).toBeUndefined();
		expect(backendGenerationRate({ predicted_n: 100 })).toBeUndefined();
		expect(
			backendGenerationRate({
				provider: {
					metrics: [
						{
							name: 'tokensPerSecond',
							source: 'browser',
							value: 99,
							unit: 'tokens/s',
							available: true
						}
					]
				}
			})
		).toBeUndefined();
		expect(
			backendGenerationRate({
				provider: {
					metrics: [
						{
							name: 'tokensPerSecond',
							source: 'backend',
							value: 55,
							unit: 'tokens/s',
							available: true
						}
					]
				}
			})
		).toBe(55);
	});

	it.each(['completed', 'length', 'missing-terminal', 'minimal', 'navigation'])(
		'resumes declarations only with current, successful terminal ownership: %s',
		async (outcome) => {
			const partial = raw.slice(0, 45);
			const assistant = {
				...message('A-form', 'A', 'A-user'),
				role: MessageRole.ASSISTANT,
				content: partial
			};
			rows.push(assistant);
			rows.find((m) => m.id === 'A-user')!.children.push(assistant.id);
			conversations[0].currNode = assistant.id;
			await conversationsStore.loadConversation('A');
			if (outcome === 'minimal') settingsStore.config.minimalContextMode = true;
			vi.spyOn(ChatService, 'getResumableState').mockReturnValue({
				schemaVersion: 2,
				conversationId: 'A',
				assistantMessageId: assistant.id,
				providerId: 'llama-server',
				sourceFingerprint: 'synthetic',
				streamIdentity: 'stream',
				model: 'synthetic-model',
				bytesReceived: 0,
				updatedAt: Date.now()
			});
			vi.spyOn(ChatService, 'canResumeStream').mockResolvedValue(true);
			vi.spyOn(ChatService, 'resumeStream').mockImplementation(async (_state, options) => {
				options.onChunk?.(raw.slice(partial.length));
				options.onTimings?.(timings);
				if (outcome === 'navigation') await conversationsStore.loadConversation('B');
				if (outcome !== 'missing-terminal')
					options.onProviderResult?.({ finishReason: outcome === 'length' ? 'length' : 'stop' });
				await options.onComplete?.(raw, undefined, timings);
				return true;
			});
			await chatStore.resumeStreamForChat('A');
			expect(ChatService.resumeStream).toHaveBeenCalledOnce();
			expect(ChatService.sendMessage).not.toHaveBeenCalled();
			expect(Boolean(rows.find((m) => m.id === assistant.id)?.interactiveForm)).toBe(
				outcome === 'completed'
			);
		}
	);

	it('keeps a saved form intact across Stop, stale resume and branched regeneration', async () => {
		vi.mocked(ChatService.sendMessage).mockImplementation(async (_history, options) => {
			options?.onChunk?.(raw);
			options?.onProviderResult?.({ finishReason: 'stop' });
			await options?.onComplete?.(raw, undefined, timings);
		});
		await chatStore.beginSendMessage('Collect answers').completion;
		const saved = rows.find((m) => m.interactiveForm)!;
		const original = structuredClone(saved);
		chatStore.chatStreamingStates.set('A', { response: raw, messageId: saved.id });
		await chatStore.stopGenerationForChat('A');
		expect(saved).toEqual(original);
		vi.spyOn(ChatService, 'getResumableState').mockReturnValue({
			schemaVersion: 2,
			conversationId: 'A',
			assistantMessageId: saved.id,
			providerId: 'llama-server',
			sourceFingerprint: 'synthetic',
			streamIdentity: 'stream',
			model: 'synthetic-model',
			bytesReceived: 0,
			updatedAt: Date.now()
		});
		vi.spyOn(ChatService, 'canResumeStream').mockResolvedValue(true);
		vi.spyOn(ChatService, 'discardResumableStream').mockImplementation(() => undefined);
		vi.spyOn(ChatService, 'resumeStream').mockResolvedValue(true);
		await chatStore.resumeStreamForChat('A');
		expect(ChatService.resumeStream).not.toHaveBeenCalled();
		expect(saved).toEqual(original);
		vi.mocked(ChatService.getResumableState).mockReturnValue(null);
		await chatStore.regenerateMessageWithBranching(saved.id);
		expect(saved.interactiveForm).toEqual(original.interactiveForm);
		expect(rows.filter((m) => m.interactiveForm)).toHaveLength(2);
	});
});

describe('conversation-owned asynchronous message writes', () => {
	it.each(['before', 'after'])(
		'rejects an unadmitted new chat without foreign writes on navigation %s system creation',
		async (phase) => {
			settingsStore.config = {
				...originalConfig,
				systemMessage: 'Synthetic system prompt',
				titleGenerationUseLLM: false
			};
			conversationsStore.clearActiveConversation();
			vi.spyOn(conversationsStore, 'createConversation').mockImplementation(
				async (_name, activation) => {
					conversationsStore.selectionRevision += 1;
					const created = { id: 'C', name: 'New', currNode: '', lastModified: 1 };
					conversations.push(created);
					if (activation && !activation.isCurrent()) return created.id;
					conversationsStore.activeConversation = { ...created };
					conversationsStore.composerBranchId = null;
					activation?.onActivated(created.id);
					return created.id;
				}
			);
			vi.spyOn(DatabaseService, 'createRootMessage').mockImplementation(async (id) => {
				rows.push(message(`${id}-root`, id, null));
				return `${id}-root`;
			});
			vi.spyOn(DatabaseService, 'createSystemMessage').mockImplementation(
				async (id, content, parent) => {
					if (phase === 'before') await conversationsStore.loadConversation('B');
					const system = {
						...message(`${id}-system`, id, parent),
						role: MessageRole.SYSTEM,
						content
					};
					rows.push(system);
					rows.find((item) => item.id === parent)!.children.push(system.id);
					if (phase === 'after') await conversationsStore.loadConversation('B');
					return system;
				}
			);
			vi.spyOn(DatabaseService, 'updateConversation').mockImplementation(async (id, updates) => {
				Object.assign(
					conversations.find((item) => item.id === id)!,
					updates
				);
			});
			await expect(
				chatStore.beginSendMessage('First question').completion.then((result) => result.admission)
			).resolves.toMatchObject({
				status: 'rejected',
				reason: 'context-changed'
			});
			assertOwned('B', 'C');
			const created = rows.filter((item) => item.convId === 'C');
			expect(created.map((item) => item.role)).toEqual([MessageRole.SYSTEM, MessageRole.SYSTEM]);
			expect(created[0].parent).toBeNull();
			expect(created[1].parent).toBe('C-root');
			expect(chatStore.errorDialogState).toBeNull();
		}
	);

	// addMessage has no role-specific ownership path; sendMessage also covers user/assistant writes.
	it('keeps a delayed system message creation in A after switching to B', async () => {
		const ready = deferred(),
			gate = deferred();
		const original = vi.mocked(DatabaseService.createMessageBranch).getMockImplementation()!;
		vi.spyOn(DatabaseService, 'createMessageBranch').mockImplementation(async (...args) => {
			const result = await original(...args);
			ready.resolve();
			await gate.promise;
			return result;
		});
		const adding = chatStore.addMessage(MessageRole.SYSTEM, 'for A');
		await ready.promise;
		await conversationsStore.loadConversation('B');
		gate.resolve();
		const created = await adding;
		expect(created.convId).toBe('A');
		assertOwned('B');
		expect(conversationsStore.activeMessages.map((item) => item.id)).toEqual(['B-user']);
	});

	it('does not append a second copy when A was reloaded before create returns', async () => {
		const ready = deferred(),
			gate = deferred();
		const original = vi.mocked(DatabaseService.createMessageBranch).getMockImplementation()!;
		vi.spyOn(DatabaseService, 'createMessageBranch').mockImplementation(async (...args) => {
			const result = await original(...args);
			ready.resolve();
			await gate.promise;
			return result;
		});
		const adding = chatStore.addMessage(MessageRole.USER, 'for A');
		await ready.promise;
		await conversationsStore.loadConversation('B');
		await conversationsStore.loadConversation('A');
		gate.resolve();
		const created = await adding;
		assertOwned('A');
		expect(chatStore.isLiveMessage(created.id)).toBe(false);
		expect(conversationsStore.activeMessages.filter((item) => item.id === created.id)).toHaveLength(
			1
		);
	});

	it('captures the view owner across the current-node persistence await', async () => {
		const ready = deferred(),
			gate = deferred();
		const original = vi.mocked(DatabaseService.selectCurrentNode).getMockImplementation()!;
		vi.spyOn(DatabaseService, 'selectCurrentNode').mockImplementation(async (...args) => {
			ready.resolve();
			await gate.promise;
			return original(...args);
		});
		const selecting = conversationsStore.updateCurrentNode('A-user');
		await ready.promise;
		await conversationsStore.loadConversation('B');
		gate.resolve();
		await selecting;
		assertOwned('B');
		expect(conversationsStore.activeConversation?.currNode).toBe('B-user');
	});
});
