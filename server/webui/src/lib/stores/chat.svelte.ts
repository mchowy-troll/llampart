/**
 * chatStore - Reactive State Store for Chat Operations
 *
 * Manages chat lifecycle, streaming, message operations, and processing state.
 *
 * **Architecture & Relationships:**
 * - **ChatService**: Stateless API layer (sendMessage, streaming)
 * - **chatStore** (this): Reactive state + business logic
 * - **conversationsStore**: Conversation persistence and navigation
 *
 * @see ChatService in services/chat.service.ts for API operations
 */

import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { t } from '$lib/i18n';
import { toast } from 'svelte-sonner';
import { DatabaseService } from '$lib/services/database.service';
import { ChatService } from '$lib/services/chat.service';
import {
	backendGenerationRate,
	mergeGenerationTimings,
	liveInferenceStore
} from '$lib/stores/live-inference.svelte';
import { preserveInitialPromptTimings } from '$lib/utils/provider-statistics';
import { hasFormProposal, readFormDeclaration, formVisibleText } from '$lib/forms/form-protocol';
import { compileFormDeclaration } from '$lib/forms/form-compiler';
import { formDefaults, validateInteractiveForm } from '$lib/services/interactive-forms';
import type { InteractiveForm } from '$lib/types/interactive-forms';
import { getApiProvider } from '$lib/services/providers';
import { conversationsStore } from '$lib/stores/conversations.svelte';
import { config, settingsStore } from '$lib/stores/settings.svelte';
import { agenticStore } from '$lib/stores/agentic.svelte';
import { mcpResourceStore } from '$lib/stores/mcp-resources.svelte';
import { contextSize, isRouterMode } from '$lib/stores/backend.svelte';
import { modelsStore } from '$lib/stores/models.svelte';
import { isAbortError, withAbortSignal } from '$lib/utils/abort';
import {
	filterByLeafNodeId,
	findDescendantMessages,
	findLeafNode,
	findMessageById
} from '$lib/utils/branching';
import { normalizeModelName } from '$lib/utils/model-names';
import { modelInfoForResponse } from '$lib/utils/message-model-info';
import { uuid } from '$lib/utils/uuid';
import type { AgenticMessageIdentity } from '$lib/types/agentic';
import { generateConversationTitle } from '$lib/utils/text';
import {
	MAX_INACTIVE_CONVERSATION_STATES,
	INACTIVE_CONVERSATION_STATE_MAX_AGE_MS,
	SYSTEM_MESSAGE_PLACEHOLDER,
	TITLE_GENERATION,
	getLocalizedTitleGenerationPrompt
} from '$lib/constants';
import type {
	ChatMessageTimings,
	ChatMessagePromptProgress,
	ChatStreamCallbacks,
	ChatComposerDraft,
	ChatSendAdmission,
	ChatSendCompletion,
	ChatSendOperation,
	ChatSendRejectionReason,
	ErrorDialogState
} from '$lib/types/chat';
import type { ApiProcessingState, DatabaseMessage, DatabaseMessageExtra } from '$lib/types';
import type { ChatStreamCheckpoint } from '$lib/types/settings';
import type {
	CommittedMessageBranch,
	ConversationBranchSelection,
	McpServerOverride
} from '$lib/types/database';
import type { OperationModel, ProviderRequestContext } from '$lib/types/provider';
import { ErrorDialogType, MessageRole, MessageType } from '$lib/enums';
import {
	hasConversationWriters,
	queuedGenerationReady,
	withConversationWriter,
	type ConversationWriterKind
} from '$lib/services/conversation-writers';

interface ConversationStateEntry {
	lastAccessed: number;
}

class ComposerDraft implements ChatComposerDraft {
	readonly id = uuid();
	private text = $state('');
	private attachments = $state<ChatUploadedFile[]>([]);
	revision = $state(0);
	get message(): string {
		return this.text;
	}
	set message(value: string) {
		this.text = value;
		this.revision++;
	}
	get files(): ChatUploadedFile[] {
		return this.attachments;
	}
	set files(value: ChatUploadedFile[]) {
		this.attachments = value;
		this.revision++;
	}
}

interface SendReservation {
	operationId: string;
	controller: AbortController;
	conversationId: string | null;
	parentId: string | null;
	selectionRevision: number;
	branchSelection: ConversationBranchSelection | null;
	generationModel: GenerationModel;
	activeConversation: DatabaseConversation | null;
	systemPrompt: string;
	admit: (message: DatabaseMessage) => void;
	assertCurrent: () => void;
}

class SendRejectedError extends Error {
	constructor(
		readonly reason: ChatSendRejectionReason,
		message = `Message not accepted: ${reason}`
	) {
		super(message);
	}
}

export interface GenerationModel {
	readonly providerRequestContext: ProviderRequestContext;
	readonly operationModel: OperationModel;
	readonly apiOptions: Readonly<Record<string, unknown>>;
}

import {
	projectMessageContext,
	resolveHistoricalContextTotal
} from '$lib/utils/context-statistics';
export { resolveHistoricalContextTotal } from '$lib/utils/context-statistics';

class ChatStore {
	activeProcessingState = $state<ApiProcessingState | null>(null);
	currentResponse = $state('');
	errorDialogState = $state<ErrorDialogState | null>(null);
	isLoading = $state(false);
	isReasoning = $state(false);
	chatLoadingStates = new SvelteMap<string, boolean>();
	chatStreamingStates = new SvelteMap<string, { response: string; messageId: string }>();
	chatReasoningStates = new SvelteMap<string, boolean>();
	private abortControllers = new SvelteMap<string, AbortController>();
	private preEncodeAbortController: AbortController | null = null;
	private processingStates = new SvelteMap<string, ApiProcessingState | null>();
	private formPreparations = new SvelteMap<
		string,
		{
			operationId: string;
			messageId: string;
			isCurrent: () => boolean;
		}
	>();

	isPreparingForm(conversationId: string, messageId: string): boolean {
		const preparation = this.formPreparations.get(conversationId);
		return preparation?.messageId === messageId && preparation.isCurrent();
	}
	private conversationStateTimestamps = new SvelteMap<string, ConversationStateEntry>();
	private resumingStreams = new Map<string, string>();
	private conversationOperationLocks = new SvelteSet<string>();
	private sendReservations = new Map<string, SendReservation>();
	private assistantOperations = new SvelteMap<
		string,
		{
			operationId: string;
			messageId: string;
			branchTailId: string;
			controller: AbortController;
		}
	>();

	/** Exact message/operation ownership; never infer activity from list position. */
	isAssistantActive(conversationId: string, messageId: string): boolean {
		const operation = this.assistantOperations.get(conversationId);
		return (
			operation?.messageId === messageId &&
			!operation.controller.signal.aborted &&
			this.abortControllers.get(conversationId) === operation.controller &&
			conversationsStore.isMessageInActiveProjection(conversationId, operation.branchTailId)
		);
	}

	private trackAssistantOperation(
		message: DatabaseMessage,
		operationId: string,
		controller: AbortController
	): void {
		this.assistantOperations.set(message.convId, {
			operationId,
			messageId: message.id,
			branchTailId: message.id,
			controller
		});
		controller.signal.addEventListener(
			'abort',
			() => {
				const operation = this.assistantOperations.get(message.convId);
				if (operation?.operationId === operationId && operation.controller === controller) {
					// Notify Svelte about signal.aborted, but retain startup ownership so
					// entering the stream cannot replace a stopped controller with a new one.
					this.assistantOperations.set(message.convId, { ...operation });
				}
			},
			{ once: true }
		);
	}

	private clearAssistantOperation(
		conversationId: string,
		controller: AbortController,
		operationId: string
	): void {
		const operation = this.assistantOperations.get(conversationId);
		if (operation?.controller === controller && operation.operationId === operationId)
			this.assistantOperations.delete(conversationId);
	}

	private ownsAssistantOperation(
		conversationId: string,
		controller: AbortController,
		operationId: string
	): boolean {
		const operation = this.assistantOperations.get(conversationId);
		return (
			operation?.operationId === operationId &&
			operation.controller === controller &&
			this.abortControllers.get(conversationId) === controller
		);
	}

	private publishOperationBranch(
		branch: CommittedMessageBranch,
		selection: ConversationBranchSelection
	): void {
		conversationsStore.publishCommittedBranch(branch, selection);
		if (branch.selected && selection.isCurrent()) selection.expectedCurrentNode = branch.message.id;
	}
	private composerDrafts = new Map<string, ChatComposerDraft>();
	/** Last minimal-mode omitted option list announced per conversation in this session. */
	private minimalOmittedNotices = new Map<string, string>();
	private composerDraftVersion = $state(0);
	private systemMessageSaveLocks = new Set<string>();
	private activeConversationId = $state<string | null>(null);
	private isStreamingActive = $state(false);
	private isEditModeActive = $state(false);
	private addFilesHandler: ((files: File[]) => void) | null = $state(null);
	pendingEditMessageId = $state<string | null>(null);
	private messageUpdateCallback:
		((messageId: string, updates: Partial<DatabaseMessage>) => void) | null = null;

	private composerOwnerKey(): string {
		return JSON.stringify([
			conversationsStore.activeConversation?.id ?? null,
			conversationsStore.composerBranchId
		]);
	}

	getComposerDraft(): ChatComposerDraft {
		void this.composerDraftVersion;
		const key = this.composerOwnerKey();
		let draft = this.composerDrafts.get(key);
		if (!draft) this.composerDrafts.set(key, (draft = new ComposerDraft()));
		return draft;
	}

	async prepareComposerFiles(
		files: File[],
		prepare: (files: File[]) => Promise<ChatUploadedFile[]>
	): Promise<void> {
		const draft = this.getComposerDraft();
		const placeholders: ChatUploadedFile[] = files.map((file) => ({
			id: uuid(),
			name: file.name,
			size: file.size,
			type: file.type,
			file,
			isLoading: true
		}));
		// Own the raw files before the first await. Removing a placeholder is an
		// explicit user action; late preview work must not reinsert it elsewhere.
		draft.files = [...draft.files, ...placeholders];
		let processed: ChatUploadedFile[] = [];
		try {
			processed = await prepare(files);
		} catch {
			this.showErrorDialog({
				type: ErrorDialogType.SERVER,
				message: t('attachments.fileUploadError')
			});
		} finally {
			const replacements = new Map<string, ChatUploadedFile>(
				placeholders.map((placeholder, index) => [
					placeholder.id,
					processed[index]
						? { ...processed[index], id: placeholder.id, isLoading: false }
						: { ...placeholder, isLoading: false, loadError: t('attachments.fileUploadError') }
				])
			);
			draft.files = draft.files.map((file) => replacements.get(file.id) ?? file);
		}
	}

	private moveComposerDraft(draft: ChatComposerDraft): void {
		const key = this.composerOwnerKey();
		const target = this.composerDrafts.get(key);
		if (target && target !== draft && target.revision !== 0) return;
		for (const [owner, candidate] of this.composerDrafts) {
			if (candidate === draft) this.composerDrafts.delete(owner);
		}
		this.composerDrafts.set(key, draft);
		this.composerDraftVersion++;
	}

	/** A committed extension is still the same draft branch on a later revisit. */
	private linkComposerDraft(
		draft: ChatComposerDraft,
		conversationId: string,
		nodeId: string
	): void {
		const key = JSON.stringify([conversationId, nodeId]);
		const existing = this.composerDrafts.get(key);
		if (existing !== draft && (!existing || existing.revision === 0)) {
			this.composerDrafts.set(key, draft);
			this.composerDraftVersion++;
		}
	}

	/** UI reflects the same reservation/operation lock as admission, including titles. */
	isSendPending(): boolean {
		const key = conversationsStore.activeConversation?.id ?? '__new_conversation__';
		return (
			this.conversationOperationLocks.has('__new_conversation__') ||
			this.conversationOperationLocks.has(key)
		);
	}

	private setChatLoading(convId: string, loading: boolean): void {
		this.touchConversationState(convId);
		if (loading) {
			this.chatLoadingStates.set(convId, true);
			if (convId === conversationsStore.activeConversation?.id) this.isLoading = true;
		} else {
			this.chatLoadingStates.delete(convId);
			if (convId === conversationsStore.activeConversation?.id) this.isLoading = false;
		}
	}
	private setChatStreaming(convId: string, response: string, messageId: string): void {
		this.touchConversationState(convId);
		this.chatStreamingStates.set(convId, { response, messageId });
		if (convId === conversationsStore.activeConversation?.id) this.currentResponse = response;
	}
	private clearChatStreaming(convId: string): void {
		this.chatStreamingStates.delete(convId);
		if (convId === conversationsStore.activeConversation?.id) this.currentResponse = '';
	}
	private setChatReasoning(convId: string, reasoning: boolean): void {
		this.touchConversationState(convId);
		if (reasoning) {
			this.chatReasoningStates.set(convId, true);
			if (convId === conversationsStore.activeConversation?.id) this.isReasoning = true;
		} else {
			this.chatReasoningStates.delete(convId);
			if (convId === conversationsStore.activeConversation?.id) this.isReasoning = false;
		}
	}
	private getChatStreaming(convId: string): { response: string; messageId: string } | undefined {
		return this.chatStreamingStates.get(convId);
	}
	syncLoadingStateForChat(convId: string): void {
		this.isLoading = this.chatLoadingStates.get(convId) || false;
		const s = this.chatStreamingStates.get(convId);
		this.currentResponse = s?.response || '';
		this.isReasoning = this.chatReasoningStates.get(convId) || false;
		this.isStreamingActive = s !== undefined;
		this.setActiveProcessingConversation(convId);
		// Sync streaming content to activeMessages so UI displays current content
		if (s?.response && s?.messageId) {
			const idx = conversationsStore.findMessageIndex(s.messageId);
			if (idx !== -1 && !conversationsStore.activeMessages[idx].interactiveForm) {
				conversationsStore.updateMessageAtIndex(idx, { content: s.response });
			}
		}
	}

	clearUIState(): void {
		if (this.activeConversationId) {
			this.formPreparations.delete(this.activeConversationId);
		}
		this.isLoading = false;
		this.currentResponse = '';
		this.isReasoning = false;
		this.isStreamingActive = false;
	}

	setActiveProcessingConversation(conversationId: string | null): void {
		this.activeConversationId = conversationId;
		this.activeProcessingState = conversationId
			? this.processingStates.get(conversationId) || null
			: null;
	}

	getProcessingState(conversationId: string): ApiProcessingState | null {
		return this.processingStates.get(conversationId) || null;
	}

	private setProcessingState(conversationId: string, state: ApiProcessingState | null): void {
		if (state === null) this.processingStates.delete(conversationId);
		else this.processingStates.set(conversationId, state);
		if (conversationId === this.activeConversationId) this.activeProcessingState = state;
	}

	clearProcessingState(conversationId: string): void {
		this.formPreparations.delete(conversationId);
		this.processingStates.delete(conversationId);
		if (conversationId === this.activeConversationId) this.activeProcessingState = null;
	}

	getActiveProcessingState(): ApiProcessingState | null {
		return this.activeProcessingState;
	}

	getCurrentProcessingStateSync(): ApiProcessingState | null {
		return this.activeProcessingState;
	}

	private setStreamingActive(active: boolean): void {
		this.isStreamingActive = active;
	}

	isStreaming(): boolean {
		return this.isStreamingActive;
	}

	/** Called only on demand by repair; never subscribed to by historical Markdown. */
	isVisualizationRepairIdle(convId: string): boolean {
		const processing = this.processingStates.get(convId);
		// Writer scopes include Abort/Stop and pending persistence after UI cleanup.
		// A retained, inactive AbortController alone is not evidence of active work.
		return !(
			hasConversationWriters(convId) ||
			(processing && processing.status !== 'idle') ||
			this.chatLoadingStates.has(convId) ||
			this.chatStreamingStates.has(convId) ||
			this.resumingStreams.has(convId) ||
			this.conversationOperationLocks.has(convId) ||
			this.conversationOperationLocks.has('__new_conversation__') ||
			agenticStore.isRunning(convId) ||
			ChatService.getResumableState(convId)
		);
	}

	private withActiveConversationWriter<T>(
		operation: () => Promise<T>,
		kind: ConversationWriterKind = 'write'
	): Promise<T> {
		const conversationId = conversationsStore.activeConversation?.id;
		return withConversationWriter(
			conversationId,
			() => {
				if (conversationsStore.activeConversation?.id !== conversationId)
					throw new Error('Conversation context changed before queued operation');
				return operation();
			},
			kind
		);
	}

	private abortRequest(convId?: string): void {
		if (convId) {
			const c = this.abortControllers.get(convId);
			if (c) {
				c.abort();
				this.abortControllers.delete(convId);
			}
		} else {
			for (const c of this.abortControllers.values()) c.abort();
			this.abortControllers.clear();
		}
	}

	handleProviderSourceSwitch(): void {
		for (const reservation of this.sendReservations.values()) reservation.controller.abort();
		const activeConversationIds = [...this.abortControllers.keys()];
		ChatService.invalidateProviderRequestContexts();
		this.cancelPreEncode();
		this.abortRequest();
		for (const convId of activeConversationIds) {
			void ChatService.stopResumableStream(convId);
		}
		ChatService.discardAllResumableStreams();
		for (const convId of this.chatLoadingStates.keys()) {
			this.setChatLoading(convId, false);
			this.clearChatStreaming(convId);
			this.setChatReasoning(convId, false);
			this.setProcessingState(convId, null);
		}
		this.setStreamingActive(false);
	}

	/** Once per conversation per session, again only when the omitted list changes. */
	private notifyMinimalOmitted(convId: string, omitted: string[]): void {
		const signature = [...new Set(omitted)].sort().join('\n');
		if (this.minimalOmittedNotices.get(convId) === signature) return;
		this.minimalOmittedNotices.set(convId, signature);
		toast.info(t('settings.minimalContextOmitted').replace('{keys}', () => omitted.join(', ')));
	}

	private showErrorDialog(state: ErrorDialogState | null): void {
		this.errorDialogState = state;
	}

	private getErrorMessage(error: unknown): string {
		return error instanceof Error ? error.message : 'Unknown error';
	}

	dismissErrorDialog(): void {
		this.errorDialogState = null;
	}

	clearEditMode(): void {
		this.isEditModeActive = false;
		this.addFilesHandler = null;
	}

	isEditing(): boolean {
		return this.isEditModeActive;
	}

	setEditModeActive(handler: (files: File[]) => void): void {
		this.isEditModeActive = true;
		this.addFilesHandler = handler;
	}

	getAddFilesHandler(): ((files: File[]) => void) | null {
		return this.addFilesHandler;
	}

	clearPendingEditMessageId(): void {
		this.pendingEditMessageId = null;
	}

	getAllLoadingChats(): string[] {
		return Array.from(this.chatLoadingStates.keys());
	}

	getAllStreamingChats(): string[] {
		return Array.from(this.chatStreamingStates.keys());
	}

	getChatStreamingPublic(convId: string): { response: string; messageId: string } | undefined {
		return this.getChatStreaming(convId);
	}

	isChatLoadingPublic(convId: string): boolean {
		return this.chatLoadingStates.get(convId) || false;
	}

	private isChatLoadingInternal(convId: string): boolean {
		return this.chatLoadingStates.has(convId) || this.conversationOperationLocks.has(convId);
	}

	private touchConversationState(convId: string): void {
		this.conversationStateTimestamps.set(convId, { lastAccessed: Date.now() });
	}

	cleanupOldConversationStates(activeConversationIds?: string[]): number {
		const now = Date.now();
		const activeIdsList = activeConversationIds ?? [];
		const preserveIds = this.activeConversationId
			? [...activeIdsList, this.activeConversationId]
			: activeIdsList;
		const allConvIds = [
			...new Set([
				...this.chatLoadingStates.keys(),
				...this.chatStreamingStates.keys(),
				...this.abortControllers.keys(),
				...this.processingStates.keys(),
				...this.conversationStateTimestamps.keys()
			])
		];
		const cleanupCandidates: Array<{ convId: string; lastAccessed: number }> = [];
		for (const convId of allConvIds) {
			if (preserveIds.includes(convId)) continue;
			if (this.chatLoadingStates.get(convId)) continue;
			if (this.chatStreamingStates.has(convId)) continue;
			const ts = this.conversationStateTimestamps.get(convId);
			cleanupCandidates.push({ convId, lastAccessed: ts?.lastAccessed ?? 0 });
		}
		cleanupCandidates.sort((a, b) => a.lastAccessed - b.lastAccessed);
		let cleanedUp = 0;
		for (const { convId, lastAccessed } of cleanupCandidates) {
			if (
				cleanupCandidates.length - cleanedUp > MAX_INACTIVE_CONVERSATION_STATES ||
				now - lastAccessed > INACTIVE_CONVERSATION_STATE_MAX_AGE_MS
			) {
				this.cleanupConversationState(convId);
				cleanedUp++;
			}
		}
		return cleanedUp;
	}
	private cleanupConversationState(convId: string): void {
		const c = this.abortControllers.get(convId);
		if (c && !c.signal.aborted) c.abort();
		this.chatLoadingStates.delete(convId);
		this.chatStreamingStates.delete(convId);
		this.abortControllers.delete(convId);
		this.processingStates.delete(convId);
		this.conversationStateTimestamps.delete(convId);
	}
	getTrackedConversationCount(): number {
		return new Set([
			...this.chatLoadingStates.keys(),
			...this.chatStreamingStates.keys(),
			...this.abortControllers.keys(),
			...this.processingStates.keys()
		]).size;
	}

	private getMessageByIdWithRole(
		messageId: string,
		expectedRole?: MessageRole
	): { message: DatabaseMessage; index: number } | null {
		const index = conversationsStore.findMessageIndex(messageId);
		if (index === -1) return null;
		const message = conversationsStore.activeMessages[index];
		if (expectedRole && message.role !== expectedRole) return null;
		return { message, index };
	}

	async addMessage(
		role: MessageRole,
		content: string,
		type: MessageType = MessageType.TEXT,
		parent: string = '-1',
		extras?: DatabaseMessageExtra[],
		convId = conversationsStore.activeConversation?.id,
		onPersisted?: (message: DatabaseMessage) => void,
		beforePersist?: () => void,
		selection = conversationsStore.captureBranchSelection(convId ?? '')
	): Promise<DatabaseMessage> {
		if (!convId) throw new Error('No active conversation');
		let parentId: string | null;
		if (parent === '-1') {
			const am =
				conversationsStore.activeConversation?.id === convId
					? conversationsStore.activeMessages
					: [];
			if (am.length > 0) parentId = am[am.length - 1].id;
			else {
				const conversation =
					conversationsStore.activeConversation?.id === convId
						? conversationsStore.activeConversation
						: await DatabaseService.getConversation(convId);
				const all = await conversationsStore.getConversationMessages(convId);
				const r = all.find((m) => m.parent === null && m.type === 'root');
				parentId =
					conversation?.currNode || r?.id || (await DatabaseService.createRootMessage(convId));
			}
		} else parentId = parent;
		beforePersist?.();
		const branch = await DatabaseService.createOperationMessageBranch(
			{
				convId,
				role,
				content,
				type,
				timestamp: Date.now(),
				toolCalls: '',
				children: [],
				extra: extras
			},
			parentId!,
			selection
		);
		const message = branch.message;
		// createMessageBranch has committed. Later projection/metadata failures must
		// never turn this durable user into a rejected intent.
		onPersisted?.(message);
		this.publishOperationBranch(branch, selection);
		return message;
	}

	async addSystemPrompt(): Promise<void> {
		const draft = this.getComposerDraft();
		await this.withActiveConversationWriter(() => this.addSystemPromptImpl(draft));
	}

	private async addSystemPromptImpl(draft: ChatComposerDraft): Promise<void> {
		let activeConv = conversationsStore.activeConversation;
		if (!activeConv) {
			const selectionRevision = conversationsStore.selectionRevision + 1;
			const convId = await conversationsStore.createConversation(undefined, {
				isCurrent: () =>
					conversationsStore.selectionRevision === selectionRevision &&
					!conversationsStore.activeConversation,
				onActivated: () => this.moveComposerDraft(draft)
			});
			if (
				conversationsStore.selectionRevision !== selectionRevision ||
				conversationsStore.activeConversation?.id !== convId
			)
				return;
			activeConv =
				conversationsStore.activeConversation?.id === convId
					? conversationsStore.activeConversation
					: ((await DatabaseService.getConversation(convId)) ?? null);
		}
		if (!activeConv) return;
		const firstActiveMessage =
			conversationsStore.activeConversation?.id === activeConv.id
				? conversationsStore.activeMessages[0]
				: undefined;
		try {
			const allMessages = await conversationsStore.getConversationMessages(activeConv.id);
			const rootMessage = allMessages.find((m) => m.type === 'root' && m.parent === null);
			const rootId = rootMessage
				? rootMessage.id
				: await DatabaseService.createRootMessage(activeConv.id);
			const existingSystemMessage = allMessages.find(
				(m) => m.role === MessageRole.SYSTEM && m.parent === rootId
			);
			if (existingSystemMessage) {
				if (conversationsStore.activeConversation?.id !== activeConv.id) return;
				this.pendingEditMessageId = existingSystemMessage.id;
				if (!conversationsStore.activeMessages.some((m) => m.id === existingSystemMessage.id))
					conversationsStore.prependSystemMessageToActive(
						existingSystemMessage,
						firstActiveMessage?.id
					);
				return;
			}
			const systemMessage = await DatabaseService.insertSystemPrompt(
				activeConv.id,
				SYSTEM_MESSAGE_PLACEHOLDER,
				rootId,
				firstActiveMessage?.parent === rootId ? firstActiveMessage.id : undefined
			);
			conversationsStore.messagePublished(activeConv.id);
			if (conversationsStore.activeConversation?.id === activeConv.id) {
				conversationsStore.prependSystemMessageToActive(systemMessage, firstActiveMessage?.id);
				this.pendingEditMessageId = systemMessage.id;
			}
			await conversationsStore.refreshConversationTimestamp(activeConv.id);
		} catch (error) {
			console.error('Failed to add system prompt:', error);
		}
	}

	/** Edits one system prompt in place without changing an in-flight generation's history. */
	async editSystemMessage(convId: string, messageId: string, newContent: string): Promise<void> {
		await withConversationWriter(convId, () =>
			this.editSystemMessageImpl(convId, messageId, newContent)
		);
	}

	private async editSystemMessageImpl(
		convId: string,
		messageId: string,
		newContent: string
	): Promise<void> {
		if (this.systemMessageSaveLocks.has(messageId)) {
			throw new Error('System message save already in progress');
		}
		this.systemMessageSaveLocks.add(messageId);
		try {
			// Both IDs belong to the edit, never to the selection after an await.
			const messages = await conversationsStore.getConversationMessages(convId);
			const message = findMessageById(messages, messageId);
			if (
				!message ||
				message.convId !== convId ||
				message.role !== MessageRole.SYSTEM ||
				message.type === MessageType.ROOT
			) {
				throw new Error('System message not found in the target conversation');
			}
			await DatabaseService.updateConversationMessage(convId, messageId, { content: newContent });
			conversationsStore.messagePublished(convId, messageId);
			if (conversationsStore.activeConversation?.id === convId) {
				const index = conversationsStore.findMessageIndex(messageId);
				// Replace only content; preserve current graph metadata and operation snapshots.
				conversationsStore.updateMessageAtIndex(index, { content: newContent });
			}
			await conversationsStore.refreshConversationTimestamp(convId);
		} finally {
			this.systemMessageSaveLocks.delete(messageId);
		}
	}

	async removeSystemPromptPlaceholder(messageId: string): Promise<boolean> {
		return (
			(await this.withActiveConversationWriter(() =>
				this.removeSystemPromptPlaceholderImpl(messageId)
			)) ?? false
		);
	}

	private async removeSystemPromptPlaceholderImpl(messageId: string): Promise<boolean> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv) return false;
		try {
			const allMessages = await conversationsStore.getConversationMessages(activeConv.id);
			const systemMessage = findMessageById(allMessages, messageId);
			if (!systemMessage || systemMessage.role !== MessageRole.SYSTEM) return false;
			const rootMessage = allMessages.find((m) => m.type === 'root' && m.parent === null);
			if (!rootMessage) return false;
			if (allMessages.length === 2 && systemMessage.children.length === 0) {
				await conversationsStore.deleteConversation(activeConv.id);
				return true;
			}
			await DatabaseService.removeSystemPrompt(activeConv.id, messageId);
			conversationsStore.messagePublished(activeConv.id);
			if (conversationsStore.activeConversation?.id === activeConv.id) {
				for (const childId of systemMessage.children) {
					const childIndex = conversationsStore.findMessageIndex(childId);
					if (childIndex !== -1)
						conversationsStore.updateMessageAtIndex(childIndex, { parent: rootMessage.id });
				}
				const systemIndex = conversationsStore.findMessageIndex(messageId);
				if (systemIndex !== -1) conversationsStore.removeMessageAtIndex(systemIndex);
			}
			await conversationsStore.refreshConversationTimestamp(activeConv.id);
			return false;
		} catch (error) {
			console.error('Failed to remove system prompt placeholder:', error);
			return false;
		}
	}

	private async createAssistantMessage(
		convId: string,
		parentId: string,
		selection: ConversationBranchSelection,
		controller?: AbortController,
		operationId = uuid()
	): Promise<DatabaseMessage> {
		const operationController = controller ?? new AbortController();
		if (!controller) this.abortControllers.set(convId, operationController);
		const operationSelection = {
			...selection,
			isCurrent: () =>
				this.abortControllers.get(convId) === operationController &&
				!operationController.signal.aborted &&
				selection.isCurrent()
		};
		const branch = await DatabaseService.createOperationMessageBranch(
			{
				convId,
				type: MessageType.TEXT,
				role: MessageRole.ASSISTANT,
				content: '',
				timestamp: Date.now(),
				toolCalls: '',
				children: [],
				model: null
			},
			parentId,
			operationSelection
		).catch((error) => {
			if (
				this.abortControllers.get(convId) === operationController &&
				!operationController.signal.aborted
			)
				this.showErrorDialog({
					type: ErrorDialogType.SERVER,
					message: this.getErrorMessage(error)
				});
			this.clearGenerationState(convId, operationController);
			throw error;
		});
		if (this.abortControllers.get(convId) === operationController)
			this.trackAssistantOperation(branch.message, operationId, operationController);
		this.publishOperationBranch(branch, operationSelection);
		if (branch.selected && operationSelection.isCurrent())
			selection.expectedCurrentNode = branch.message.id;
		return branch.message;
	}

	/** Legacy callers still await completion; the return value is the durable admission. */
	async sendMessage(content: string, extras?: DatabaseMessageExtra[]): Promise<ChatSendAdmission> {
		const operation = this.beginSendMessage(content, extras);
		await operation.completion;
		return operation.admission;
	}

	beginSendMessage(content: string, extras?: DatabaseMessageExtra[]): ChatSendOperation {
		return this.startSendMessage(content, extras);
	}

	sendComposerDraft(
		prepare: (
			files: ChatUploadedFile[],
			model: string | null,
			signal: AbortSignal
		) => Promise<DatabaseMessageExtra[]>,
		attachmentModelId: string | null = null
	): ChatSendOperation {
		const draft = this.getComposerDraft();
		const files = $state.snapshot(draft.files);
		return this.startSendMessage(
			draft.message.trim(),
			undefined,
			// A single-model backend may intentionally omit model on the wire while
			// conversion still needs its captured catalog ID (e.g. PDF vision policy).
			(model, signal, minimal) =>
				prepare(
					minimal ? files.filter((file) => !file.mcpPrompt) : files,
					model ?? attachmentModelId,
					signal
				),
			draft
		);
	}

	private startSendMessage(
		content: string,
		extras?: DatabaseMessageExtra[],
		prepare?: (
			model: string | null,
			signal: AbortSignal,
			minimalContextMode: boolean
		) => Promise<DatabaseMessageExtra[]>,
		draft?: ChatComposerDraft,
		formSubmission?: { messageId: string; formId: string },
		boundModel?: GenerationModel
	): ChatSendOperation {
		const operationId = uuid();
		let admitted: ChatSendAdmission | undefined;
		let resolveAdmission!: (result: ChatSendAdmission) => void;
		const admission = new Promise<ChatSendAdmission>((resolve) => (resolveAdmission = resolve));
		const reject = (reason: ChatSendRejectionReason, error?: Error): ChatSendCompletion => {
			admitted ??= { status: 'rejected', operationId, reason, error };
			resolveAdmission(admitted);
			return { status: 'rejected', admission: admitted, error };
		};
		const activeConversation = conversationsStore.activeConversation;
		const conversationId = activeConversation?.id ?? null;
		const operationKey = conversationId ?? '__new_conversation__';
		if (
			this.isSendPending() ||
			draft?.files.some((file) => file.isLoading) ||
			(conversationId && this.isChatLoadingInternal(conversationId))
		) {
			return { admission, completion: Promise.resolve(reject('busy')) };
		}
		// Reserve before any writer queue, file conversion or database await.
		this.conversationOperationLocks.add(operationKey);
		const controller = new AbortController();
		const revision = draft?.revision;
		let reservation: SendReservation | undefined;
		let failureReason: ChatSendRejectionReason = 'preparation-failed';
		const completion = (async (): Promise<ChatSendCompletion> => {
			try {
				// URL/form sends extend the branch without consuming its composer draft.
				const branchDraft = draft ?? this.getComposerDraft();
				const generationModel = boundModel ?? this.captureGenerationModel();
				const minimal =
					generationModel.operationModel.chatInstructions?.minimalContextMode === true;
				const resources = formSubmission || minimal ? [] : [...mcpResourceStore.attachments];
				const resourceExtras =
					formSubmission || minimal ? [] : $state.snapshot(mcpResourceStore.toMessageExtras());
				const frozenExtras = extras ? $state.snapshot(extras) : undefined;
				const selectionRevision = conversationsStore.selectionRevision;
				// DatabaseService represents an empty conversation with currNode: ''.
				// It is no parent, not a message ID; preserve real IDs for branch checks.
				const parentId =
					conversationsStore.activeMessages.at(-1)?.id ?? (activeConversation?.currNode || null);
				const currentReservation: SendReservation = {
					operationId,
					controller,
					conversationId,
					parentId,
					selectionRevision,
					branchSelection: conversationId
						? conversationsStore.captureBranchSelection(conversationId)
						: null,
					generationModel,
					activeConversation: activeConversation ? $state.snapshot(activeConversation) : null,
					systemPrompt: config().systemMessage?.toString().trim() ?? '',
					assertCurrent: () => {
						if (controller.signal.aborted) throw new SendRejectedError('cancelled');
						const currentParent =
							conversationsStore.activeMessages.at(-1)?.id ??
							(conversationsStore.activeConversation?.currNode || null);
						if (
							!ChatService.isProviderRequestContextCurrent(
								generationModel.providerRequestContext
							) ||
							conversationsStore.selectionRevision !== currentReservation.selectionRevision ||
							(conversationsStore.activeConversation?.id ?? null) !==
								currentReservation.conversationId ||
							currentParent !== currentReservation.parentId
						) {
							throw new SendRejectedError('context-changed');
						}
					},
					admit: (message) => {
						if (admitted) return;
						admitted = {
							status: 'accepted',
							operationId,
							conversationId: message.convId,
							userMessageId: message.id,
							parentId: message.parent
						};
						resolveAdmission(admitted);
						this.linkComposerDraft(branchDraft, message.convId, message.id);
						if (draft && draft.revision === revision) {
							draft.message = '';
							draft.files = minimal ? draft.files.filter((file) => file.mcpPrompt) : [];
						}
						// Acknowledge only the submitted snapshot, not newly attached resources.
						if (resourceExtras.length) {
							for (const resource of resources) {
								if (mcpResourceStore.attachments.includes(resource))
									mcpResourceStore.removeAttachment(resource.id);
							}
						}
					}
				};
				reservation = currentReservation;
				this.sendReservations.set(operationKey, currentReservation);
				if (conversationId) this.abortControllers.set(conversationId, controller);
				return await withConversationWriter(
					conversationId ?? undefined,
					async () => {
						currentReservation.assertCurrent();
						let preparedExtras = frozenExtras;
						if (prepare) {
							try {
								preparedExtras = await withAbortSignal(
									prepare(generationModel.operationModel.model, controller.signal, minimal),
									controller.signal
								);
							} catch (error) {
								if (controller.signal.aborted || isAbortError(error))
									throw new SendRejectedError('cancelled');
								if (formSubmission) throw error;
								throw new SendRejectedError('attachment-failed', this.getErrorMessage(error));
							}
						}
						currentReservation.assertCurrent();
						const allExtras = resourceExtras.length
							? [...(preparedExtras ?? []), ...resourceExtras]
							: preparedExtras;
						if (!formSubmission && !content.trim() && !preparedExtras?.length)
							throw new SendRejectedError('invalid-input');
						failureReason = 'storage-failed-before-user';
						return this.sendMessageImpl(
							content,
							allExtras,
							formSubmission,
							currentReservation,
							branchDraft
						);
					},
					'generation'
				);
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(this.getErrorMessage(error));
				if (admitted?.status === 'accepted') {
					return {
						status: controller.signal.aborted || isAbortError(error) ? 'stopped' : 'failed',
						admission: admitted,
						error: failure
					};
				}
				const reason =
					error instanceof SendRejectedError
						? error.reason
						: isAbortError(error)
							? 'cancelled'
							: failureReason;
				if (!(error instanceof SendRejectedError) && !isAbortError(error)) {
					console.error(
						'Message admission failed before user persistence:',
						{
							operationId,
							conversationId: reservation?.conversationId ?? conversationId,
							parentId: reservation?.parentId
						},
						error
					);
					// The composer presents its own rejection; other callers keep the dialog.
					if (!draft)
						this.showErrorDialog({
							type:
								failure.name === 'TimeoutError' ? ErrorDialogType.TIMEOUT : ErrorDialogType.SERVER,
							message: failure.message,
							contextInfo: (
								failure as Error & {
									contextInfo?: { n_prompt_tokens: number; n_ctx: number };
								}
							).contextInfo
						});
				}
				return reject(reason, failure);
			} finally {
				this.conversationOperationLocks.delete(operationKey);
				this.sendReservations.delete(operationKey);
				const id = reservation?.conversationId;
				if (id) {
					this.conversationOperationLocks.delete(id);
					if (this.abortControllers.get(id) === controller) {
						this.abortControllers.delete(id);
						this.setChatLoading(id, false);
					}
				}
			}
		})();
		return { admission, completion };
	}

	/** Same controlled send owner as the composer; no renderer-owned network or tools. */
	async submitInteractiveForm(messageId: string, formId: string): Promise<void> {
		if (config().interactiveFormsEnabled !== true) throw new Error('Forms disabled');
		const conversationId = conversationsStore.activeConversation?.id;
		if (!conversationId || !globalThis.navigator?.locks)
			throw new Error('Safe form submission is unavailable');
		if (this.isSendPending() || this.isChatLoadingInternal(conversationId))
			throw new Error('Conversation unavailable or busy');
		const selectionRevision = conversationsStore.selectionRevision;
		const parentId = conversationsStore.activeMessages.at(-1)?.id;
		const generationModel = this.captureGenerationModel();
		await navigator.locks.request(
			`llampart-form:${conversationId}:${formId}`,
			{ ifAvailable: true },
			async (lock) => {
				if (
					!lock ||
					conversationsStore.activeConversation?.id !== conversationId ||
					conversationsStore.selectionRevision !== selectionRevision ||
					conversationsStore.activeMessages.at(-1)?.id !== parentId
				)
					throw new Error('Form submission is already in progress or the conversation changed');
				const operation = this.startSendMessage(
					'',
					undefined,
					async () => {
						await conversationsStore.flushInteractiveForm(formId);
						return [];
					},
					undefined,
					{ messageId, formId },
					generationModel
				);
				const result = await operation.completion;
				if (result.status !== 'completed')
					throw result.error ?? new Error('Answers not sent; retry the saved submission');
			}
		);
	}

	private async sendMessageImpl(
		content: string,
		extras: DatabaseMessageExtra[] | undefined,
		formSubmission: { messageId: string; formId: string } | undefined,
		reservation: SendReservation,
		draft?: ChatComposerDraft
	): Promise<ChatSendCompletion> {
		reservation.assertCurrent();
		const activeConv = reservation.activeConversation;
		if (formSubmission && (!activeConv || config().interactiveFormsEnabled !== true))
			throw new SendRejectedError('context-changed');
		let generationModel = reservation.generationModel;
		let userAdmission: ChatSendAdmission | undefined;
		const admit = (message: DatabaseMessage) => {
			reservation.admit(message);
			userAdmission = {
				status: 'accepted',
				operationId: reservation.operationId,
				conversationId: message.convId,
				userMessageId: message.id,
				parentId: message.parent
			};
		};

		this.cancelPreEncode();
		const isNewConversation = !activeConv;
		if (isNewConversation) {
			// Transfer the draft before navigation can mount the new composer, even
			// if navigation itself fails. No other selection may activate this send.
			const creationRevision = reservation.selectionRevision + 1;
			await conversationsStore.createConversation(undefined, {
				isCurrent: () =>
					!reservation.controller.signal.aborted &&
					ChatService.isProviderRequestContextCurrent(generationModel.providerRequestContext) &&
					conversationsStore.selectionRevision === creationRevision &&
					!conversationsStore.activeConversation,
				onActivated: (conversationId) => {
					reservation.selectionRevision = creationRevision;
					reservation.conversationId = conversationId;
					reservation.parentId = null;
					reservation.branchSelection = conversationsStore.captureBranchSelection(conversationId);
					this.abortControllers.set(conversationId, reservation.controller);
					this.conversationOperationLocks.add(conversationId);
					if (draft) this.moveComposerDraft(draft);
				}
			});
		}
		reservation.assertCurrent();
		const currentConv = activeConv ?? conversationsStore.activeConversation;
		if (!currentConv) throw new SendRejectedError('context-changed');
		const branchSelection = reservation.branchSelection!;
		// Preserve the existing manual-name/version protection before persistence.
		let firstTitleNameVersion = conversationsStore.getNameUpdateVersion(currentConv.id);
		if (!generationModel.operationModel.conversationId) {
			generationModel = Object.freeze({
				...generationModel,
				operationModel: Object.freeze({
					...generationModel.operationModel,
					conversationId: currentConv.id
				})
			});
		}
		const perChatOverrides = currentConv.mcpServerOverrides?.map((override: McpServerOverride) => ({
			...override
		}));
		this.showErrorDialog(null);
		this.setChatLoading(currentConv.id, true);
		this.clearChatStreaming(currentConv.id);
		let pendingAssistant: DatabaseMessage | undefined;
		try {
			let parentIdForUserMessage = reservation.parentId ?? undefined;
			if (isNewConversation) {
				const rootId = await DatabaseService.createRootMessage(currentConv.id);
				reservation.assertCurrent();
				if (reservation.systemPrompt) {
					const systemMessage = await DatabaseService.createSystemMessage(
						currentConv.id,
						reservation.systemPrompt,
						rootId
					);
					conversationsStore.messagePublished(currentConv.id);
					reservation.assertCurrent();
					conversationsStore.addMessageToActive(systemMessage);
					reservation.parentId = systemMessage.id;
					parentIdForUserMessage = systemMessage.id;
				} else parentIdForUserMessage = rootId;
			}
			// Once the transaction starts, a committed user always means accepted,
			// even if navigation/Stop happens while IndexedDB finishes that commit.
			reservation.assertCurrent();
			const preparedForm = formSubmission
				? await DatabaseService.prepareInteractiveFormSubmission(
						currentConv.id,
						formSubmission.messageId,
						formSubmission.formId,
						branchSelection
					)
				: undefined;
			if (preparedForm) {
				admit(preparedForm.user);
				content = preparedForm.user.content;
				if (conversationsStore.activeConversation?.id === currentConv.id) {
					const index = conversationsStore.findMessageIndex(preparedForm.owner.id);
					if (index !== -1)
						conversationsStore.updateMessageAtIndex(index, {
							interactiveForm: preparedForm.owner.interactiveForm
						});
				}
				if (preparedForm.branch) this.publishOperationBranch(preparedForm.branch, branchSelection);
			}
			const userMessage =
				preparedForm?.user ??
				(await this.addMessage(
					MessageRole.USER,
					content,
					MessageType.TEXT,
					parentIdForUserMessage ?? '-1',
					extras,
					currentConv.id,
					admit,
					reservation.assertCurrent,
					branchSelection
				));
			admit(userMessage);
			const assistantMessage = (pendingAssistant = await this.createAssistantMessage(
				currentConv.id,
				userMessage.id,
				branchSelection,
				reservation.controller,
				reservation.operationId
			));
			if (draft && this.abortControllers.get(currentConv.id) === reservation.controller)
				this.linkComposerDraft(draft, currentConv.id, assistantMessage.id);
			if (
				isNewConversation &&
				content &&
				conversationsStore.getNameUpdateVersion(currentConv.id) === firstTitleNameVersion
			) {
				firstTitleNameVersion += 1;
				await conversationsStore
					.updateConversationName(
						currentConv.id,
						generateConversationTitle(content, Boolean(config().titleGenerationUseFirstLine))
					)
					.catch((error) => console.warn('Failed to name new conversation:', error));
			}
			const history = await conversationsStore.getConversationMessages(currentConv.id);
			let generationCompleted = false;
			let generationError: Error | undefined;
			await this.streamChatCompletion(
				filterByLeafNodeId(history, userMessage.id, false) as DatabaseMessage[],
				assistantMessage,
				async () => {
					if (formSubmission) {
						const saved = await DatabaseService.completeInteractiveFormSubmission(
							currentConv.id,
							formSubmission.messageId,
							formSubmission.formId,
							userMessage.id
						);
						if (conversationsStore.activeConversation?.id === currentConv.id) {
							const index = conversationsStore.findMessageIndex(saved.id);
							if (index !== -1)
								conversationsStore.updateMessageAtIndex(index, {
									interactiveForm: saved.interactiveForm
								});
						}
					}
					generationCompleted = true;
				},
				(error) => {
					generationError = error;
				},
				generationModel,
				config().titleGenerationUseLLM && isNewConversation
					? { userContent: content, nameVersion: firstTitleNameVersion }
					: undefined,
				perChatOverrides,
				reservation.controller,
				draft
			);
			if (formSubmission) {
				const owner = (await conversationsStore.getConversationMessages(currentConv.id)).find(
					(m) => m.id === formSubmission.messageId
				);
				if (owner?.interactiveForm?.status !== 'submitted')
					throw new Error('Answers not sent; retry the saved submission');
			}
			return {
				status: reservation.controller.signal.aborted
					? 'stopped'
					: generationError || !generationCompleted
						? 'failed'
						: 'completed',
				admission: userAdmission!,
				error: generationError
			};
		} catch (error) {
			const ownsRequest = this.abortControllers.get(currentConv.id) === reservation.controller;
			if (pendingAssistant && ownsRequest)
				await this.cancelPendingAssistant(pendingAssistant, reservation.controller);
			this.clearAssistantOperation(currentConv.id, reservation.controller, reservation.operationId);
			if (!userAdmission) throw error;
			if (reservation.controller.signal.aborted || isAbortError(error))
				return { status: 'stopped', admission: userAdmission };
			console.error('Failed to send message:', error);
			if (this.abortControllers.get(currentConv.id) === reservation.controller)
				this.setChatLoading(currentConv.id, false);
			const contextInfo = (
				error as Error & { contextInfo?: { n_prompt_tokens: number; n_ctx: number } }
			).contextInfo;
			if (ownsRequest)
				this.showErrorDialog({
					type:
						error instanceof Error && error.name === 'TimeoutError'
							? ErrorDialogType.TIMEOUT
							: ErrorDialogType.SERVER,
					message: this.getErrorMessage(error),
					contextInfo
				});
			return {
				status: 'failed',
				admission: userAdmission,
				error: error instanceof Error ? error : new Error(this.getErrorMessage(error))
			};
		}
	}

	private async cancelPendingAssistant(
		assistant: DatabaseMessage,
		controller: AbortController
	): Promise<void> {
		const convId = assistant.convId;
		try {
			const removed = assistant.parent
				? await DatabaseService.deleteEmptyAssistantMessage(convId, assistant.id, assistant.parent)
				: null;
			if (!removed) return;
			conversationsStore.removeCommittedEmptyAssistant(assistant, removed);
		} catch (error) {
			console.error('Failed to remove cancelled pending assistant:', error);
		} finally {
			this.clearGenerationState(convId, controller);
		}
	}

	private clearGenerationState(
		convId: string,
		controller: AbortController,
		releaseController = true
	): void {
		if (this.abortControllers.get(convId) !== controller) return;
		if (releaseController) {
			this.abortControllers.delete(convId);
			const operation = this.assistantOperations.get(convId);
			if (operation?.controller === controller) this.assistantOperations.delete(convId);
		}
		this.setChatLoading(convId, false);
		this.clearChatStreaming(convId);
		this.setChatReasoning(convId, false);
		this.setProcessingState(convId, null);
		if (conversationsStore.activeConversation?.id === convId) this.setStreamingActive(false);
	}

	private captureGenerationModel(
		modelOverride?: string | null,
		messages = conversationsStore.activeMessages
	): GenerationModel {
		const providerRequestContext = ChatService.createProviderRequestContext();
		return Object.freeze({
			providerRequestContext,
			apiOptions: Object.freeze(this.getApiOptions()),
			operationModel: ChatService.captureOperationModel(
				providerRequestContext,
				modelOverride,
				this.getConversationModel(messages),
				{
					conversationId: conversationsStore.activeConversation?.id ?? null
				}
			)
		});
	}

	private async streamChatCompletion(
		allMessages: DatabaseMessage[],
		assistantMessage: DatabaseMessage,
		onComplete: ((content: string) => Promise<void>) | undefined,
		onError: ((error: Error) => void) | undefined,
		generationModel: GenerationModel,
		firstTitle?: { userContent: string; nameVersion: number },
		perChatOverrides?: McpServerOverride[],
		startupController?: AbortController,
		composerDraft?: ChatComposerDraft
	): Promise<void> {
		const tracked = this.assistantOperations.get(assistantMessage.convId);
		const ownsTracked = tracked?.messageId === assistantMessage.id;
		const operationId = tracked && ownsTracked ? tracked.operationId : uuid();
		const abortController =
			startupController ?? (tracked && ownsTracked ? tracked.controller : new AbortController());
		if (!startupController && !ownsTracked) {
			if (tracked || this.abortControllers.has(assistantMessage.convId)) return;
			this.abortControllers.set(assistantMessage.convId, abortController);
			this.trackAssistantOperation(assistantMessage, operationId, abortController);
		}
		let completed = false;
		try {
			await this.streamChatCompletionImpl(
				allMessages,
				assistantMessage,
				async (content) => {
					await onComplete?.(content);
					completed = true;
				},
				onError,
				generationModel,
				firstTitle,
				perChatOverrides,
				abortController,
				composerDraft
			);
		} catch (error) {
			if (!isAbortError(error) && !abortController.signal.aborted) {
				if (this.ownsAssistantOperation(assistantMessage.convId, abortController, operationId)) {
					const failure = error instanceof Error ? error : new Error(this.getErrorMessage(error));
					this.showErrorDialog({
						type:
							failure.name === 'TimeoutError' ? ErrorDialogType.TIMEOUT : ErrorDialogType.SERVER,
						message: failure.message,
						contextInfo: (
							failure as Error & { contextInfo?: { n_prompt_tokens: number; n_ctx: number } }
						).contextInfo
					});
					await onError?.(failure);
				}
				throw error;
			}
		} finally {
			if (!completed) await this.cancelPendingAssistant(assistantMessage, abortController);
			this.clearGenerationState(assistantMessage.convId, abortController);
			this.clearAssistantOperation(assistantMessage.convId, abortController, operationId);
		}
	}

	private async streamChatCompletionImpl(
		allMessages: DatabaseMessage[],
		assistantMessage: DatabaseMessage,
		onComplete: ((content: string) => Promise<void>) | undefined,
		onError: ((error: Error) => void) | undefined,
		generationModel: GenerationModel,
		firstTitle: { userContent: string; nameVersion: number } | undefined,
		perChatOverrides: McpServerOverride[] | undefined,
		abortController: AbortController,
		composerDraft: ChatComposerDraft | undefined
	): Promise<void> {
		const tracked = this.assistantOperations.get(assistantMessage.convId);
		const requestBinding = generationModel;
		const { providerRequestContext, operationModel } = requestBinding;
		if (operationModel.conversationId && operationModel.conversationId !== assistantMessage.convId)
			throw new Error('Generation belongs to a different conversation');
		const effectiveModel = operationModel.model;
		const apiOptions = requestBinding.apiOptions;
		if (
			abortController.signal.aborted ||
			this.abortControllers.get(assistantMessage.convId) !== abortController
		) {
			return;
		}
		this.abortControllers.set(assistantMessage.convId, abortController);
		queuedGenerationReady(assistantMessage.convId);

		if (isRouterMode() && effectiveModel) {
			try {
				await withAbortSignal(operationModel.capabilities, abortController.signal);
			} catch (error) {
				if (!isAbortError(error)) throw error;
			}
		}
		// The promise belongs to this synchronous operation owner, not the later
		// selected model. Discovery failures remain handled by sendMessage's barrier.
		const verifiedModelInfo = await withAbortSignal(
			operationModel.modelInfo,
			abortController.signal
		).catch(() => null);
		if (
			abortController.signal.aborted ||
			this.abortControllers.get(assistantMessage.convId) !== abortController ||
			!ChatService.isProviderRequestContextCurrent(providerRequestContext)
		) {
			if (
				!abortController.signal.aborted &&
				this.abortControllers.get(assistantMessage.convId) === abortController
			)
				throw new Error(t('server.connectionErrorTryAgain'));
			return;
		}

		// Request identity is exact; historical display normalization stays in recordModel().
		const frozenModel = effectiveModel;
		const shouldPreEncode =
			operationModel.chatInstructions?.minimalContextMode !== true &&
			getApiProvider(providerRequestContext.providerId).capabilities.supportsPreEncode &&
			Boolean(config().preEncodeConversation);
		const excludeReasoningFromPreEncode = Boolean(config().excludeReasoningFromContext);
		const resolvedContextTotal =
			resolveHistoricalContextTotal(
				{ model: frozenModel ?? undefined, modelInfo: verifiedModelInfo ?? undefined },
				() => this.getContextTotal(frozenModel)
			) ??
			projectMessageContext(allMessages, frozenModel)?.total ??
			null;
		const withContextTotal = (
			timings: ChatMessageTimings | undefined
		): ChatMessageTimings | undefined => {
			if (!timings || resolvedContextTotal === null) return timings;

			return {
				...timings,
				context_total:
					resolveHistoricalContextTotal(
						{ model: frozenModel ?? undefined, timings },
						() => resolvedContextTotal
					) ?? undefined
			};
		};

		// Mutable state for the current message being streamed
		let currentAssistantMessageId = assistantMessage.id;
		let branchTailId = assistantMessage.id;
		const operationId = tracked?.messageId === assistantMessage.id ? tracked.operationId : uuid();
		if (!tracked) this.trackAssistantOperation(assistantMessage, operationId, abortController);
		const assistants = new SvelteMap([[assistantMessage.id, assistantMessage]]);
		const persistedResultIds: string[] = [];
		let flowFinalized = false;
		let completionStarted = false;
		let completionSucceeded = false;
		const ownsOperation = () =>
			this.ownsAssistantOperation(assistantMessage.convId, abortController, operationId);
		// Source invalidation detaches transport controllers. Its own partial message
		// may still drain, but a replacement operation invalidates this persistence lease.
		const ownsPersistence = () => {
			const owner = this.assistantOperations.get(assistantMessage.convId);
			return owner?.operationId === operationId && owner.controller === abortController;
		};
		const acceptsCallbacks = () =>
			ownsOperation() &&
			!completionStarted &&
			!abortController.signal.aborted &&
			ChatService.isProviderRequestContextCurrent(providerRequestContext);
		const assertIdentity = (identity: AgenticMessageIdentity): void => {
			if (
				identity.conversationId !== assistantMessage.convId ||
				identity.operationId !== operationId ||
				!assistants.has(identity.assistantMessageId)
			) {
				throw new Error('Stale or foreign agentic callback');
			}
		};
		let streamedContent = '';
		let streamedReasoningContent = '';
		let streamedToolCalls = '';
		let lastGenerationTimings: ChatMessageTimings | undefined;
		let firstTurnTimings: ChatMessageTimings | undefined;
		let acceptedCheckpoint: { messageId: string; snapshot: ChatStreamCheckpoint } | undefined;
		const withFirstPrompt = (timings?: ChatMessageTimings) =>
			preserveInitialPromptTimings(firstTurnTimings, timings);
		let formDecisionCompleted = false;
		let formDecisionRefused = false;
		let resolvedModel: string | null = null;
		let currentModelInfo = verifiedModelInfo ?? undefined;
		let modelWrites = Promise.resolve();
		let completionWrite = Promise.resolve();
		const convId = assistantMessage.convId;
		// Selection/branch restoration replaces this array. Returning to the same
		// conversation later must not revive an abandoned form operation.
		const formMessages = conversationsStore.activeMessages;
		let formNode = conversationsStore.activeConversation?.currNode;
		const isFormPreparationCurrent = () =>
			operationModel.chatInstructions?.minimalContextMode !== true &&
			config().minimalContextMode !== true &&
			!abortController.signal.aborted &&
			this.abortControllers.get(convId) === abortController &&
			ChatService.isProviderRequestContextCurrent(providerRequestContext) &&
			operationModel.chatInstructions?.interactiveFormsEnabled === true &&
			config().interactiveFormsEnabled === true &&
			operationModel.interactiveFormsEpoch === settingsStore.interactiveFormsEpoch &&
			conversationsStore.activeConversation?.id === convId &&
			conversationsStore.activeConversation.currNode === formNode &&
			conversationsStore.activeMessages === formMessages;
		const clearFormPreparation = () => {
			if (this.formPreparations.get(convId)?.operationId === operationId) {
				this.formPreparations.delete(convId);
			}
		};
		abortController.signal.addEventListener('abort', clearFormPreparation, { once: true });
		const recognizeForm = () => {
			if (
				hasFormProposal(streamedContent) &&
				!this.formPreparations.has(convId) &&
				isFormPreparationCurrent()
			) {
				this.formPreparations.set(convId, {
					operationId,
					messageId: currentAssistantMessageId,
					isCurrent: isFormPreparationCurrent
				});
			}
		};
		const completeForm = async (
			raw: string,
			messageId: string
		): Promise<
			| {
					update: { content: string; interactiveForm?: InteractiveForm };
					isCurrent: () => boolean;
			  }
			| undefined
		> => {
			const text = () =>
				formVisibleText(raw, true) || (raw ? t('interactiveForms.proposalFailed') : '');
			if (operationModel.chatInstructions?.minimalContextMode === true)
				return { update: { content: text() }, isCurrent: ownsOperation };
			if (!hasFormProposal(raw)) return { update: { content: text() }, isCurrent: ownsOperation };
			const isCurrent = () =>
				ownsOperation() &&
				isFormPreparationCurrent() &&
				formMessages.some((m) => m.id === messageId && m.convId === convId && m.content === raw);
			if (!isCurrent()) return;
			if (!formDecisionCompleted) return { update: { content: text() }, isCurrent };
			return { isCurrent, update: this.completedFormUpdate(raw, messageId, convId) };
		};
		let titleAttempted = false;
		const generateFirstTitle = async (content: string): Promise<void> => {
			if (
				titleAttempted ||
				operationModel.chatInstructions?.minimalContextMode === true ||
				!ownsOperation() ||
				!firstTitle?.userContent ||
				!content.trim() ||
				abortController.signal.aborted ||
				conversationsStore.getNameUpdateVersion(convId) !== firstTitle.nameVersion
			)
				return;
			titleAttempted = true;
			await this.generateTitleWithLLM(
				firstTitle.userContent,
				content,
				convId,
				requestBinding,
				firstTitle.nameVersion,
				abortController.signal
			);
		};
		const updateActiveMessage = (messageId: string, update: Partial<DatabaseMessage>): void => {
			if (!ownsOperation() || !assistants.has(messageId)) return;
			conversationsStore.messagePublished(convId, messageId);
			if (conversationsStore.activeConversation?.id !== convId) return;
			const index = conversationsStore.findMessageIndex(messageId);
			if (index !== -1) conversationsStore.updateMessageAtIndex(index, update);
		};
		const publishBranch = (
			branch: CommittedMessageBranch,
			selection: ConversationBranchSelection
		): void => {
			if (!ownsOperation()) return;
			const advancesFormBranch = isFormPreparationCurrent();
			this.publishOperationBranch(branch, selection);
			if (
				advancesFormBranch &&
				conversationsStore.activeConversation?.currNode === branch.message.id
			)
				formNode = branch.message.id;
		};

		const recordCompletionId = (() => {
			let completionIdRecorded = false;

			return (id: string): void => {
				if (!acceptsCallbacks() || !id || completionIdRecorded) return;
				completionIdRecorded = true;
				const messageId = currentAssistantMessageId;
				updateActiveMessage(messageId, { completionId: id });
				completionWrite = DatabaseService.updateMessage(
					messageId,
					{
						completionId: id
					},
					ownsOperation
				).catch(() => {
					completionIdRecorded = false;
				});
			};
		})();

		const recordModel = (modelName: string | null | undefined): void => {
			if (!acceptsCallbacks() || !modelName) return;
			const n =
				providerRequestContext.providerId === 'llama-server'
					? normalizeModelName(modelName)
					: modelName;
			const info = verifiedModelInfo
				? modelInfoForResponse(verifiedModelInfo, modelName)
				: undefined;
			if (!n || (n === resolvedModel && JSON.stringify(info) === JSON.stringify(currentModelInfo)))
				return;
			resolvedModel = n;
			currentModelInfo = info;
			const messageId = currentAssistantMessageId;
			const update = { model: n, ...(info ? { modelInfo: info } : {}) };
			updateActiveMessage(messageId, update);
			// Capture the exact ID and value before scheduling, including agentic turns.
			// Recover only the previous (already logged) failure so this write can run.
			// The latest promise stays rejected on failure for the existing await barriers.
			modelWrites = modelWrites
				.catch(() => undefined)
				.then(() => DatabaseService.updateMessage(messageId, update, ownsOperation));
			void modelWrites.catch((error) => {
				console.error('Failed to persist message model:', messageId, error);
			});
		};

		const liveRequest = liveInferenceStore.beginRequest(
			convId,
			abortController.signal,
			acceptsCallbacks,
			() => currentAssistantMessageId
		);
		try {
			if (verifiedModelInfo) {
				await DatabaseService.updateMessage(
					assistantMessage.id,
					{
						modelInfo: verifiedModelInfo,
						...(verifiedModelInfo.displayName ? { model: verifiedModelInfo.displayName } : {})
					},
					ownsOperation
				);
				updateActiveMessage(assistantMessage.id, {
					modelInfo: verifiedModelInfo,
					...(verifiedModelInfo.displayName ? { model: verifiedModelInfo.displayName } : {})
				});
				resolvedModel = verifiedModelInfo.displayName;
			} else if (frozenModel) recordModel(frozenModel);
			if (!acceptsCallbacks()) return;

			const updateStreamingUI = () => {
				this.setChatStreaming(convId, streamedContent, currentAssistantMessageId);
				updateActiveMessage(currentAssistantMessageId, { content: streamedContent });
			};

			const cleanupStreamingState = () => {
				clearFormPreparation();
				if (!ownsOperation()) return;
				if (conversationsStore.activeConversation?.id === convId) this.setStreamingActive(false);
				this.setChatReasoning(convId, false);
				this.setChatLoading(convId, false);
				this.clearChatStreaming(convId);
				this.setProcessingState(convId, null);
			};

			if (conversationsStore.activeConversation?.id === convId) {
				this.setStreamingActive(true);
				this.setActiveProcessingConversation(convId);
			}

			const streamCallbacks: ChatStreamCallbacks = {
				onFlowStart: async (identity) => {
					assertIdentity(identity);
					if (!acceptsCallbacks()) throw new DOMException('Generation cancelled', 'AbortError');
					const saved = await DatabaseService.completeAgenticAssistant(identity, {
						content: '',
						toolCalls: ''
					});
					if (!acceptsCallbacks()) return;
					updateActiveMessage(saved.id, { agentic: saved.agentic });
				},
				onChunk: (chunk: string) => {
					if (!acceptsCallbacks()) return;
					streamedContent += chunk;
					recognizeForm();
					updateStreamingUI();
					this.setChatReasoning(convId, false);
				},
				onReasoningChunk: (chunk: string) => {
					if (!acceptsCallbacks()) return;
					streamedReasoningContent += chunk;
					this.setChatStreaming(convId, streamedContent, currentAssistantMessageId);
					updateActiveMessage(currentAssistantMessageId, {
						reasoningContent: streamedReasoningContent
					});
					this.setChatReasoning(convId, true);
				},
				onToolCallsStreaming: (toolCalls) => {
					if (!acceptsCallbacks()) return;
					streamedToolCalls = JSON.stringify(toolCalls);
					updateActiveMessage(currentAssistantMessageId, { toolCalls: streamedToolCalls });
				},
				onStreamCheckpoint: async (checkpoint: ChatStreamCheckpoint) => {
					// Capture accepted transport provenance even when Stop has just
					// invalidated callbacks. The operation's awaited partial drain may
					// still commit this exact prefix+cursor, never a later owner.
					acceptedCheckpoint = { messageId: currentAssistantMessageId, snapshot: checkpoint };
					if (!acceptsCallbacks()) throw new DOMException('Stale checkpoint owner', 'AbortError');
					const messageId = currentAssistantMessageId;
					await modelWrites;
					if (!acceptsCallbacks() || messageId !== currentAssistantMessageId)
						throw new DOMException('Stale checkpoint owner', 'AbortError');
					streamedContent = checkpoint.content;
					recognizeForm();
					streamedReasoningContent = checkpoint.reasoningContent;
					const persistedTimings = withContextTotal(checkpoint.timings);
					const toolCalls =
						checkpoint.toolCalls.length > 0 ? JSON.stringify(checkpoint.toolCalls) : '';
					streamedToolCalls = toolCalls;
					const update: Partial<DatabaseMessage> = {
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
						toolCalls
					};
					if (persistedTimings) update.timings = persistedTimings;
					if (resolvedModel) update.model = resolvedModel;
					if (currentModelInfo) update.modelInfo = currentModelInfo;

					const isCurrent = () => acceptsCallbacks() && messageId === currentAssistantMessageId;
					await DatabaseService.updateMessage(messageId, update, isCurrent);
					if (!isCurrent()) throw new DOMException('Stale checkpoint owner', 'AbortError');
					updateActiveMessage(messageId, update);
					this.setChatStreaming(convId, checkpoint.content, messageId);
				},
				onModel: (modelName: string) => recordModel(modelName),
				onCompletionId: (id: string) => recordCompletionId(id),
				onTurnComplete: (intermediateTimings: ChatMessageTimings) => {
					if (!acceptsCallbacks()) return;
					const persistedTimings = withContextTotal(withFirstPrompt(intermediateTimings));
					// Update the first assistant message with cumulative agentic timings
					updateActiveMessage(assistantMessage.id, { timings: persistedTimings });
				},
				onTimings: (timings?: ChatMessageTimings, promptProgress?: ChatMessagePromptProgress) => {
					if (!acceptsCallbacks()) return;
					lastGenerationTimings = mergeGenerationTimings(lastGenerationTimings, timings);
					if (currentAssistantMessageId === assistantMessage.id)
						firstTurnTimings = lastGenerationTimings;
					liveRequest.onTimings(timings);
					if (lastGenerationTimings)
						updateActiveMessage(currentAssistantMessageId, {
							timings: withContextTotal(lastGenerationTimings)
						});
					const tokensPerSecond = backendGenerationRate(timings);
					this.updateProcessingStateFromTimings(
						{
							prompt_n: timings?.prompt_n,
							prompt_ms: timings?.prompt_ms,
							predicted_n: timings?.predicted_n,
							predicted_per_second: tokensPerSecond,
							cache_n: timings?.cache_n,
							prompt_progress: promptProgress
						},
						convId,
						resolvedContextTotal
					);
				},
				onAssistantTurnComplete: async (
					identity: AgenticMessageIdentity,
					content: string,
					reasoningContent: string | undefined,
					timings: ChatMessageTimings | undefined,
					toolCalls: import('$lib/types/api').ApiChatCompletionToolCall[] | undefined,
					providerContinuation?: import('$lib/types/provider').ProviderContinuation
				) => {
					assertIdentity(identity);
					if (
						!ownsPersistence() ||
						flowFinalized ||
						identity.assistantMessageId !== currentAssistantMessageId
					)
						return;
					const completedTimings = mergeGenerationTimings(lastGenerationTimings, timings);
					if (identity.assistantMessageId === assistantMessage.id)
						firstTurnTimings = mergeGenerationTimings(firstTurnTimings, completedTimings);
					const persistedTimings = withContextTotal(completedTimings);
					const updateData: Partial<DatabaseMessage> & Pick<DatabaseMessage, 'content'> = {
						providerContinuation,
						content,
						reasoningContent: reasoningContent || undefined,
						toolCalls: toolCalls ? JSON.stringify(toolCalls) : '',
						timings: persistedTimings
					};
					await modelWrites;
					if (
						!ownsPersistence() ||
						flowFinalized ||
						identity.assistantMessageId !== currentAssistantMessageId
					)
						return;
					streamedContent = content;
					streamedReasoningContent = reasoningContent || '';
					streamedToolCalls = updateData.toolCalls || '';
					if (resolvedModel) updateData.model = resolvedModel;
					if (currentModelInfo) updateData.modelInfo = currentModelInfo;
					const saved = await DatabaseService.completeAgenticAssistant(identity, updateData);
					if (
						!ownsOperation() ||
						flowFinalized ||
						identity.assistantMessageId !== currentAssistantMessageId
					)
						return;
					const uiUpdate: Partial<DatabaseMessage> = {
						providerContinuation,
						content,
						reasoningContent: reasoningContent || undefined,
						toolCalls: toolCalls ? JSON.stringify(toolCalls) : ''
					};
					if (persistedTimings) uiUpdate.timings = persistedTimings;
					if (resolvedModel) uiUpdate.model = resolvedModel;
					if (currentModelInfo) uiUpdate.modelInfo = currentModelInfo;
					updateActiveMessage(identity.assistantMessageId, { ...uiUpdate, agentic: saved.agentic });
				},
				onToolCallState: async (identity, toolCallId, outcome) => {
					assertIdentity(identity);
					// Confirmed tool results may drain after Stop, but never select for a replacement flow.
					const branchSelection = conversationsStore.captureBranchSelection(convId, branchTailId);
					const selection = {
						...branchSelection,
						isCurrent: () => ownsOperation() && !flowFinalized && branchSelection.isCurrent()
					};
					const { assistant, result, branch } = await DatabaseService.transitionAgenticToolCall(
						identity,
						toolCallId,
						outcome,
						branchTailId,
						selection
					);
					if (!flowFinalized)
						updateActiveMessage(assistant.id, {
							agentic: assistant.agentic,
							children: assistant.children
						});
					if (result) {
						if (!flowFinalized && branch) publishBranch(branch, selection);
						if (
							!flowFinalized &&
							!persistedResultIds.includes(result.id) &&
							this.abortControllers.get(convId) === abortController
						) {
							persistedResultIds.push(result.id);
							branchTailId = result.id;
							const activeOperation = this.assistantOperations.get(convId);
							if (activeOperation?.operationId === operationId)
								this.assistantOperations.set(convId, { ...activeOperation, branchTailId });
							if (composerDraft) this.linkComposerDraft(composerDraft, convId, result.id);
						}
					}
					return result;
				},
				createAssistantMessage: async () => {
					if (!acceptsCallbacks()) throw new DOMException('Generation cancelled', 'AbortError');
					formDecisionCompleted = false;
					formDecisionRefused = false;
					await modelWrites;
					if (!acceptsCallbacks()) throw new DOMException('Generation cancelled', 'AbortError');
					// Reset streaming state for new message
					streamedContent = '';
					streamedReasoningContent = '';
					streamedToolCalls = '';
					lastGenerationTimings = undefined;
					acceptedCheckpoint = undefined;
					const branchSelection = conversationsStore.captureBranchSelection(convId, branchTailId);
					const selection = {
						...branchSelection,
						isCurrent: () => acceptsCallbacks() && branchSelection.isCurrent()
					};

					const branch = await DatabaseService.createOperationMessageBranch(
						{
							convId,
							type: MessageType.TEXT,
							role: MessageRole.ASSISTANT,
							content: '',
							timestamp: Date.now(),
							toolCalls: '',
							children: [],
							model: resolvedModel,
							modelInfo: currentModelInfo,
							agentic: { operationId, calls: [] }
						},
						branchTailId,
						selection
					);
					const msg = branch.message;
					if (
						!abortController.signal.aborted &&
						this.abortControllers.get(convId) === abortController &&
						this.assistantOperations.get(convId)?.operationId === operationId
					)
						this.assistantOperations.set(convId, {
							operationId,
							messageId: msg.id,
							branchTailId: msg.id,
							controller: abortController
						});
					publishBranch(branch, selection);
					currentAssistantMessageId = msg.id;
					branchTailId = msg.id;
					assistants.set(msg.id, msg);
					if (composerDraft && ownsOperation())
						this.linkComposerDraft(composerDraft, convId, msg.id);
					return msg;
				},
				onFlowComplete: async ({ identity, reason, timings }) => {
					assertIdentity(identity);
					if (flowFinalized || identity.assistantMessageId !== currentAssistantMessageId) return;
					flowFinalized = true;
					completionStarted = true;
					const terminal = await DatabaseService.finishAgenticTurn(identity, reason);
					if (!ownsOperation()) return;
					if (reason === 'completed' && !terminal.toolCalls) {
						const completedForm = await completeForm(terminal.content, terminal.id);
						if (!completedForm?.isCurrent()) {
							cleanupStreamingState();
							if (ownsOperation() && !abortController.signal.aborted)
								await onComplete?.(terminal.content);
							completionSucceeded = true;
							return;
						}
						const formUpdate = completedForm.update;
						if (formUpdate.content !== terminal.content || formUpdate.interactiveForm) {
							await DatabaseService.updateMessage(terminal.id, formUpdate, completedForm.isCurrent);
							// A Stop after commit must not restore the raw proposal over a saved form owner.
							if (formUpdate.interactiveForm) streamedContent = formUpdate.content;
							if (!completedForm.isCurrent()) {
								cleanupStreamingState();
								return;
							}
							updateActiveMessage(terminal.id, formUpdate);
							Object.assign(terminal, formUpdate);
						}
					}
					updateActiveMessage(terminal.id, { agentic: terminal.agentic });
					const persistedTimings = withContextTotal(withFirstPrompt(timings));
					if (persistedTimings) {
						updateActiveMessage(assistantMessage.id, { timings: persistedTimings });
						await DatabaseService.updateMessage(
							assistantMessage.id,
							{ timings: persistedTimings },
							ownsOperation
						);
					}

					cleanupStreamingState();

					if (!ownsOperation()) return;
					completionSucceeded = reason === 'completed';
					if (reason === 'completed' && !abortController.signal.aborted && onComplete)
						await onComplete(streamedContent);
					if (isRouterMode()) modelsStore.fetchRouterModels().catch(console.error);
					if (reason === 'completed') await generateFirstTitle(terminal.content);
					// Pre-encode conversation in KV cache for providers that expose llama-server slots.
					if (
						shouldPreEncode &&
						reason === 'completed' &&
						ownsOperation() &&
						!abortController.signal.aborted
					) {
						const history = filterByLeafNodeId(
							await conversationsStore.getConversationMessages(convId),
							branchTailId,
							false
						) as DatabaseMessage[];
						if (!ownsOperation() || abortController.signal.aborted) return;
						this.triggerPreEncode(
							history.slice(0, -1),
							terminal,
							terminal.content,
							operationModel,
							excludeReasoningFromPreEncode,
							providerRequestContext
						);
					}
				},
				onError: async (error: Error) => {
					if (ownsOperation() && !completionSucceeded) throw error;
				}
			};

			const agenticConfig = agenticStore.getConfig(
				{
					...config(),
					minimalContextMode: operationModel.chatInstructions?.minimalContextMode === true
				},
				perChatOverrides
			);
			if (operationModel.chatInstructions?.minimalContextMode !== true && agenticConfig.enabled) {
				const agenticResult = await agenticStore.runAgenticFlow({
					conversationId: convId,
					messages: allMessages,
					options: {
						...apiOptions,
						...(frozenModel ? { model: frozenModel } : {}),
						assistantMessageId: assistantMessage.id,
						operationId,
						operationModel,
						onProviderResult: (
							event: import('$lib/types/provider').ProviderChatCompletionStreamEvent
						) => {
							if (!acceptsCallbacks()) return;
							if (event.refusal || event.toolCalls?.length) formDecisionRefused = true;
							if (event.finishReason)
								formDecisionCompleted =
									['stop', 'end_turn', 'completed'].includes(event.finishReason) &&
									!formDecisionRefused;
						},
						providerRequestContext
					},
					callbacks: streamCallbacks,
					signal: abortController.signal,
					perChatOverrides
				});
				if (agenticResult.handled) {
					if (agenticResult.error) throw agenticResult.error;
					return;
				}
			}

			// Non-agentic path: direct streaming into the single assistant message
			await ChatService.sendMessage(
				allMessages,
				{
					...apiOptions,
					...(frozenModel ? { model: frozenModel } : {}),
					assistantMessageId: assistantMessage.id,
					operationModel,
					providerRequestContext,
					stream: true,
					onOptionsOmitted: (omitted) => this.notifyMinimalOmitted(convId, omitted),
					onProviderResult: (event) => {
						if (!acceptsCallbacks()) return;
						if (event.refusal || event.toolCalls?.length) formDecisionRefused = true;
						if (event.finishReason)
							formDecisionCompleted =
								['stop', 'end_turn', 'completed'].includes(event.finishReason) &&
								!formDecisionRefused;
					},
					onChunk: streamCallbacks.onChunk,
					onReasoningChunk: streamCallbacks.onReasoningChunk,
					onModel: streamCallbacks.onModel,
					onCompletionId: streamCallbacks.onCompletionId,
					onTimings: streamCallbacks.onTimings,
					onToolCallChunk: (serialized) => {
						if (!acceptsCallbacks()) return;
						streamedToolCalls = serialized;
						updateActiveMessage(currentAssistantMessageId, { toolCalls: serialized });
					},
					onStreamCheckpoint: streamCallbacks.onStreamCheckpoint,
					onComplete: async (
						finalContent?: string,
						reasoningContent?: string,
						timings?: ChatMessageTimings,
						toolCalls?: string
					) => {
						if (!acceptsCallbacks()) return;
						completionStarted = true;
						streamedContent ||= finalContent || '';
						streamedReasoningContent ||= reasoningContent || '';
						streamedToolCalls ||= toolCalls || '';
						const persistedTimings = withContextTotal(
							mergeGenerationTimings(lastGenerationTimings, timings)
						);
						const raw = streamedContent || finalContent || '';
						// Form compilation may be abandoned on navigation.
						// Its view lease must never prevent saving the primary response.
						if (hasFormProposal(raw)) {
							const primary = {
								content: raw,
								reasoningContent: streamedReasoningContent || reasoningContent,
								toolCalls: toolCalls || '',
								timings: persistedTimings,
								// A completed response has nothing to resume; Dexie deletes undefined fields.
								streamCheckpoint: undefined
							};
							await DatabaseService.updateMessage(
								currentAssistantMessageId,
								primary,
								ownsOperation
							);
							updateActiveMessage(currentAssistantMessageId, primary);
						}
						const completedForm = await completeForm(raw, currentAssistantMessageId);
						if (!completedForm?.isCurrent()) {
							cleanupStreamingState();
							if (ownsOperation() && !abortController.signal.aborted) await onComplete?.(raw);
							completionSucceeded = true;
							return;
						}
						const formUpdate = completedForm.update;
						const content = formUpdate.content;
						const reasoning = streamedReasoningContent || reasoningContent;
						const updateData: Record<string, unknown> = {
							...(formUpdate.interactiveForm
								? { interactiveForm: formUpdate.interactiveForm }
								: {}),
							content,
							reasoningContent: reasoning || undefined,
							toolCalls: toolCalls || '',
							timings: persistedTimings,
							// A completed response has nothing to resume; Dexie deletes undefined fields.
							streamCheckpoint: undefined
						};
						await modelWrites;
						if (!completedForm.isCurrent()) {
							cleanupStreamingState();
							return;
						}
						if (resolvedModel) updateData.model = resolvedModel;
						if (currentModelInfo) updateData.modelInfo = currentModelInfo;
						await DatabaseService.updateMessage(
							currentAssistantMessageId,
							updateData,
							completedForm.isCurrent
						);
						if (formUpdate.interactiveForm) streamedContent = content;
						if (!completedForm.isCurrent()) {
							cleanupStreamingState();
							return;
						}
						const uiUpdate: Partial<DatabaseMessage> = {
							...(formUpdate.interactiveForm
								? { interactiveForm: formUpdate.interactiveForm }
								: {}),
							content,
							reasoningContent: reasoning || undefined,
							toolCalls: toolCalls || '',
							streamCheckpoint: undefined
						};
						if (persistedTimings) uiUpdate.timings = persistedTimings;
						if (resolvedModel) uiUpdate.model = resolvedModel;
						if (currentModelInfo) uiUpdate.modelInfo = currentModelInfo;
						updateActiveMessage(currentAssistantMessageId, uiUpdate);
						cleanupStreamingState();
						completionSucceeded = true;
						if (!abortController.signal.aborted && onComplete) await onComplete(content);
						if (isRouterMode()) modelsStore.fetchRouterModels().catch(console.error);
						await generateFirstTitle(content);
						if (shouldPreEncode && ownsOperation() && !abortController.signal.aborted) {
							void this.triggerPreEncode(
								allMessages,
								assistantMessage,
								content,
								operationModel,
								excludeReasoningFromPreEncode,
								providerRequestContext
							);
						}
					},
					onError: streamCallbacks.onError
				},
				convId,
				abortController.signal
			);
			if (!completionSucceeded && ownsOperation() && !abortController.signal.aborted)
				throw new Error(t('server.connectionErrorTryAgain'));
		} finally {
			liveRequest.dispose();
			completionStarted = true;
			clearFormPreparation();
			abortController.signal.removeEventListener('abort', clearFormPreparation);
			// Abort/Stop can clear loading before queued metadata writes settle.
			await Promise.all([modelWrites.catch(() => undefined), completionWrite]);
			if (!completionSucceeded && ownsPersistence()) {
				const checkpoint =
					acceptedCheckpoint?.messageId === currentAssistantMessageId
						? acceptedCheckpoint.snapshot
						: undefined;
				const partial: Partial<DatabaseMessage> = {
					...(lastGenerationTimings ? { timings: withContextTotal(lastGenerationTimings) } : {}),
					...(streamedContent ? { content: streamedContent } : {}),
					...(streamedReasoningContent ? { reasoningContent: streamedReasoningContent } : {}),
					...(streamedToolCalls ? { toolCalls: streamedToolCalls } : {})
				};
				if (checkpoint)
					Object.assign(partial, {
						providerContinuation: checkpoint.providerContinuation,
						timings: withContextTotal(
							mergeGenerationTimings(lastGenerationTimings, checkpoint.timings)
						),
						content: checkpoint.content,
						reasoningContent: checkpoint.reasoningContent || undefined,
						toolCalls: checkpoint.toolCalls.length ? JSON.stringify(checkpoint.toolCalls) : '',
						...(checkpoint.streamIdentity
							? {
									streamCheckpoint: {
										streamIdentity: checkpoint.streamIdentity,
										bytesReceived: checkpoint.bytesReceived
									}
								}
							: {})
					});
				if (Object.keys(partial).length) {
					try {
						await DatabaseService.updateMessage(
							currentAssistantMessageId,
							partial,
							ownsPersistence,
							{ preserveInteractiveForm: true }
						);
						if (ownsOperation() && conversationsStore.activeConversation?.id === convId) {
							const index = conversationsStore.findMessageIndex(currentAssistantMessageId);
							if (index !== -1 && !conversationsStore.activeMessages[index].interactiveForm)
								conversationsStore.updateMessageAtIndex(index, partial);
						}
					} catch (error) {
						console.error('Failed to preserve partial response:', error);
						if (ownsOperation())
							this.showErrorDialog({
								type: ErrorDialogType.SERVER,
								message: this.getErrorMessage(error)
							});
					}
				}
			}
		}
	}

	private async generateTitleWithLLM(
		userContent: string,
		assistantContent: string,
		convId: string,
		requestBinding: GenerationModel,
		titleNameVersion: number,
		signal: AbortSignal
	): Promise<void> {
		try {
			const currentConfig = config();
			const titlePromptTemplate = getLocalizedTitleGenerationPrompt(
				String(currentConfig.interfaceLanguage || 'en')
			);

			const titlePrompt = titlePromptTemplate
				.split('{{USER}}')
				.join(String(userContent || ''))
				.split('{{ASSISTANT}}')
				.join(String(assistantContent || ''));

			const titleMessage: ApiChatMessageData = {
				role: MessageRole.USER,
				content: titlePrompt
			};

			const titleResponse = await ChatService.generateTitle(
				titleMessage,
				requestBinding.operationModel.model,
				signal,
				requestBinding
			);

			if (!titleResponse) return;

			let cleanTitle = titleResponse.trim();
			cleanTitle = cleanTitle
				.replace(TITLE_GENERATION.PREFIX_PATTERN, '')
				.replace(TITLE_GENERATION.QUOTE_PATTERN, '')
				.trim();

			if (!cleanTitle || cleanTitle.length < TITLE_GENERATION.MIN_LENGTH) {
				const firstLine = userContent.split('\n').find((line) => line.trim().length > 0);
				cleanTitle = firstLine
					? generateConversationTitle(
							firstLine.trim(),
							Boolean(currentConfig.titleGenerationUseFirstLine)
						)
					: TITLE_GENERATION.FALLBACK;
			}

			if (
				cleanTitle &&
				cleanTitle.length >= TITLE_GENERATION.MIN_LENGTH &&
				!signal.aborted &&
				ChatService.isProviderRequestContextCurrent(requestBinding.providerRequestContext)
			) {
				await conversationsStore.updateConversationName(convId, cleanTitle, titleNameVersion);
			}
		} catch (error) {
			console.warn('[ChatStore] Failed to generate LLM conversation title:', error);
		}
	}

	/** Local construction only; callers own terminal evidence, activation and write leases. */
	private completedFormUpdate(
		raw: string,
		messageId: string,
		convId: string
	): {
		content: string;
		interactiveForm?: InteractiveForm;
	} {
		const declaration = readFormDeclaration(raw);
		if (declaration) {
			try {
				const spec = compileFormDeclaration(declaration);
				const interactiveForm = validateInteractiveForm(
					{
						id: uuid(),
						messageId,
						conversationId: convId,
						sourceContent: declaration.intro,
						spec,
						values: formDefaults(spec),
						revision: 0,
						status: 'draft'
					},
					{ id: messageId, convId, role: 'assistant' }
				);
				return { content: declaration.intro, interactiveForm };
			} catch {
				// Strict output/record validation failed: retain questions, never retry generation.
			}
		}
		return { content: formVisibleText(raw, true) || t('interactiveForms.proposalFailed') };
	}

	async stopGeneration(): Promise<void> {
		for (const reservation of this.sendReservations.values()) {
			if (reservation.conversationId === (conversationsStore.activeConversation?.id ?? null))
				reservation.controller.abort();
		}
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv) return;
		await this.stopGenerationForChat(activeConv.id);
	}
	async stopGenerationForChat(convId: string): Promise<void> {
		// Also covers preparation before the writer queue installs the stream controller.
		for (const reservation of this.sendReservations.values()) {
			if (reservation.conversationId === convId) reservation.controller.abort();
		}
		await withConversationWriter(convId, () => this.stopGenerationForChatImpl(convId), 'stop');
	}

	private async stopGenerationForChatImpl(convId: string): Promise<void> {
		const agenticRunning = agenticStore.isRunning(convId);
		const controller = this.abortControllers.get(convId);
		// Cancel synchronously, before persistence/transport awaits can admit another tool.
		controller?.abort();
		// Capture the resumable transport before partial persistence yields to a replacement.
		const stopped = ChatService.stopResumableStream(convId);
		try {
			await Promise.all([this.savePartialResponseIfNeeded(convId, controller), stopped]);
		} finally {
			if (controller && !agenticRunning) this.clearGenerationState(convId, controller, false);
		}
	}

	async resumeStreamForChat(convId: string): Promise<void> {
		try {
			await withConversationWriter(
				convId,
				() => this.resumeStreamForChatImpl(convId),
				'generation'
			);
		} catch (error) {
			if (!isAbortError(error))
				this.showErrorDialog({
					type: ErrorDialogType.SERVER,
					message: this.getErrorMessage(error)
				});
		}
	}

	private async resumeStreamForChatImpl(convId: string): Promise<void> {
		if (this.resumingStreams.has(convId) || this.isChatLoadingInternal(convId)) return;
		const savedState = ChatService.getResumableState(convId);
		if (!savedState) return;
		let state = savedState;
		const formMessages = conversationsStore.activeMessages;
		const formSelection = conversationsStore.selectionRevision;
		const formNode = conversationsStore.activeConversation?.currNode;
		const formEpoch = settingsStore.interactiveFormsEpoch;
		const formsEnabled =
			config().minimalContextMode !== true && config().interactiveFormsEnabled === true;
		const operationId = uuid();
		const abortController = new AbortController();
		this.resumingStreams.set(convId, operationId);
		this.abortControllers.set(convId, abortController);
		this.setChatLoading(convId, true);
		queuedGenerationReady(convId);
		try {
			if (!(await withAbortSignal(ChatService.canResumeStream(state), abortController.signal)))
				return;

			const messages = await withAbortSignal(
				conversationsStore.getConversationMessages(convId),
				abortController.signal
			);
			if (!(await withAbortSignal(ChatService.canResumeStream(state), abortController.signal)))
				return;
			if (this.abortControllers.get(convId) !== abortController) return;
			const assistantMessage = messages.find(
				(message) =>
					message.id === state.assistantMessageId &&
					message.convId === convId &&
					message.role === MessageRole.ASSISTANT
			);
			if (!assistantMessage || assistantMessage.interactiveForm) {
				ChatService.discardResumableStream(convId);
				return;
			}
			const durable = assistantMessage.streamCheckpoint;
			if (
				durable?.streamIdentity === state.streamIdentity &&
				Number.isSafeInteger(durable.bytesReceived) &&
				durable.bytesReceived >= 0
			)
				state = { ...state, bytesReceived: durable.bytesReceived };

			let toolCalls: import('$lib/types/api').ApiChatCompletionToolCall[];
			try {
				toolCalls = assistantMessage.toolCalls ? JSON.parse(assistantMessage.toolCalls) : [];
			} catch {
				toolCalls = [];
			}

			this.setChatStreaming(convId, assistantMessage.content, assistantMessage.id);
			if (conversationsStore.activeConversation?.id === convId) {
				this.setStreamingActive(true);
				this.setActiveProcessingConversation(convId);
			}
			this.trackAssistantOperation(assistantMessage, operationId, abortController);
			const requestContext = ChatService.createProviderRequestContext();
			let finished = false;
			let completionStarted = false;
			const ownsOperation = () => this.ownsAssistantOperation(convId, abortController, operationId);
			const ownsPersistence = () => {
				const owner = this.assistantOperations.get(convId);
				return owner?.operationId === operationId && owner.controller === abortController;
			};
			const acceptsCallbacks = () =>
				ownsOperation() &&
				!finished &&
				!completionStarted &&
				!abortController.signal.aborted &&
				ChatService.isProviderRequestContextCurrent(requestContext);
			const formIsCurrent = () =>
				ownsOperation() &&
				!abortController.signal.aborted &&
				ChatService.isProviderRequestContextCurrent(requestContext) &&
				formsEnabled &&
				config().minimalContextMode !== true &&
				config().interactiveFormsEnabled === true &&
				settingsStore.interactiveFormsEpoch === formEpoch &&
				conversationsStore.activeConversation?.id === convId &&
				conversationsStore.selectionRevision === formSelection &&
				conversationsStore.activeConversation.currNode === formNode &&
				conversationsStore.activeMessages === formMessages;
			let formCompleted = false;
			let formRefused = toolCalls.length > 0;
			let resumeTimings = assistantMessage.timings;
			let acceptedCheckpoint: ChatStreamCheckpoint | undefined;
			queuedGenerationReady(convId);
			const resumeModel = state.model;
			const resolvedContextTotal = resolveHistoricalContextTotal(assistantMessage, () =>
				this.getContextTotal(resumeModel)
			);
			const withContextTotal = (timings?: ChatMessageTimings): ChatMessageTimings | undefined =>
				timings && resolvedContextTotal !== null
					? {
							...timings,
							context_total:
								resolveHistoricalContextTotal(
									{ ...assistantMessage, timings },
									() => resolvedContextTotal
								) ?? undefined
						}
					: timings;
			const cleanup = () => {
				if (finished) return;
				finished = true;
				if (this.resumingStreams.get(convId) === operationId) this.resumingStreams.delete(convId);
				if (!ownsOperation()) return;
				this.clearAssistantOperation(convId, abortController, operationId);
				this.clearGenerationState(convId, abortController);
			};
			let resumeError: Error | undefined;
			const reportError = (error: unknown) => {
				if (
					resumeError ||
					!ownsOperation() ||
					abortController.signal.aborted ||
					isAbortError(error)
				)
					return;
				resumeError = error instanceof Error ? error : new Error(this.getErrorMessage(error));
				this.showErrorDialog({
					type:
						resumeError.name === 'TimeoutError' ? ErrorDialogType.TIMEOUT : ErrorDialogType.SERVER,
					message: resumeError.message
				});
			};
			let resumeSeedModel = true;
			const publishUpdate = (update: Partial<DatabaseMessage>) => {
				if (!ownsOperation() || finished) return;
				conversationsStore.messagePublished(convId, assistantMessage.id);
				if (conversationsStore.activeConversation?.id !== convId) return;
				conversationsStore.updateMessageAtIndex(
					conversationsStore.findMessageIndex(assistantMessage.id),
					update
				);
			};

			const liveRequest = liveInferenceStore.beginRequest(
				convId,
				abortController.signal,
				acceptsCallbacks,
				() => assistantMessage.id
			);
			try {
				const resumed = await ChatService.resumeStream(
					state,
					{
						onProviderResult: (event) => {
							if (!acceptsCallbacks()) return;
							if (event.refusal || event.toolCalls?.length) formRefused = true;
							if (event.finishReason)
								formCompleted =
									!formRefused && ['stop', 'end_turn', 'completed'].includes(event.finishReason);
						},
						resumeSeed: {
							content: assistantMessage.content,
							reasoningContent: assistantMessage.reasoningContent ?? '',
							toolCalls,
							timings: assistantMessage.timings
						},
						onChunk: (chunk) => {
							if (!acceptsCallbacks()) return;
							assistantMessage.content += chunk;
							publishUpdate({ content: assistantMessage.content });
							this.setChatStreaming(convId, assistantMessage.content, assistantMessage.id);
							this.setChatReasoning(convId, false);
						},
						onReasoningChunk: (chunk) => {
							if (!acceptsCallbacks()) return;
							assistantMessage.reasoningContent = (assistantMessage.reasoningContent ?? '') + chunk;
							publishUpdate({ reasoningContent: assistantMessage.reasoningContent });
							this.setChatStreaming(convId, assistantMessage.content, assistantMessage.id);
							this.setChatReasoning(convId, true);
						},
						onToolCallChunk: (serialized) => {
							if (!acceptsCallbacks()) return;
							assistantMessage.toolCalls = serialized;
							publishUpdate({ toolCalls: serialized });
						},
						onModel: (model) => {
							if (!acceptsCallbacks()) return;
							// resumeStream first echoes the original request identity, not a new
							// backend identification. Keep the persisted response evidence.
							if (resumeSeedModel) {
								resumeSeedModel = false;
								if (model === state.model && assistantMessage.model) return;
							}
							assistantMessage.model = normalizeModelName(model);
							if (assistantMessage.modelInfo)
								assistantMessage.modelInfo = modelInfoForResponse(
									assistantMessage.modelInfo,
									model
								);
						},
						onTimings: (timings, promptProgress) => {
							if (!acceptsCallbacks()) return;
							resumeTimings = mergeGenerationTimings(resumeTimings, timings);
							liveRequest.onTimings(timings);
							const tokensPerSecond = backendGenerationRate(timings);
							this.updateProcessingStateFromTimings(
								{
									prompt_n: timings?.prompt_n,
									prompt_ms: timings?.prompt_ms,
									predicted_n: timings?.predicted_n,
									predicted_per_second: tokensPerSecond,
									cache_n: timings?.cache_n,
									prompt_progress: promptProgress
								},
								convId,
								resolvedContextTotal
							);
						},
						onStreamCheckpoint: async (checkpoint) => {
							acceptedCheckpoint = checkpoint;
							if (!acceptsCallbacks())
								throw new DOMException('Stale checkpoint owner', 'AbortError');
							const update: Partial<DatabaseMessage> = {
								...(checkpoint.streamIdentity
									? {
											streamCheckpoint: {
												streamIdentity: checkpoint.streamIdentity,
												bytesReceived: checkpoint.bytesReceived
											}
										}
									: {}),
								content: checkpoint.content,
								reasoningContent: checkpoint.reasoningContent || undefined,
								toolCalls:
									checkpoint.toolCalls.length > 0 ? JSON.stringify(checkpoint.toolCalls) : '',
								...(assistantMessage.model ? { model: assistantMessage.model } : {}),
								...(assistantMessage.modelInfo ? { modelInfo: assistantMessage.modelInfo } : {})
							};
							const timings = withContextTotal(checkpoint.timings);
							update.providerContinuation = checkpoint.providerContinuation;
							if (timings) update.timings = timings;
							await DatabaseService.updateMessage(assistantMessage.id, update, acceptsCallbacks);
							if (!acceptsCallbacks())
								throw new DOMException('Stale checkpoint owner', 'AbortError');
							Object.assign(assistantMessage, update);
							publishUpdate(update);
							this.setChatStreaming(convId, checkpoint.content, assistantMessage.id);
						},
						onComplete: async (content, reasoningContent, timings, serializedToolCalls) => {
							if (!acceptsCallbacks()) return;
							completionStarted = true;
							const raw = content ?? assistantMessage.content;
							const update: Partial<DatabaseMessage> = {
								content: raw,
								reasoningContent,
								toolCalls: serializedToolCalls ?? '',
								...(assistantMessage.model ? { model: assistantMessage.model } : {}),
								...(assistantMessage.modelInfo ? { modelInfo: assistantMessage.modelInfo } : {}),
								timings: withContextTotal(mergeGenerationTimings(resumeTimings, timings)),
								// A completed resume has nothing left to resume; Dexie deletes undefined fields.
								streamCheckpoint: undefined
							};
							await DatabaseService.updateMessage(assistantMessage.id, update, ownsOperation);
							if (!ownsOperation()) return;
							Object.assign(assistantMessage, update);
							publishUpdate(update);
							const formWriteIsCurrent = () =>
								formIsCurrent() &&
								formMessages.some(
									(m) => m.id === assistantMessage.id && m.convId === convId && m.content === raw
								);
							if (
								hasFormProposal(raw) &&
								formCompleted &&
								!serializedToolCalls &&
								formWriteIsCurrent()
							) {
								const formUpdate = this.completedFormUpdate(raw, assistantMessage.id, convId);
								await DatabaseService.updateMessage(
									assistantMessage.id,
									formUpdate,
									formWriteIsCurrent
								);
								if (!formWriteIsCurrent()) return;
								Object.assign(assistantMessage, formUpdate);
								publishUpdate(formUpdate);
							}
						},
						onError: (error) => {
							reportError(error);
						}
					},
					abortController.signal
				);
				if (!resumed || !completionStarted)
					reportError(new Error(t('server.connectionErrorTryAgain')));
			} catch (error) {
				reportError(error);
			} finally {
				liveRequest.dispose();
				try {
					if (ownsPersistence() && (!completionStarted || resumeError)) {
						const partial = {
							content: assistantMessage.content,
							reasoningContent: assistantMessage.reasoningContent,
							toolCalls: assistantMessage.toolCalls,
							timings: withContextTotal(resumeTimings),
							...(acceptedCheckpoint
								? {
										content: acceptedCheckpoint.content,
										reasoningContent: acceptedCheckpoint.reasoningContent || undefined,
										toolCalls: acceptedCheckpoint.toolCalls.length
											? JSON.stringify(acceptedCheckpoint.toolCalls)
											: '',
										providerContinuation: acceptedCheckpoint.providerContinuation,
										timings: withContextTotal(
											mergeGenerationTimings(resumeTimings, acceptedCheckpoint.timings)
										),
										...(acceptedCheckpoint.streamIdentity
											? {
													streamCheckpoint: {
														streamIdentity: acceptedCheckpoint.streamIdentity,
														bytesReceived: acceptedCheckpoint.bytesReceived
													}
												}
											: {})
									}
								: {})
						};
						await DatabaseService.updateMessage(assistantMessage.id, partial, ownsPersistence, {
							preserveInteractiveForm: true
						});
					}
				} catch (error) {
					reportError(error);
				} finally {
					cleanup();
				}
			}
		} finally {
			if (this.resumingStreams.get(convId) === operationId) this.resumingStreams.delete(convId);
			this.clearAssistantOperation(convId, abortController, operationId);
			this.clearGenerationState(convId, abortController);
		}
	}
	private async savePartialResponseIfNeeded(
		convId?: string,
		controller?: AbortController
	): Promise<void> {
		const conversationId = convId || conversationsStore.activeConversation?.id;
		if (!conversationId) return;
		const owner = controller ?? this.abortControllers.get(conversationId);
		const isCurrent = () => this.abortControllers.get(conversationId) === owner;
		const streamingState = this.getChatStreaming(conversationId);
		if (!streamingState) return;
		const messages =
			conversationId === conversationsStore.activeConversation?.id
				? conversationsStore.activeMessages
				: await conversationsStore.getConversationMessages(conversationId);
		const streamingMessage =
			messages.find((message) => message.id === streamingState.messageId) ??
			(await conversationsStore.getConversationMessages(conversationId)).find(
				(message) => message.id === streamingState.messageId
			);
		if (streamingMessage?.role === MessageRole.ASSISTANT && !streamingMessage.interactiveForm) {
			if (!isCurrent()) return;
			try {
				const updateData: Partial<DatabaseMessage> = {
					content: streamingState.response,
					...(streamingMessage.reasoningContent
						? { reasoningContent: streamingMessage.reasoningContent }
						: {})
				};
				if (streamingMessage.timings)
					updateData.timings = $state.snapshot(streamingMessage.timings);
				await DatabaseService.updateMessage(streamingMessage.id, updateData, isCurrent, {
					preserveInteractiveForm: true
				});
				if (!isCurrent() || streamingMessage.interactiveForm) return;
				conversationsStore.messagePublished(conversationId, streamingMessage.id);
				if (conversationsStore.activeConversation?.id === conversationId)
					conversationsStore.updateMessageAtIndex(
						conversationsStore.findMessageIndex(streamingMessage.id),
						updateData
					);
				streamingMessage.content = streamingState.response;
				if (updateData.timings) streamingMessage.timings = updateData.timings;
			} catch (error) {
				if (!isCurrent()) return;
				console.error('Failed to save partial response:', error);
				this.showErrorDialog({
					type: ErrorDialogType.SERVER,
					message: this.getErrorMessage(error)
				});
			}
		}
	}

	async updateMessage(messageId: string, newContent: string): Promise<void> {
		await this.withActiveConversationWriter(
			() => this.updateMessageImpl(messageId, newContent),
			'generation'
		);
	}

	private async updateMessageImpl(messageId: string, newContent: string): Promise<void> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv) return;
		const branchSelection = conversationsStore.captureBranchSelection(activeConv.id);
		const perChatOverrides = activeConv.mcpServerOverrides?.map((override: McpServerOverride) => ({
			...override
		}));
		const result = this.getMessageByIdWithRole(messageId, MessageRole.USER);
		if (!result) return;
		const { message: messageToUpdate, index: messageIndex } = result;
		const conversationPath = conversationsStore.activeMessages
			.slice(0, messageIndex)
			.concat({ ...messageToUpdate, content: newContent, children: [] });
		const generationModel = this.captureGenerationModel(undefined, conversationPath);
		// This writer already owns generation startup; a nested queued Stop would
		// otherwise wait for the controller this same operation has yet to create.
		const previousController = this.abortControllers.get(activeConv.id);
		if (this.isChatLoadingInternal(activeConv.id))
			await this.stopGenerationForChatImpl(activeConv.id);
		const currentController = this.abortControllers.get(activeConv.id);
		if (currentController && currentController !== previousController) return;
		const controller = new AbortController();
		this.abortControllers.set(activeConv.id, controller);
		this.setChatLoading(activeConv.id, true);
		this.clearChatStreaming(activeConv.id);
		queuedGenerationReady(activeConv.id);
		try {
			const allMessages = await conversationsStore.getConversationMessages(activeConv.id);
			const rootMessage = allMessages.find((m) => m.type === 'root' && m.parent === null);
			const isFirstUserMessage = rootMessage && messageToUpdate.parent === rootMessage.id;
			await DatabaseService.replaceUserMessageAndTruncateBranch(
				activeConv.id,
				messageId,
				newContent,
				$state.snapshot(messageToUpdate.extra),
				branchSelection
			);
			conversationsStore.messagePublished(activeConv.id);
			if (conversationsStore.activeConversation?.id === activeConv.id) {
				await conversationsStore.loadConversation(activeConv.id);
			}
			branchSelection.expectedCurrentNode = messageId;
			if (isFirstUserMessage && newContent.trim())
				await conversationsStore
					.updateConversationTitleWithConfirmation(
						activeConv.id,
						generateConversationTitle(newContent, Boolean(config().titleGenerationUseFirstLine))
					)
					.catch((error) => console.warn('Failed to update conversation title:', error));
			await conversationsStore.refreshConversationTimestamp(activeConv.id);
			const assistantMessage = await this.createAssistantMessage(
				activeConv.id,
				messageId,
				branchSelection,
				controller
			);
			await this.streamChatCompletion(
				conversationPath,
				assistantMessage,
				undefined,
				undefined,
				generationModel,
				undefined,
				perChatOverrides
			);
		} catch (error) {
			if (!isAbortError(error)) console.error('Failed to update message:', error);
			if (
				this.abortControllers.get(activeConv.id) === controller &&
				!controller.signal.aborted &&
				!isAbortError(error)
			)
				this.showErrorDialog({
					type: ErrorDialogType.SERVER,
					message: this.getErrorMessage(error)
				});
		} finally {
			this.clearGenerationState(activeConv.id, controller);
		}
	}

	async regenerateMessage(messageId: string): Promise<void> {
		await this.withActiveConversationWriter(
			() => this.regenerateMessageImpl(messageId),
			'generation'
		);
	}

	private async regenerateMessageImpl(messageId: string): Promise<void> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv || this.isChatLoadingInternal(activeConv.id)) return;
		const branchSelection = conversationsStore.captureBranchSelection(activeConv.id);
		const perChatOverrides = activeConv.mcpServerOverrides?.map((override: McpServerOverride) => ({
			...override
		}));
		this.cancelPreEncode();
		const result = this.getMessageByIdWithRole(messageId, MessageRole.ASSISTANT);
		if (!result) return;
		const { index: messageIndex } = result;
		const conversationPath = conversationsStore.activeMessages.slice(0, messageIndex);
		const generationModel = this.captureGenerationModel(undefined, conversationPath);
		const controller = new AbortController();
		this.abortControllers.set(activeConv.id, controller);
		this.setChatLoading(activeConv.id, true);
		this.clearChatStreaming(activeConv.id);
		queuedGenerationReady(activeConv.id);
		try {
			const { parentId } = await DatabaseService.truncateBranchForRegeneration(
				activeConv.id,
				messageId,
				branchSelection
			);
			conversationsStore.messagePublished(activeConv.id);
			branchSelection.expectedCurrentNode = parentId;
			if (conversationsStore.activeConversation?.id === activeConv.id)
				await conversationsStore.loadConversation(activeConv.id);
			await conversationsStore.refreshConversationTimestamp(activeConv.id);
			const assistantMessage = await this.createAssistantMessage(
				activeConv.id,
				parentId,
				branchSelection,
				controller
			);
			await this.streamChatCompletion(
				conversationPath,
				assistantMessage,
				undefined,
				undefined,
				generationModel,
				undefined,
				perChatOverrides
			);
		} catch (error) {
			if (!isAbortError(error)) console.error('Failed to regenerate message:', error);
			if (
				this.abortControllers.get(activeConv.id) === controller &&
				!controller.signal.aborted &&
				!isAbortError(error)
			)
				this.showErrorDialog({
					type: ErrorDialogType.SERVER,
					message: this.getErrorMessage(error)
				});
		} finally {
			this.clearGenerationState(activeConv.id, controller);
		}
	}

	async regenerateMessageWithBranching(messageId: string, modelOverride?: string): Promise<void> {
		await this.withActiveConversationWriter(
			() => this.regenerateMessageWithBranchingImpl(messageId, modelOverride),
			'generation'
		);
	}

	private async regenerateMessageWithBranchingImpl(
		messageId: string,
		modelOverride?: string
	): Promise<void> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv || this.isChatLoadingInternal(activeConv.id)) return;
		const branchSelection = conversationsStore.captureBranchSelection(activeConv.id);
		const perChatOverrides = activeConv.mcpServerOverrides?.map((override: McpServerOverride) => ({
			...override
		}));
		this.cancelPreEncode();
		let controller: AbortController | undefined;
		try {
			const idx = conversationsStore.findMessageIndex(messageId);
			if (idx === -1) return;
			const msg = conversationsStore.activeMessages[idx];
			if (msg.role !== MessageRole.ASSISTANT) return;
			const generationModel = this.captureGenerationModel(
				modelOverride || msg.model,
				conversationsStore.activeMessages.slice(0, idx)
			);
			controller = new AbortController();
			this.abortControllers.set(activeConv.id, controller);
			this.setChatLoading(activeConv.id, true);
			this.clearChatStreaming(activeConv.id);
			queuedGenerationReady(activeConv.id);
			const allMessages = await conversationsStore.getConversationMessages(activeConv.id);
			const parentMessage = findMessageById(allMessages, msg.parent);
			if (!parentMessage) return;
			const newAssistantMessage = await this.createAssistantMessage(
				activeConv.id,
				parentMessage.id,
				branchSelection,
				controller
			);
			const conversationPath = filterByLeafNodeId(
				allMessages,
				parentMessage.id,
				false
			) as DatabaseMessage[];
			await this.streamChatCompletion(
				conversationPath,
				newAssistantMessage,
				undefined,
				undefined,
				generationModel,
				undefined,
				perChatOverrides
			);
		} catch (error) {
			if (!isAbortError(error))
				console.error('Failed to regenerate message with branching:', error);
			if (
				controller &&
				this.abortControllers.get(activeConv.id) === controller &&
				!controller.signal.aborted &&
				!isAbortError(error)
			)
				this.showErrorDialog({
					type: ErrorDialogType.SERVER,
					message: this.getErrorMessage(error)
				});
		} finally {
			if (controller) this.clearGenerationState(activeConv.id, controller);
		}
	}

	async getDeletionInfo(messageId: string): Promise<{
		totalCount: number;
		userMessages: number;
		assistantMessages: number;
		messageTypes: string[];
	}> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv)
			return { totalCount: 0, userMessages: 0, assistantMessages: 0, messageTypes: [] };
		const allMessages = await conversationsStore.getConversationMessages(activeConv.id);
		const messageToDelete = findMessageById(allMessages, messageId);

		// For system messages, don't count descendants as they will be preserved (reparented to root)
		if (messageToDelete?.role === MessageRole.SYSTEM) {
			const messagesToDelete = allMessages.filter((m) => m.id === messageId);
			let userMessages = 0,
				assistantMessages = 0;
			const messageTypes: string[] = [];

			for (const msg of messagesToDelete) {
				if (msg.role === MessageRole.USER) {
					userMessages++;
					if (!messageTypes.includes('user message')) messageTypes.push('user message');
				} else if (msg.role === MessageRole.ASSISTANT) {
					assistantMessages++;
					if (!messageTypes.includes('assistant response')) messageTypes.push('assistant response');
				}
			}

			return { totalCount: 1, userMessages, assistantMessages, messageTypes };
		}

		const descendants = findDescendantMessages(allMessages, messageId);
		const allToDelete = [messageId, ...descendants];
		const messagesToDelete = allMessages.filter((m) => allToDelete.includes(m.id));
		let userMessages = 0,
			assistantMessages = 0;
		const messageTypes: string[] = [];

		for (const msg of messagesToDelete) {
			if (msg.role === MessageRole.USER) {
				userMessages++;
				if (!messageTypes.includes('user message')) messageTypes.push('user message');
			} else if (msg.role === MessageRole.ASSISTANT) {
				assistantMessages++;
				if (!messageTypes.includes('assistant response')) messageTypes.push('assistant response');
			}
		}

		return { totalCount: allToDelete.length, userMessages, assistantMessages, messageTypes };
	}

	async deleteMessage(messageId: string): Promise<void> {
		await this.withActiveConversationWriter(() => this.deleteMessageImpl(messageId));
	}

	private async deleteMessageImpl(messageId: string): Promise<void> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv) return;
		try {
			const allMessages = await conversationsStore.getConversationMessages(activeConv.id);
			const messageToDelete = findMessageById(allMessages, messageId);

			if (!messageToDelete) return;

			const currentPath = filterByLeafNodeId(allMessages, activeConv.currNode || '', false);
			const isInCurrentPath = currentPath.some((m) => m.id === messageId);

			let replacementCurrentNode = activeConv.currNode;
			if (isInCurrentPath && messageToDelete.parent) {
				const siblings = allMessages.filter(
					(m) => m.parent === messageToDelete.parent && m.id !== messageId
				);

				if (siblings.length > 0) {
					const latestSibling = siblings.reduce((latest, sibling) =>
						sibling.timestamp > latest.timestamp ? sibling : latest
					);

					replacementCurrentNode = findLeafNode(allMessages, latestSibling.id);
				} else if (messageToDelete.parent) {
					replacementCurrentNode = messageToDelete.parent;
				}
			}

			if (!replacementCurrentNode) throw new Error('Cannot delete a branch without a replacement');
			await DatabaseService.deleteMessageCascading(
				activeConv.id,
				messageId,
				replacementCurrentNode
			);
			conversationsStore.messagePublished(activeConv.id);
			await conversationsStore.refreshActiveMessages(activeConv.id);

			await conversationsStore.refreshConversationTimestamp(activeConv.id);
		} catch (error) {
			console.error('Failed to delete message:', error);
		}
	}

	async editAssistantMessage(
		messageId: string,
		newContent: string,
		shouldBranch: boolean
	): Promise<void> {
		await this.withActiveConversationWriter(() =>
			this.editAssistantMessageImpl(messageId, newContent, shouldBranch)
		);
	}

	private async editAssistantMessageImpl(
		messageId: string,
		newContent: string,
		shouldBranch: boolean
	): Promise<void> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv || this.isChatLoadingInternal(activeConv.id)) return;
		const branchSelection = conversationsStore.captureBranchSelection(activeConv.id);

		const result = this.getMessageByIdWithRole(messageId, MessageRole.ASSISTANT);
		if (!result) return;

		const { message: msg } = result;

		try {
			if (shouldBranch) {
				const branch = await DatabaseService.createOperationMessageBranch(
					{
						convId: msg.convId,
						type: msg.type,
						timestamp: Date.now(),
						role: msg.role,
						content: newContent,
						toolCalls: msg.toolCalls || '',
						children: [],
						model: msg.model,
						modelInfo: $state.snapshot(msg.modelInfo)
					},
					msg.parent!,
					branchSelection
				);
				this.publishOperationBranch(branch, branchSelection);
			} else {
				await DatabaseService.updateConversationMessage(activeConv.id, msg.id, {
					content: newContent
				});
				conversationsStore.messagePublished(activeConv.id, msg.id);
			}

			await conversationsStore.refreshConversationTimestamp(activeConv.id);

			await conversationsStore.refreshActiveMessages(activeConv.id);
		} catch (error) {
			console.error('Failed to edit assistant message:', error);
		}
	}

	async editUserMessagePreserveResponses(
		messageId: string,
		newContent: string,
		newExtras?: DatabaseMessageExtra[]
	): Promise<void> {
		await this.withActiveConversationWriter(() =>
			this.editUserMessagePreserveResponsesImpl(messageId, newContent, newExtras)
		);
	}

	private async editUserMessagePreserveResponsesImpl(
		messageId: string,
		newContent: string,
		newExtras?: DatabaseMessageExtra[]
	): Promise<void> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv) return;

		const result = this.getMessageByIdWithRole(messageId, MessageRole.USER);
		if (!result) return;

		const { message: msg } = result;
		try {
			const updateData: Partial<DatabaseMessage> = { content: newContent };

			if (newExtras !== undefined) updateData.extra = JSON.parse(JSON.stringify(newExtras));

			await DatabaseService.updateConversationMessage(activeConv.id, messageId, updateData);
			conversationsStore.messagePublished(activeConv.id, messageId);

			if (conversationsStore.activeConversation?.id === activeConv.id)
				conversationsStore.updateMessageAtIndex(
					conversationsStore.findMessageIndex(messageId),
					updateData
				);

			const allMessages = await conversationsStore.getConversationMessages(activeConv.id);
			const rootMessage = allMessages.find((m) => m.type === 'root' && m.parent === null);

			if (rootMessage && msg.parent === rootMessage.id && newContent.trim()) {
				await conversationsStore
					.updateConversationTitleWithConfirmation(
						activeConv.id,
						generateConversationTitle(newContent, Boolean(config().titleGenerationUseFirstLine))
					)
					.catch((error) => console.warn('Failed to update conversation title:', error));
			}

			await conversationsStore.refreshConversationTimestamp(activeConv.id);
		} catch (error) {
			console.error('Failed to edit user message:', error);
		}
	}

	async editMessageWithBranching(
		messageId: string,
		newContent: string,
		newExtras?: DatabaseMessageExtra[]
	): Promise<void> {
		await this.withActiveConversationWriter(
			() => this.editMessageWithBranchingImpl(messageId, newContent, newExtras),
			'generation'
		);
	}

	private async editMessageWithBranchingImpl(
		messageId: string,
		newContent: string,
		newExtras?: DatabaseMessageExtra[]
	): Promise<void> {
		const activeConv = conversationsStore.activeConversation;
		if (!activeConv || this.isChatLoadingInternal(activeConv.id)) return;
		const branchSelection = conversationsStore.captureBranchSelection(activeConv.id);
		const perChatOverrides = activeConv.mcpServerOverrides?.map((override: McpServerOverride) => ({
			...override
		}));
		let result = this.getMessageByIdWithRole(messageId, MessageRole.USER);
		if (!result) result = this.getMessageByIdWithRole(messageId, MessageRole.SYSTEM);
		if (!result) return;
		const { message: msg } = result;
		const generationModel =
			msg.role === MessageRole.USER
				? this.captureGenerationModel(
						undefined,
						conversationsStore.activeMessages.slice(0, result.index)
					)
				: undefined;
		try {
			const allMessages = await conversationsStore.getConversationMessages(activeConv.id);
			const rootMessage = allMessages.find((m) => m.type === 'root' && m.parent === null);
			const isFirstUserMessage =
				msg.role === MessageRole.USER && rootMessage && msg.parent === rootMessage.id;
			const extrasToUse =
				newExtras !== undefined
					? JSON.parse(JSON.stringify(newExtras))
					: msg.extra
						? JSON.parse(JSON.stringify(msg.extra))
						: undefined;

			let messageIdForResponse: string;

			const dbMsg = findMessageById(allMessages, msg.id);
			const hasChildren = dbMsg ? dbMsg.children.length > 0 : msg.children.length > 0;

			if (!hasChildren) {
				// No responses after this message — update in place instead of branching
				const updates: Partial<DatabaseMessage> = {
					content: newContent,
					timestamp: Date.now(),
					extra: extrasToUse
				};
				await DatabaseService.updateConversationMessage(activeConv.id, msg.id, updates);
				conversationsStore.messagePublished(activeConv.id, msg.id);
				messageIdForResponse = msg.id;
			} else {
				// Has children — create a new branch as sibling
				const parentId = msg.parent || rootMessage?.id;
				if (!parentId) return;
				const branch = await DatabaseService.createOperationMessageBranch(
					{
						convId: msg.convId,
						type: msg.type,
						timestamp: Date.now(),
						role: msg.role,
						content: newContent,
						toolCalls: msg.toolCalls || '',
						children: [],
						extra: extrasToUse,
						model: msg.model
					},
					parentId,
					branchSelection
				);
				this.publishOperationBranch(branch, branchSelection);
				messageIdForResponse = branch.message.id;
			}

			await conversationsStore.refreshConversationTimestamp(activeConv.id);
			if (isFirstUserMessage && newContent.trim())
				await conversationsStore
					.updateConversationTitleWithConfirmation(
						activeConv.id,
						generateConversationTitle(newContent, Boolean(config().titleGenerationUseFirstLine))
					)
					.catch((error) => console.warn('Failed to update conversation title:', error));
			await conversationsStore.refreshActiveMessages(activeConv.id);
			if (msg.role === MessageRole.USER)
				await this.generateResponseForMessage(
					activeConv.id,
					messageIdForResponse,
					perChatOverrides,
					generationModel!,
					branchSelection
				);
		} catch (error) {
			console.error('Failed to edit message with branching:', error);
		}
	}

	private async generateResponseForMessage(
		convId: string,
		userMessageId: string,
		perChatOverrides: McpServerOverride[] | undefined,
		generationModel: GenerationModel,
		branchSelection: ConversationBranchSelection
	): Promise<void> {
		this.showErrorDialog(null);
		const controller = new AbortController();
		this.abortControllers.set(convId, controller);
		this.setChatLoading(convId, true);
		this.clearChatStreaming(convId);
		queuedGenerationReady(convId);

		try {
			const allMessages = await conversationsStore.getConversationMessages(convId);
			const conversationPath = filterByLeafNodeId(
				allMessages,
				userMessageId,
				false
			) as DatabaseMessage[];
			const assistantMessage = await this.createAssistantMessage(
				convId,
				userMessageId,
				branchSelection,
				controller
			);

			await this.streamChatCompletion(
				conversationPath,
				assistantMessage,
				undefined,
				undefined,
				generationModel,
				undefined,
				perChatOverrides
			);
		} catch (error) {
			console.error('Failed to generate response:', error);
			if (this.abortControllers.get(convId) === controller && !controller.signal.aborted)
				this.showErrorDialog({
					type: ErrorDialogType.SERVER,
					message: this.getErrorMessage(error)
				});
		} finally {
			this.clearGenerationState(convId, controller);
		}
	}

	private getContextTotal(modelName?: string | null): number | null {
		if (isRouterMode()) {
			const modelContextSize = modelName ? modelsStore.getModelContextSize(modelName) : null;

			if (typeof modelContextSize === 'number' && modelContextSize > 0) {
				return modelContextSize;
			}
		} else {
			const propsContextSize = contextSize();

			if (typeof propsContextSize === 'number' && propsContextSize > 0) {
				return propsContextSize;
			}
		}

		return null;
	}

	updateProcessingStateFromTimings(
		timingData: {
			prompt_n?: number;
			prompt_ms?: number;
			predicted_n?: number;
			predicted_per_second?: number;
			cache_n?: number;
			prompt_progress?: ChatMessagePromptProgress;
		},
		conversationId?: string,
		contextTotal?: number | null
	): void {
		const targetId = conversationId || this.activeConversationId;
		const previous = targetId ? this.getProcessingState(targetId) : null;
		const processingState = this.parseTimingData(
			{
				...timingData,
				prompt_n: timingData.prompt_n ?? previous?.promptTokens,
				prompt_ms: timingData.prompt_ms ?? previous?.promptMs,
				predicted_n:
					timingData.predicted_n && timingData.predicted_n > 0
						? timingData.predicted_n
						: previous?.tokensDecoded,
				cache_n: timingData.cache_n ?? previous?.cacheTokens,
				predicted_per_second:
					typeof timingData.predicted_per_second === 'number' &&
					Number.isFinite(timingData.predicted_per_second) &&
					timingData.predicted_per_second > 0
						? timingData.predicted_per_second
						: previous?.tokensPerSecond
			},
			contextTotal ?? previous?.contextTotal ?? null
		);

		if (processingState === null) {
			console.warn('Failed to parse timing data - skipping update');
			return;
		}

		if (targetId) {
			this.setProcessingState(targetId, processingState);
		}
	}

	private parseTimingData(
		timingData: Record<string, unknown>,
		contextTotal: number | null = null
	): ApiProcessingState | null {
		const promptTokens = (timingData.prompt_n as number) || 0,
			promptMs = (timingData.prompt_ms as number) || undefined,
			predictedTokens = (timingData.predicted_n as number) || 0,
			tokensPerSecond = (timingData.predicted_per_second as number) || 0,
			cacheTokens = (timingData.cache_n as number) || 0;
		const promptProgress = timingData.prompt_progress as
			{ total: number; cache: number; processed: number; time_ms: number } | undefined;
		const currentConfig = config();
		const outputTokensMax = currentConfig.max_tokens || -1;
		const contextUsed = promptTokens + cacheTokens + predictedTokens,
			outputTokensUsed = predictedTokens;
		const progressCache = promptProgress?.cache || 0,
			progressActualDone = (promptProgress?.processed ?? 0) - progressCache,
			progressActualTotal = (promptProgress?.total ?? 0) - progressCache;
		const progressPercent = promptProgress
			? Math.round((progressActualDone / progressActualTotal) * 100)
			: undefined;
		return {
			status: predictedTokens > 0 ? 'generating' : promptProgress ? 'preparing' : 'idle',
			tokensDecoded: predictedTokens,
			tokensRemaining: outputTokensMax - predictedTokens,
			contextUsed,
			contextTotal,
			outputTokensUsed,
			outputTokensMax,
			hasNextToken: predictedTokens > 0,
			tokensPerSecond,
			temperature: currentConfig.temperature ?? 0.8,
			topP: currentConfig.top_p ?? 0.95,
			speculative: false,
			progressPercent,
			promptProgress,
			promptTokens,
			promptMs,
			cacheTokens
		};
	}

	restoreProcessingStateFromMessages(messages: DatabaseMessage[], conversationId: string): void {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message.role === MessageRole.ASSISTANT && message.timings) {
				const contextTotal = resolveHistoricalContextTotal(message, (model) =>
					modelsStore.getModelContextSize(model)
				);
				const restoredState = this.parseTimingData(
					{
						prompt_n: message.timings.prompt_n || 0,
						prompt_ms: message.timings.prompt_ms,
						predicted_n: message.timings.predicted_n || 0,
						predicted_per_second: backendGenerationRate(message.timings),
						cache_n: message.timings.cache_n || 0
					},
					contextTotal
				);
				if (restoredState) {
					this.setProcessingState(conversationId, restoredState);
					return;
				}
			}
		}
	}

	getConversationModel(messages: DatabaseMessage[]): string | null {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			if (message.role === MessageRole.ASSISTANT && message.model) return message.model;
		}
		return null;
	}

	private getApiOptions(): Record<string, unknown> {
		const currentConfig = config();
		const providerCapabilities = getApiProvider(
			String(currentConfig.apiProvider ?? '')
		).capabilities;
		const hasValue = (value: unknown): boolean =>
			value !== undefined && value !== null && value !== '';
		const apiOptions: Record<string, unknown> = { stream: true, timings_per_token: true };

		if (currentConfig.systemMessage) apiOptions.systemMessage = currentConfig.systemMessage;

		if (currentConfig.excludeReasoningFromContext) apiOptions.excludeReasoningFromContext = true;

		if (providerCapabilities.supportsTemperature && hasValue(currentConfig.temperature))
			apiOptions.temperature = Number(currentConfig.temperature);

		if (providerCapabilities.supportsMaxTokens && hasValue(currentConfig.max_tokens))
			apiOptions.max_tokens = Number(currentConfig.max_tokens);

		if (providerCapabilities.supportsDynamicTemperature && hasValue(currentConfig.dynatemp_range))
			apiOptions.dynatemp_range = Number(currentConfig.dynatemp_range);

		if (
			providerCapabilities.supportsDynamicTemperature &&
			hasValue(currentConfig.dynatemp_exponent)
		)
			apiOptions.dynatemp_exponent = Number(currentConfig.dynatemp_exponent);

		if (providerCapabilities.supportsTopK && hasValue(currentConfig.top_k))
			apiOptions.top_k = Number(currentConfig.top_k);

		if (providerCapabilities.supportsTopP && hasValue(currentConfig.top_p))
			apiOptions.top_p = Number(currentConfig.top_p);

		if (providerCapabilities.supportsMinP && hasValue(currentConfig.min_p))
			apiOptions.min_p = Number(currentConfig.min_p);

		if (providerCapabilities.supportsXtc && hasValue(currentConfig.xtc_probability))
			apiOptions.xtc_probability = Number(currentConfig.xtc_probability);

		if (providerCapabilities.supportsXtc && hasValue(currentConfig.xtc_threshold))
			apiOptions.xtc_threshold = Number(currentConfig.xtc_threshold);

		if (providerCapabilities.supportsTypicalP && hasValue(currentConfig.typ_p))
			apiOptions.typ_p = Number(currentConfig.typ_p);

		if (providerCapabilities.supportsRepeatPenalty && hasValue(currentConfig.repeat_last_n))
			apiOptions.repeat_last_n = Number(currentConfig.repeat_last_n);

		if (providerCapabilities.supportsRepeatPenalty && hasValue(currentConfig.repeat_penalty))
			apiOptions.repeat_penalty = Number(currentConfig.repeat_penalty);

		if (providerCapabilities.supportsPresencePenalty && hasValue(currentConfig.presence_penalty))
			apiOptions.presence_penalty = Number(currentConfig.presence_penalty);

		if (providerCapabilities.supportsFrequencyPenalty && hasValue(currentConfig.frequency_penalty))
			apiOptions.frequency_penalty = Number(currentConfig.frequency_penalty);

		if (providerCapabilities.supportsDryPenalty && hasValue(currentConfig.dry_multiplier))
			apiOptions.dry_multiplier = Number(currentConfig.dry_multiplier);

		if (providerCapabilities.supportsDryPenalty && hasValue(currentConfig.dry_base))
			apiOptions.dry_base = Number(currentConfig.dry_base);

		if (providerCapabilities.supportsDryPenalty && hasValue(currentConfig.dry_allowed_length))
			apiOptions.dry_allowed_length = Number(currentConfig.dry_allowed_length);

		if (providerCapabilities.supportsDryPenalty && hasValue(currentConfig.dry_penalty_last_n))
			apiOptions.dry_penalty_last_n = Number(currentConfig.dry_penalty_last_n);

		if (providerCapabilities.supportsSamplerOrder && currentConfig.samplers)
			apiOptions.samplers = currentConfig.samplers;

		if (providerCapabilities.supportsBackendSampling)
			apiOptions.backend_sampling = currentConfig.backend_sampling;

		if (currentConfig.custom) apiOptions.custom = currentConfig.custom;

		return apiOptions;
	}

	private cancelPreEncode(): void {
		if (this.preEncodeAbortController) {
			this.preEncodeAbortController.abort();
			this.preEncodeAbortController = null;
		}
	}

	private async triggerPreEncode(
		allMessages: DatabaseMessage[],
		assistantMessage: DatabaseMessage,
		assistantContent: string,
		operationModel: OperationModel,
		excludeReasoning: boolean | undefined,
		providerRequestContext: import('$lib/types/provider').ProviderRequestContext
	): Promise<void> {
		this.cancelPreEncode();
		this.preEncodeAbortController = new AbortController();

		const signal = this.preEncodeAbortController.signal;

		try {
			const allIdle = await ChatService.areAllSlotsIdle(
				providerRequestContext,
				operationModel.model,
				signal
			);
			if (!allIdle || signal.aborted) return;

			const messagesWithAssistant: DatabaseMessage[] = [
				...allMessages,
				{ ...assistantMessage, content: assistantContent }
			];

			await ChatService.preEncode(
				messagesWithAssistant,
				providerRequestContext,
				operationModel.model,
				excludeReasoning,
				signal,
				operationModel
			);
		} catch (err) {
			if (!isAbortError(err)) {
				console.warn('[ChatStore] Pre-encode failed:', err);
			}
		}
	}
}

export const chatStore = new ChatStore();

conversationsStore.registerLiveMessageCallback((conversationId, messageId) =>
	chatStore.isAssistantActive(conversationId, messageId)
);

export const activeProcessingState = () => chatStore.activeProcessingState;
export const errorDialog = () => chatStore.errorDialogState;
export const getAddFilesHandler = () => chatStore.getAddFilesHandler();
export const getAllLoadingChats = () => chatStore.getAllLoadingChats();
export const isChatStreaming = () => chatStore.isStreaming();
export const isEditing = () => chatStore.isEditing();
export const isLoading = () => chatStore.isLoading;
export const pendingEditMessageId = () => chatStore.pendingEditMessageId;
