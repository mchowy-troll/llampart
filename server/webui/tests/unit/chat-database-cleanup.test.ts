import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageRole, MessageType } from '$lib/enums';
import { ChatService } from '$lib/services/chat.service';
import { DatabaseService } from '$lib/services/database.service';
import { agenticStore } from '$lib/stores/agentic.svelte';
import { chatStore, type GenerationModel } from '$lib/stores/chat.svelte';
import { conversationsStore } from '$lib/stores/conversations.svelte';

const internalChatStore = chatStore as unknown as {
	captureGenerationModel(): GenerationModel;
	streamChatCompletion(
		messages: DatabaseMessage[],
		assistant: DatabaseMessage,
		onComplete: ((content: string) => Promise<void>) | undefined,
		onError: ((error: Error) => void) | undefined,
		binding: GenerationModel
	): Promise<void>;
};

function message(
	id: string,
	parent: string | null,
	children: string[],
	role: DatabaseMessage['role']
): DatabaseMessage {
	return {
		id,
		convId: 'stream-conversation',
		type: MessageType.TEXT,
		role,
		content: '',
		timestamp: 1,
		parent,
		children,
		toolCalls: ''
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	conversationsStore.activeConversation = null;
	conversationsStore.activeMessages = [];
	conversationsStore.conversations = [];
	chatStore.chatLoadingStates.clear();
	chatStore.chatStreamingStates.clear();
	chatStore.chatReasoningStates.clear();
	chatStore.clearUIState();
});

describe('ChatStore database cleanup', () => {
	it('keeps a committed user edit consistent after an agentic failure and reload', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		const conversation: DatabaseConversation = {
			id: 'stream-conversation',
			name: 'Conversation',
			currNode: 'assistant',
			lastModified: 1
		};
		const root = {
			...message('root', null, ['system'], MessageRole.SYSTEM),
			type: MessageType.ROOT
		};
		const system = message('system', 'root', ['user'], MessageRole.SYSTEM);
		const user = {
			...message('user', 'system', ['assistant'], MessageRole.USER),
			content: 'Original'
		};
		const assistant = message('assistant', 'user', [], MessageRole.ASSISTANT);
		const replacementAssistant = message(
			'replacement-assistant',
			'user',
			[],
			MessageRole.ASSISTANT
		);
		let persistedConversation = { ...conversation };
		let persistedMessages = [root, system, user, assistant];

		conversationsStore.conversations = [conversation];
		conversationsStore.activeConversation = conversation;
		conversationsStore.activeMessages = [system, user, assistant];
		vi.spyOn(DatabaseService, 'getConversation').mockImplementation(async () => ({
			...persistedConversation
		}));
		vi.spyOn(DatabaseService, 'getConversationMessages').mockImplementation(async () =>
			persistedMessages.map((item) => ({ ...item }))
		);
		vi.spyOn(DatabaseService, 'getConversationSnapshot').mockImplementation(async () => ({
			conversation: { ...persistedConversation },
			messages: persistedMessages.map((item) => ({ ...item }))
		}));
		vi.spyOn(DatabaseService, 'replaceUserMessageAndTruncateBranch').mockImplementation(
			async (_convId, messageId, content) => {
				persistedMessages = persistedMessages
					.filter((item) => item.id !== 'assistant')
					.map((item) => (item.id === messageId ? { ...item, content, children: [] } : item));
				persistedConversation = { ...persistedConversation, currNode: messageId, lastModified: 2 };
				return { deletedIds: ['assistant'], lastModified: 2 };
			}
		);
		vi.spyOn(DatabaseService, 'createOperationMessageBranch').mockImplementation(
			async (_input, parent, selection) => {
				expect(parent).toBe('user');
				expect(selection.expectedCurrentNode).toBe(persistedConversation.currNode);
				expect(selection.isCurrent()).toBe(true);
				persistedMessages.push(replacementAssistant);
				persistedMessages
					.find((item) => item.id === parent)!
					.children.push(replacementAssistant.id);
				persistedConversation.currNode = replacementAssistant.id;
				return {
					message: replacementAssistant,
					parentIsRoot: false,
					selected: true,
					lastModified: 3
				};
			}
		);
		vi.spyOn(DatabaseService, 'updateCurrentNode').mockImplementation(async (_convId, nodeId) => {
			persistedConversation = { ...persistedConversation, currNode: nodeId };
		});
		vi.spyOn(internalChatStore, 'streamChatCompletion').mockImplementation(
			async (_messages, _assistantMessage, _onComplete, onError) => {
				persistedConversation = { ...persistedConversation, currNode: 'user' };
				conversationsStore.activeMessages = conversationsStore.activeMessages.filter(
					(item) => item.id !== 'replacement-assistant'
				);
				onError?.(new Error('agentic stream failed'));
			}
		);

		await chatStore.updateMessage('user', 'Edited');

		expect(conversationsStore.activeMessages.find((item) => item.id === 'user')?.content).toBe(
			'Edited'
		);
		conversationsStore.clearActiveConversation();
		await conversationsStore.loadConversation('stream-conversation');
		expect(conversationsStore.activeMessages.find((item) => item.id === 'user')?.content).toBe(
			'Edited'
		);
	});

	it('cleans up a failed assistant even after another conversation becomes active', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		conversationsStore.activeConversation = { id: 'stream-conversation' } as DatabaseConversation;
		const binding = internalChatStore.captureGenerationModel();
		conversationsStore.activeConversation = {
			id: 'other-conversation',
			name: 'Other',
			currNode: null,
			lastModified: 1
		};
		const failedAssistant = message('failed-assistant', 'user-message', [], MessageRole.ASSISTANT);
		const deleteBranch = vi
			.spyOn(DatabaseService, 'deleteEmptyAssistantMessage')
			.mockResolvedValue({ parentId: 'user-message', lastModified: 2 });
		vi.spyOn(ChatService, 'sendMessage').mockImplementation(async (_messages, options) => {
			await options?.onError?.(new Error('stream failed'));
		});

		await expect(
			internalChatStore.streamChatCompletion([], failedAssistant, undefined, undefined, binding)
		).rejects.toThrow('stream failed');

		expect(deleteBranch).toHaveBeenCalledWith(
			'stream-conversation',
			'failed-assistant',
			'user-message'
		);
	});

	it('passes the replacement node into the atomic delete without a prior current-node write', async () => {
		conversationsStore.activeConversation = {
			id: 'stream-conversation',
			name: 'Conversation',
			currNode: 'assistant',
			lastModified: 1
		};
		const root = { ...message('root', null, ['user'], MessageRole.SYSTEM), type: MessageType.ROOT };
		const user = message('user', 'root', ['assistant'], MessageRole.USER);
		const assistant = message('assistant', 'user', [], MessageRole.ASSISTANT);
		conversationsStore.activeMessages = [user, assistant];
		vi.spyOn(conversationsStore, 'getConversationMessages').mockResolvedValue([
			root,
			user,
			assistant
		]);
		const updateCurrentNode = vi.spyOn(conversationsStore, 'updateCurrentNode');
		const deleteBranch = vi
			.spyOn(DatabaseService, 'deleteMessageCascading')
			.mockResolvedValue(['assistant']);
		vi.spyOn(conversationsStore, 'refreshActiveMessages').mockResolvedValue();
		vi.spyOn(conversationsStore, 'refreshConversationTimestamp').mockResolvedValue();

		await chatStore.deleteMessage('assistant');

		expect(updateCurrentNode).not.toHaveBeenCalled();
		expect(deleteBranch).toHaveBeenCalledWith('stream-conversation', 'assistant', 'user');
	});

	it('preserves completed turns and appends after the current assistant on a later failure', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => undefined);
		conversationsStore.activeConversation = {
			id: 'stream-conversation',
			name: 'Conversation',
			currNode: 'assistant',
			lastModified: 1
		};
		const user = message('user', 'root', ['assistant'], MessageRole.USER);
		const assistant = message('assistant', 'user', ['tool'], MessageRole.ASSISTANT);
		const tool = message('tool', 'assistant', ['assistant-2'], MessageRole.TOOL);
		const assistant2 = message('assistant-2', 'tool', [], MessageRole.ASSISTANT);
		const nextUser = message('next-user', 'assistant-2', [], MessageRole.USER);
		conversationsStore.activeMessages = [user, assistant];

		vi.spyOn(agenticStore, 'getConfig').mockReturnValue({
			enabled: true,
			maxTurns: 3,
			maxToolPreviewLines: 10
		});
		vi.spyOn(DatabaseService, 'updateMessage').mockResolvedValue();
		vi.spyOn(DatabaseService, 'completeAgenticAssistant').mockImplementation(
			async (identity, updates) => ({
				...(identity.assistantMessageId === 'assistant' ? assistant : assistant2),
				...updates,
				agentic: { operationId: identity.operationId, calls: [] }
			})
		);
		vi.spyOn(DatabaseService, 'transitionAgenticToolCall').mockResolvedValue({
			assistant,
			result: tool,
			branch: { message: tool, parentIsRoot: false, selected: true, lastModified: 2 }
		});
		vi.spyOn(DatabaseService, 'deleteEmptyAssistantMessage').mockResolvedValue(null);
		const createBranch = vi
			.spyOn(DatabaseService, 'createOperationMessageBranch')
			.mockImplementationOnce(async (_input, parent, selection) => {
				expect(parent).toBe(tool.id);
				expect(selection.expectedCurrentNode).toBe(tool.id);
				expect(selection.isCurrent()).toBe(true);
				return { message: assistant2, parentIsRoot: false, selected: true, lastModified: 3 };
			})
			.mockImplementationOnce(async (_input, parent, selection) => {
				expect(parent).toBe(assistant2.id);
				expect(selection.expectedCurrentNode).toBe(assistant2.id);
				expect(selection.isCurrent()).toBe(true);
				return { message: nextUser, parentIsRoot: false, selected: true, lastModified: 4 };
			});
		vi.spyOn(conversationsStore, 'updateConversationCurrentNode').mockResolvedValue();
		vi.spyOn(conversationsStore, 'refreshConversationTimestamp').mockResolvedValue();
		const deleteBranch = vi
			.spyOn(DatabaseService, 'deleteMessageCascading')
			.mockResolvedValue(['assistant', 'tool', 'assistant-2']);
		vi.spyOn(agenticStore, 'runAgenticFlow').mockImplementation(async ({ callbacks, options }) => {
			const identity = {
				conversationId: 'stream-conversation',
				operationId: options!.operationId!,
				assistantMessageId: 'assistant'
			};
			await callbacks.onToolCallState?.(identity, 'call', {
				status: 'completed',
				result: { content: 'result' }
			});
			await callbacks.createAssistantMessage?.();
			await callbacks.onAssistantTurnComplete?.(
				{ ...identity, assistantMessageId: 'assistant-2' },
				'<!-- llm-error -->failed',
				undefined,
				undefined,
				undefined
			);
			await callbacks.onError?.(new Error('later turn failed'));
			return { handled: true, error: new Error('later turn failed') };
		});

		await expect(
			internalChatStore.streamChatCompletion(
				[user],
				assistant,
				undefined,
				undefined,
				internalChatStore.captureGenerationModel()
			)
		).rejects.toThrow('later turn failed');

		expect(deleteBranch).not.toHaveBeenCalled();
		expect(conversationsStore.activeMessages.map((item) => item.id)).toEqual([
			'user',
			'assistant',
			'tool',
			'assistant-2'
		]);
		expect(conversationsStore.activeConversation.currNode).toBe('assistant-2');

		await chatStore.addMessage(MessageRole.USER, 'next');
		expect(createBranch).toHaveBeenLastCalledWith(
			expect.objectContaining({ content: 'next' }),
			'assistant-2',
			expect.objectContaining({ conversationId: 'stream-conversation' })
		);
	});
});
