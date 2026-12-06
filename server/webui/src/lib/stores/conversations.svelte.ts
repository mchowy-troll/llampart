/**
 * conversationsStore - Reactive State Store for Conversations
 *
 * Manages conversation lifecycle, persistence, navigation, and MCP server overrides.
 *
 * **Architecture & Relationships:**
 * - **DatabaseService**: Stateless IndexedDB layer
 * - **conversationsStore** (this): Reactive state + business logic
 * - **chatStore**: Chat-specific state (streaming, loading)
 *
 * **Key Responsibilities:**
 * - Conversation CRUD (create, load, delete)
 * - Message management and tree navigation
 * - MCP server per-chat overrides
 * - Import/Export functionality
 * - Title management with confirmation
 *
 * @see DatabaseService in services/database.ts for IndexedDB operations
 */

import { goto } from '$app/navigation';
import { browser } from '$app/env';
import { toast } from 'svelte-sonner';
import { t } from '$lib/i18n';
import { formatPluralizedTranslation } from '$lib/i18n/plural';
import { DatabaseService } from '$lib/services/database.service';
import { config } from '$lib/stores/settings.svelte';
import { filterByLeafNodeId, findLeafNode } from '$lib/utils/branching';
import { runLegacyMigration } from '$lib/utils/legacy-migration';
import { generateConversationTitle } from '$lib/utils/text';
import type {
	CommittedMessageBranch,
	ConversationBranchSelection,
	ConversationExportEnvelope,
	McpServerOverride
} from '$lib/types/database';
import { MessageRole } from '$lib/enums';
import type { FormValues } from '$lib/types/interactive-forms';
import { parseFormValues, validateInteractiveForm } from '$lib/services/interactive-forms';
import { withConversationWriter } from '$lib/services/conversation-writers';
import {
	ISO_DATE_TIME_SEPARATOR,
	ISO_DATE_TIME_SEPARATOR_REPLACEMENT,
	ISO_TIMESTAMP_SLICE_LENGTH,
	EXPORT_CONV_ID_TRIM_LENGTH,
	EXPORT_CONV_NONALNUM_REPLACEMENT,
	EXPORT_CONV_NAME_SUFFIX_MAX_LENGTH,
	ISO_TIME_SEPARATOR,
	ISO_TIME_SEPARATOR_REPLACEMENT,
	NON_ALPHANUMERIC_REGEX,
	MULTIPLE_UNDERSCORE_REGEX,
	MCP_DEFAULT_ENABLED_LOCALSTORAGE_KEY
} from '$lib/constants';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import packageJson from '../../../package.json';
import {
	createConversationExportEnvelope,
	parseConversationImport
} from '$lib/utils/conversation-import-export';

function compareConversationsForSidebar(a: DatabaseConversation, b: DatabaseConversation): number {
	const pinnedDelta = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
	if (pinnedDelta !== 0) return pinnedDelta;

	return b.lastModified - a.lastModified;
}

function sortConversationsForSidebar(
	conversations: DatabaseConversation[]
): DatabaseConversation[] {
	return [...conversations].sort(compareConversationsForSidebar);
}

export interface ConversationTreeItem {
	conversation: DatabaseConversation;
	depth: number;
}

export interface BulkConversationDeleteResult {
	deletedCount: number;
	skippedPinnedCount: number;
}

class ConversationsStore {
	private formWrites = new Map<
		string,
		{
			revision: number;
			tail: Promise<void>;
			values: FormValues;
			sourceContent: string;
			conversationId: string;
		}
	>();
	private warnUnsavedForms = (event: BeforeUnloadEvent) => {
		if (!this.formWrites.size) return;
		event.preventDefault();
		event.returnValue = '';
	};

	private discardFormDrafts(
		conversationIds: Set<string>,
		survivingFormIds = new Set<string>()
	): void {
		for (const [id, pending] of this.formWrites) {
			if (conversationIds.has(pending.conversationId) && !survivingFormIds.has(id))
				this.formWrites.delete(id);
		}
		if (browser && !this.formWrites.size)
			window.removeEventListener('beforeunload', this.warnUnsavedForms);
	}

	/** A failed durable write must survive route/branch unmounts in this session.
	 * Never project it onto a changed source or a submitted/locked record. */
	private restoreFormDrafts(messages: DatabaseMessage[]): DatabaseMessage[] {
		for (const message of messages) {
			const form = message.interactiveForm;
			const pending = form && this.formWrites.get(form.id);
			if (
				form &&
				pending &&
				form.sourceContent === pending.sourceContent &&
				form.sourceContent === message.content &&
				form.status === 'draft' &&
				!form.result
			)
				form.values = pending.values;
		}
		return messages;
	}

	/** Optimistic values belong to the existing message store. Only user edits queue writes. */
	saveInteractiveFormValues(
		messageId: string,
		formId: string,
		candidate: FormValues
	): Promise<void> {
		const message = this.activeMessages.find((m) => m.id === messageId);
		if (!message || config().interactiveFormsEnabled !== true)
			return Promise.reject(new Error('Form unavailable'));
		const form = validateInteractiveForm(message.interactiveForm, message);
		if (form.id !== formId || form.status !== 'draft' || form.result)
			return Promise.reject(new Error('Form locked'));
		const values = parseFormValues(form.spec, candidate);
		this.messagePublished(message.convId, message.id);
		message.interactiveForm!.values = values;
		let queue = this.formWrites.get(formId);
		if (!queue) {
			queue = {
				revision: form.revision,
				tail: Promise.resolve(),
				values,
				sourceContent: form.sourceContent,
				conversationId: message.convId
			};
			this.formWrites.set(formId, queue);
			if (browser) window.addEventListener('beforeunload', this.warnUnsavedForms);
		}
		const state = queue;
		state.values = values;
		const write = state.tail
			.catch(() => undefined)
			.then(() =>
				withConversationWriter(message.convId, async () => {
					const saved = await DatabaseService.saveInteractiveFormValues(
						message.convId,
						message.id,
						formId,
						values,
						state.revision
					);
					state.revision = saved.revision;
					this.messagePublished(message.convId, message.id);
					const current = this.activeMessages.find((m) => m.id === messageId)?.interactiveForm;
					if (current?.id === formId) current.revision = saved.revision;
				})
			);
		state.tail = write;
		void write
			.then(
				() => {
					if (state.tail === write) this.formWrites.delete(formId);
					if (browser && !this.formWrites.size)
						window.removeEventListener('beforeunload', this.warnUnsavedForms);
				},
				() => undefined
			)
			.catch(() => undefined);
		return write;
	}

	async flushInteractiveForm(formId: string): Promise<void> {
		await this.formWrites.get(formId)?.tail;
	}

	private loadGeneration = 0;
	/** Navigation, explicit branch choice, and projection publication are separate clocks. */
	private branchRevisions = new Map<string, number>();
	private publicationRevisions = new Map<string, number>();
	private graphRevisions = new Map<string, number>();
	private messageRevisions = new Map<string, number>();
	private projectionReadGenerations = new Map<string, number>();
	private liveMessageCallback: (conversationId: string, messageId: string) => boolean = () => false;

	registerLiveMessageCallback(
		callback: (conversationId: string, messageId: string) => boolean
	): void {
		this.liveMessageCallback = callback;
	}

	captureBranchSelection(
		conversationId: string,
		expectedCurrentNode: string | null = this.activeConversation?.id === conversationId
			? this.activeConversation.currNode || null
			: this.conversations.find((conversation) => conversation.id === conversationId)?.currNode ||
				null
	): ConversationBranchSelection {
		const revision = this.branchRevisions.get(conversationId) ?? 0;
		return {
			conversationId,
			expectedCurrentNode,
			isCurrent: () => (this.branchRevisions.get(conversationId) ?? 0) === revision
		};
	}

	private invalidateBranchSelection(conversationId: string): void {
		this.branchRevisions.set(conversationId, (this.branchRevisions.get(conversationId) ?? 0) + 1);
	}

	/** Field publications carry a message ID; graph/pointer changes do not.
	 * Versions also cover hidden branches, without caching another copy of content.
	 */
	messagePublished(conversationId: string, messageId?: string): void {
		const revision = this.publicationRevision(conversationId) + 1;
		this.publicationRevisions.set(conversationId, revision);
		if (messageId) this.messageRevisions.set(messageId, revision);
		else this.graphRevisions.set(conversationId, this.graphRevision(conversationId) + 1);
	}

	private publicationRevision(conversationId: string): number {
		return this.publicationRevisions.get(conversationId) ?? 0;
	}

	private graphRevision(conversationId: string): number {
		return this.graphRevisions.get(conversationId) ?? 0;
	}

	private beginProjectionRead(conversationId: string): () => boolean {
		const generation = (this.projectionReadGenerations.get(conversationId) ?? 0) + 1;
		this.projectionReadGenerations.set(conversationId, generation);
		return () => this.projectionReadGenerations.get(conversationId) === generation;
	}

	private hasUnprojectedPublication(messages: DatabaseMessage[], revision: number): boolean {
		return messages.some(
			(message) =>
				(this.messageRevisions.get(message.id) ?? 0) > revision &&
				!this.activeMessages.some(
					(current) => current.id === message.id && current.convId === message.convId
				)
		);
	}

	private restoreProjection(messages: DatabaseMessage[], revision: number): DatabaseMessage[] {
		const live = new Map(this.activeMessages.map((message) => [message.id, message]));
		return this.restoreFormDrafts(
			messages.map((message) => {
				const current = live.get(message.id);
				// A read begun after a chunk can still precede that chunk's durable
				// checkpoint. Retain the existing live record, never a second content cache.
				return current &&
					(this.liveMessageCallback(message.convId, message.id) ||
						(this.messageRevisions.get(message.id) ?? 0) > revision)
					? { ...current, parent: message.parent, children: message.children }
					: message;
			})
		);
	}

	/** Publish the committed pointer and its path together, only for the owned
	 * selection. A foreign/hidden branch is never appended by conversation ID alone.
	 */
	publishCommittedBranch(
		branch: CommittedMessageBranch,
		selection: ConversationBranchSelection
	): void {
		const { message, selected, lastModified } = branch;
		this.messagePublished(message.convId);
		const ownsSelection = selected && selection.isCurrent();
		this.conversations = sortConversationsForSidebar(
			this.conversations.map((conversation) =>
				conversation.id === message.convId
					? {
							...conversation,
							...(ownsSelection ? { currNode: message.id } : {}),
							lastModified: Math.max(conversation.lastModified, lastModified)
						}
					: conversation
			)
		);
		const active = this.activeConversation;
		if (!ownsSelection) {
			if (active?.id === message.convId && lastModified > active.lastModified)
				this.activeConversation = { ...active, lastModified };
			if (
				!selected &&
				selection.isCurrent() &&
				active?.id === message.convId &&
				(active.currNode || null) === selection.expectedCurrentNode
			) {
				// CAS found a different durable pointer while this local view still
				// shows the expected one. Follow the committed choice, never select ours.
				void this.refreshActiveMessages(message.convId).catch((error) => {
					console.error('Failed to reconcile branch selection:', error);
				});
			}
			return;
		}
		if (active?.id !== message.convId) return;
		const existing = this.activeMessages.find((candidate) => candidate.id === message.id);
		const parentKnown = this.activeMessages.some((candidate) => candidate.id === message.parent);
		// Only DatabaseService can attest that a missing parent is the undisplayed root.
		if (
			((active.currNode || null) !== selection.expectedCurrentNode &&
				active.currNode !== message.id) ||
			(!parentKnown && !branch.parentIsRoot)
		) {
			// The committed selection is ours, but the local path cannot safely be
			// extended. Reconstruct it from a coherent snapshot, not an ID-only append.
			// refreshActiveMessages captures this view generation and branch revision
			// synchronously; navigation or a newer read supersedes this repair.
			void this.refreshActiveMessages(message.convId).catch((error) => {
				console.error('Failed to restore committed branch projection:', error);
			});
			return;
		}
		const graph = this.activeMessages.map((candidate) =>
			candidate.id === message.parent && !candidate.children.includes(message.id)
				? { ...candidate, children: [...candidate.children, message.id] }
				: candidate
		);
		if (!existing) graph.push(message);
		const path = filterByLeafNodeId(graph, message.id, false) as DatabaseMessage[];
		// Extensions preserve the array identity used by interactive form ownership.
		this.activeMessages.splice(0, this.activeMessages.length, ...path);
		this.activeConversation = {
			...active,
			currNode: message.id,
			lastModified: Math.max(active.lastModified, lastModified)
		};
	}
	/** Invalidates an uncommitted send on navigation, including A → B → A. */
	selectionRevision = $state(0);
	/** Published atomically with the visible projection, never at the start of IO. */
	entry = $state<{ key: string; origin: 'restored' | 'created' | 'branch' } | null>(null);
	private entryRevision = 0;
	private publishEntry(conversationId: string, origin: 'restored' | 'created' | 'branch') {
		this.entry = { key: `${conversationId}:${++this.entryRevision}`, origin };
	}
	/** Draft branch anchor changes on selection, not when a send extends its path. */
	composerBranchId = $state<string | null>(null);
	private nameUpdateVersions = new Map<string, number>();
	/** List of all conversations */
	conversations = $state<DatabaseConversation[]>([]);

	/** Currently active conversation */
	activeConversation = $state<DatabaseConversation | null>(null);

	/** Messages in the active conversation (filtered by currNode path) */
	activeMessages = $state<DatabaseMessage[]>([]);

	/** Whether the store has been initialized */
	isInitialized = $state(false);

	/** Pending MCP server overrides for new conversations (before first message) */
	pendingMcpServerOverrides = $state<McpServerOverride[]>(ConversationsStore.loadMcpDefaults());

	/** Load MCP default overrides from localStorage */
	private static loadMcpDefaults(): McpServerOverride[] {
		if (typeof globalThis.localStorage === 'undefined') return [];
		try {
			const raw = localStorage.getItem(MCP_DEFAULT_ENABLED_LOCALSTORAGE_KEY);
			if (!raw) return [];
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed)) return [];
			return parsed.filter(
				(o: unknown) => typeof o === 'object' && o !== null && 'serverId' in o && 'enabled' in o
			) as McpServerOverride[];
		} catch {
			return [];
		}
	}

	/** Persist MCP default overrides to localStorage */
	private saveMcpDefaults(): void {
		if (typeof globalThis.localStorage === 'undefined') return;
		const plain = this.pendingMcpServerOverrides.map((o) => ({
			serverId: o.serverId,
			enabled: o.enabled
		}));
		if (plain.length > 0) {
			localStorage.setItem(MCP_DEFAULT_ENABLED_LOCALSTORAGE_KEY, JSON.stringify(plain));
		} else {
			localStorage.removeItem(MCP_DEFAULT_ENABLED_LOCALSTORAGE_KEY);
		}
	}

	/** Refresh new-chat defaults only. Existing conversation preferences/history
	 * retain ownership of their historical values and are never rewritten by Reset.
	 */
	reloadGlobalPreferences(): void {
		this.pendingMcpServerOverrides = ConversationsStore.loadMcpDefaults();
	}

	/** Callback for title update confirmation dialog */
	titleUpdateConfirmationCallback?: (currentTitle: string, newTitle: string) => Promise<boolean>;

	/**
	 * Callback for updating message content in chatStore.
	 * Registered by chatStore to enable cross-store updates without circular dependency.
	 */
	private messageUpdateCallback:
		((messageId: string, updates: Partial<DatabaseMessage>) => void) | null = null;

	/**
	 *
	 *
	 * Lifecycle
	 *
	 *
	 */

	/**
	 * Initialize the store by loading conversations from database.
	 * Must be called once after app startup.
	 */
	async init(): Promise<void> {
		if (!browser) return;
		if (this.isInitialized) return;

		try {
			// @deprecated Legacy migration for old marker-based messages.
			// Recheck persisted history: returning users can still have legacy marker messages.
			await runLegacyMigration();

			await this.loadConversations();
			this.isInitialized = true;
		} catch (error) {
			console.error('Failed to initialize conversations:', error);
		}
	}

	/**
	 * Alias for init() for backward compatibility.
	 */
	async initialize(): Promise<void> {
		return this.init();
	}

	/**
	 * Register a callback for message updates from other stores.
	 * Called by chatStore during initialization.
	 */
	registerMessageUpdateCallback(
		callback: (messageId: string, updates: Partial<DatabaseMessage>) => void
	): void {
		this.messageUpdateCallback = callback;
	}

	/**
	 *
	 *
	 * Message Array Operations
	 *
	 *
	 */

	/**
	 * Adds a message to the active messages array
	 */
	addMessageToActive(message: DatabaseMessage): void {
		if (this.activeConversation?.id !== message.convId) return;
		if (this.findMessageIndex(message.id) !== -1) return;
		const tip = this.activeMessages.at(-1)?.id;
		if (tip && message.parent !== tip) return;
		if (
			!tip &&
			this.activeConversation.currNode &&
			message.parent !== this.activeConversation.currNode
		)
			return;
		this.messagePublished(message.convId);
		this.activeMessages.push(message);
	}

	prependSystemMessageToActive(message: DatabaseMessage, expectedFirstId?: string): void {
		this.messagePublished(message.convId);
		if (
			this.activeConversation?.id !== message.convId ||
			this.activeMessages[0]?.id !== expectedFirstId ||
			this.findMessageIndex(message.id) !== -1
		)
			return;
		const first = this.activeMessages[0];
		if (first && first.parent !== message.parent && first.parent !== message.id) return;
		if (first && message.children.includes(first.id))
			this.activeMessages[0] = { ...first, parent: message.id };
		this.activeMessages.unshift(message);
	}

	/**
	 * Updates a message at a specific index in active messages
	 */
	updateMessageAtIndex(index: number, updates: Partial<DatabaseMessage>): void {
		if (index !== -1 && this.activeMessages[index]) {
			this.messagePublished(this.activeMessages[index].convId, this.activeMessages[index].id);
			if (updates.parent !== undefined || updates.children !== undefined)
				this.messagePublished(this.activeMessages[index].convId);
			this.activeMessages[index] = { ...this.activeMessages[index], ...updates };
		}
	}

	/**
	 * Finds the index of a message in active messages
	 */
	findMessageIndex(messageId: string): number {
		return this.activeMessages.findIndex((m) => m.id === messageId);
	}

	isMessageInActiveProjection(conversationId: string, messageId: string): boolean {
		return (
			this.activeConversation?.id === conversationId && this.findMessageIndex(messageId) !== -1
		);
	}

	/**
	 * Removes messages from active messages starting at an index
	 */
	sliceActiveMessages(startIndex: number): void {
		if (this.activeConversation) this.messagePublished(this.activeConversation.id);
		this.activeMessages = this.activeMessages.slice(0, startIndex);
	}

	/**
	 * Removes a message from active messages by index
	 */
	removeMessageAtIndex(index: number): DatabaseMessage | undefined {
		if (index !== -1) {
			if (this.activeConversation) this.messagePublished(this.activeConversation.id);
			return this.activeMessages.splice(index, 1)[0];
		}
		return undefined;
	}

	/**
	 * Sets the callback function for title update confirmations
	 */
	setTitleUpdateConfirmationCallback(
		callback: (currentTitle: string, newTitle: string) => Promise<boolean>
	): void {
		this.titleUpdateConfirmationCallback = callback;
	}

	/**
	 *
	 *
	 * Conversation CRUD
	 *
	 *
	 */

	/**
	 * Loads all conversations from the database
	 */
	async loadConversations(): Promise<void> {
		const conversations = await DatabaseService.getAllConversations();
		this.conversations = sortConversationsForSidebar(conversations);
	}

	/**
	 * Creates a new conversation and navigates to it
	 * @param name - Optional name for the conversation
	 * @returns The ID of the created conversation
	 */
	async createConversation(
		name?: string,
		activation?: { isCurrent: () => boolean; onActivated: (conversationId: string) => void }
	): Promise<string> {
		// Metadata refresh is non-destructive. Generation has its own mandatory
		// freshness barrier and must not rely on a successful background refresh.
		if (browser)
			void import('$lib/stores/models.svelte')
				.then(({ modelsStore }) => modelsStore.refreshBackend())
				.catch(() => undefined);
		this.loadGeneration += 1;
		this.selectionRevision += 1;
		const conversationName = name || `Chat ${new Date().toLocaleString()}`;
		const conversation = await DatabaseService.createConversation(conversationName);
		if (activation && !activation.isCurrent()) return conversation.id;

		if (this.pendingMcpServerOverrides.length > 0) {
			// Deep clone to plain objects (Svelte 5 $state uses Proxies which can't be cloned to IndexedDB)
			const plainOverrides = this.pendingMcpServerOverrides.map((o) => ({
				serverId: o.serverId,
				enabled: o.enabled
			}));
			conversation.mcpServerOverrides = plainOverrides;
			await DatabaseService.updateConversation(conversation.id, {
				mcpServerOverrides: plainOverrides
			});
			if (activation && !activation.isCurrent()) return conversation.id;
			this.pendingMcpServerOverrides = [];
		}

		if (activation && !activation.isCurrent()) return conversation.id;
		this.conversations = sortConversationsForSidebar([conversation, ...this.conversations]);
		this.activeConversation = conversation;
		this.activeMessages = [];
		this.composerBranchId = null;
		this.publishEntry(conversation.id, 'created');
		activation?.onActivated(conversation.id);

		await goto(`#/chat/${conversation.id}`);

		return conversation.id;
	}

	/**
	 * Loads a specific conversation and its messages
	 * @param convId - The conversation ID to load
	 * @returns True if conversation was loaded successfully
	 */
	async loadConversation(convId: string): Promise<boolean> {
		this.selectionRevision += 1;
		const generation = ++this.loadGeneration;
		const isLatestRead = this.beginProjectionRead(convId);
		const selection = this.captureBranchSelection(convId);
		try {
			while (generation === this.loadGeneration && isLatestRead()) {
				const revision = this.publicationRevision(convId);
				const graphRevision = this.graphRevision(convId);
				const { conversation, messages } = await DatabaseService.getConversationSnapshot(convId);
				if (generation !== this.loadGeneration) return false;
				if (!selection.isCurrent()) return this.activeConversation?.id === convId;
				if (!isLatestRead()) return this.activeConversation?.id === convId;
				if (!conversation) return false;
				// Retry only this requested read, never subscribe/reload per token.
				if (graphRevision !== this.graphRevision(convId)) continue;
				const visible = conversation.currNode
					? (filterByLeafNodeId(messages, conversation.currNode, false) as DatabaseMessage[])
					: messages.filter((message) => message.type !== 'root');
				if (this.hasUnprojectedPublication(visible, revision)) continue;
				this.discardFormDrafts(
					new Set([convId]),
					new Set(
						messages.flatMap((message) =>
							message.interactiveForm ? [message.interactiveForm.id] : []
						)
					)
				);
				const projection = this.restoreProjection(visible, revision);
				this.pendingMcpServerOverrides = [];
				this.activeConversation = conversation;
				this.activeMessages = projection;
				this.composerBranchId = conversation.currNode || null;
				this.publishEntry(convId, 'restored');
				this.messagePublished(convId);
				return true;
			}
			return false;
		} catch (error) {
			console.error('Failed to load conversation:', error);
			return false;
		}
	}

	/**
	 * Clears the active conversation and messages.
	 */
	clearActiveConversation(): void {
		this.selectionRevision += 1;
		this.loadGeneration += 1;
		this.activeConversation = null;
		this.activeMessages = [];
		this.composerBranchId = null;
		this.entry = null;
		// reload defaults so new chats inherit persisted state
		this.pendingMcpServerOverrides = ConversationsStore.loadMcpDefaults();
	}

	/**
	 * Deletes a conversation and all its messages
	 * @param convId - The conversation ID to delete
	 */
	async deleteConversation(convId: string, options?: { deleteWithForks?: boolean }): Promise<void> {
		try {
			await DatabaseService.deleteConversation(convId, options);

			if (options?.deleteWithForks) {
				// Collect all descendants recursively
				const idsToRemove = new SvelteSet([convId]);
				const queue = [convId];
				while (queue.length > 0) {
					const parentId = queue.pop()!;
					for (const c of this.conversations) {
						if (c.forkedFromConversationId === parentId && !idsToRemove.has(c.id)) {
							idsToRemove.add(c.id);
							queue.push(c.id);
						}
					}
				}
				this.conversations = this.conversations.filter((c) => !idsToRemove.has(c.id));
				this.discardFormDrafts(idsToRemove);

				if (this.activeConversation && idsToRemove.has(this.activeConversation.id)) {
					this.clearActiveConversation();
					await goto(`?new_chat=true#/`);
				}
			} else {
				// Reparent direct children to deleted conv's parent (or promote to top-level)
				const deletedConv = this.conversations.find((c) => c.id === convId);
				this.discardFormDrafts(new Set([convId]));
				const newParent = deletedConv?.forkedFromConversationId;
				this.conversations = this.conversations
					.filter((c) => c.id !== convId)
					.map((c) =>
						c.forkedFromConversationId === convId
							? { ...c, forkedFromConversationId: newParent }
							: c
					);

				if (this.activeConversation?.id === convId) {
					this.clearActiveConversation();
					await goto(`?new_chat=true#/`);
				}
			}
		} catch (error) {
			console.error('Failed to delete conversation:', error);
		}
	}

	/**
	 * Deletes selected conversations and their messages.
	 * @param convIds - Conversation IDs to delete
	 * @returns Counts for deleted conversations and pinned conversations that were skipped
	 */
	async deleteConversations(convIds: string[]): Promise<BulkConversationDeleteResult> {
		try {
			const result = await DatabaseService.deleteConversations(convIds);
			this.discardFormDrafts(new Set(result.deletedIds));
			const activeConversationWasDeleted = Boolean(
				this.activeConversation && result.deletedIds.includes(this.activeConversation.id)
			);

			await this.loadConversations();

			if (activeConversationWasDeleted) {
				this.clearActiveConversation();
				await goto(`?new_chat=true#/`);
			} else if (this.activeConversation) {
				const refreshedActiveConversation = this.conversations.find(
					(conversation) => conversation.id === this.activeConversation?.id
				);
				if (refreshedActiveConversation) this.activeConversation = refreshedActiveConversation;
			}

			return {
				deletedCount: result.deletedIds.length,
				skippedPinnedCount: result.skippedPinnedIds.length
			};
		} catch (error) {
			console.error('Failed to delete selected conversations:', error);
			throw error;
		}
	}

	/**
	 * Deletes all conversations and their messages
	 */
	async deleteAll(options: { showToast?: boolean } = {}): Promise<number> {
		const showToast = options.showToast ?? true;

		try {
			const allConversations = await DatabaseService.getAllConversations();
			const result = await this.deleteConversations(
				allConversations.map((conversation) => conversation.id)
			);

			if (showToast) {
				toast.success(
					result.deletedCount === 1
						? t('sidebar.deletedAllConversation').replace('{count}', String(result.deletedCount))
						: t('sidebar.deletedAllConversations').replace('{count}', String(result.deletedCount))
				);
			}

			return result.deletedCount;
		} catch (error) {
			console.error('Failed to delete all conversations:', error);
			if (showToast) {
				toast.error(t('sidebar.failedToDeleteConversations'));
			}
			throw error;
		}
	}

	/**
	 *
	 *
	 * Message Management
	 *
	 *
	 */

	/**
	 * Refreshes the projection, publishing an entry only for explicit branch navigation.
	 */
	async refreshActiveMessages(
		convId = this.activeConversation?.id,
		entryOrigin?: 'branch'
	): Promise<void> {
		if (!convId || this.activeConversation?.id !== convId) return;
		const generation = this.loadGeneration;
		const selection = this.captureBranchSelection(convId);
		const isLatestRead = this.beginProjectionRead(convId);
		while (generation === this.loadGeneration && selection.isCurrent() && isLatestRead()) {
			const revision = this.publicationRevision(convId);
			const graphRevision = this.graphRevision(convId);
			const { conversation, messages } = await DatabaseService.getConversationSnapshot(convId);
			if (
				generation !== this.loadGeneration ||
				!selection.isCurrent() ||
				!isLatestRead() ||
				this.activeConversation?.id !== convId ||
				!conversation
			)
				return;
			if (graphRevision !== this.graphRevision(convId)) continue;
			const path = conversation.currNode
				? (filterByLeafNodeId(messages, conversation.currNode, false) as DatabaseMessage[])
				: messages.filter((message) => message.type !== 'root');
			if (this.hasUnprojectedPublication(path, revision)) continue;
			this.discardFormDrafts(
				new Set([convId]),
				new Set(
					messages.flatMap((message) =>
						message.interactiveForm ? [message.interactiveForm.id] : []
					)
				)
			);
			this.activeMessages = this.restoreProjection(path, revision);
			if (entryOrigin) this.publishEntry(convId, entryOrigin);
			this.activeConversation = {
				...this.activeConversation,
				currNode: conversation.currNode,
				lastModified: Math.max(this.activeConversation.lastModified, conversation.lastModified)
			};
			this.conversations = this.conversations.map((candidate) =>
				candidate.id === convId
					? {
							...candidate,
							currNode: conversation.currNode,
							lastModified: Math.max(candidate.lastModified, conversation.lastModified)
						}
					: candidate
			);
			this.messagePublished(convId);
			return;
		}
	}

	/** Project DatabaseService's conditional removal, without selecting another branch. */
	removeCommittedEmptyAssistant(
		assistant: DatabaseMessage,
		removed: { parentId: string; lastModified: number }
	): void {
		this.messagePublished(assistant.convId);
		const repair = (conversation: DatabaseConversation): DatabaseConversation => ({
			...conversation,
			currNode: conversation.currNode === assistant.id ? removed.parentId : conversation.currNode,
			lastModified: Math.max(conversation.lastModified, removed.lastModified)
		});
		if (this.activeConversation?.id === assistant.convId) {
			this.activeMessages = this.activeMessages
				.filter((message) => message.id !== assistant.id)
				.map((message) =>
					message.children.includes(assistant.id)
						? { ...message, children: message.children.filter((id: string) => id !== assistant.id) }
						: message
				);
			this.activeConversation = repair(this.activeConversation);
		}
		this.conversations = this.conversations.map((conversation) =>
			conversation.id === assistant.convId ? repair(conversation) : conversation
		);
	}

	/**
	 * Gets all messages for a specific conversation
	 * @param convId - The conversation ID
	 * @returns Array of messages
	 */
	async getConversationMessages(convId: string): Promise<DatabaseMessage[]> {
		return await DatabaseService.getConversationMessages(convId);
	}

	/**
	 *
	 *
	 * Title Management
	 *
	 *
	 */

	/** Guard automatic naming against a later explicit name update in this session. */
	getNameUpdateVersion(convId: string): number {
		return this.nameUpdateVersions.get(convId) ?? 0;
	}

	/**
	 * Updates the name of a conversation, optionally only if naming is still unchanged.
	 * @throws Persistence errors; in-memory names change only after the transaction commits.
	 */
	async updateConversationName(
		convId: string,
		name: string,
		expectedVersion?: number
	): Promise<void> {
		const version = this.getNameUpdateVersion(convId);
		if (expectedVersion !== undefined && version !== expectedVersion) return;
		// Invalidate pending automatic naming synchronously, including a manual
		// Save of the same name or a save whose persistence has not finished yet.
		this.nameUpdateVersions.set(convId, version + 1);
		try {
			await DatabaseService.updateConversation(convId, { name });

			const convIndex = this.conversations.findIndex((c) => c.id === convId);

			if (convIndex !== -1) {
				this.conversations[convIndex].name = name;
				this.conversations = [...this.conversations];
			}

			if (this.activeConversation?.id === convId) {
				this.activeConversation = { ...this.activeConversation, name };
			}
		} catch (error) {
			console.error('Failed to update conversation name:', error);
			throw error;
		}
	}

	/**
	 * Updates the pinned state of a conversation without changing lastModified.
	 * @param convId - The conversation ID to update
	 * @param pinned - Whether the conversation should be pinned
	 */
	async setConversationPinned(convId: string, pinned: boolean): Promise<void> {
		try {
			await DatabaseService.updateConversationPinned(convId, pinned);

			const convIndex = this.conversations.findIndex((c) => c.id === convId);

			if (convIndex !== -1) {
				this.conversations[convIndex] = {
					...this.conversations[convIndex],
					pinned: pinned ? true : undefined
				};
				this.conversations = sortConversationsForSidebar(this.conversations);
			}

			if (this.activeConversation?.id === convId) {
				this.activeConversation = {
					...this.activeConversation,
					pinned: pinned ? true : undefined
				};
			}
		} catch (error) {
			console.error('Failed to update conversation pin:', error);
			throw error;
		}
	}

	/** Updates multiple conversations' pinned state without changing lastModified. */
	async setConversationsPinned(convIds: string[], pinned: boolean): Promise<void> {
		const idSet = new SvelteSet(convIds);
		if (idSet.size === 0) return;

		try {
			await DatabaseService.updateConversationsPinned([...idSet], pinned);
			this.conversations = sortConversationsForSidebar(
				this.conversations.map((conversation) =>
					idSet.has(conversation.id)
						? { ...conversation, pinned: pinned ? true : undefined }
						: conversation
				)
			);

			if (this.activeConversation && idSet.has(this.activeConversation.id)) {
				this.activeConversation = {
					...this.activeConversation,
					pinned: pinned ? true : undefined
				};
			}
		} catch (error) {
			console.error('Failed to update conversation pins:', error);
			throw error;
		}
	}

	/**
	 * Updates conversation title with optional confirmation dialog based on settings
	 * @param convId - The conversation ID to update
	 * @param newTitle - The new title content
	 * @returns True if title was updated, false if cancelled
	 * @throws Persistence/confirmation errors (not a user cancellation).
	 */
	async updateConversationTitleWithConfirmation(
		convId: string,
		newTitle: string
	): Promise<boolean> {
		try {
			const currentConfig = config();

			if (currentConfig.askForTitleConfirmation && this.titleUpdateConfirmationCallback) {
				const conversation = await DatabaseService.getConversation(convId);
				if (!conversation) throw new Error(`Conversation ${convId} not found`);

				const shouldUpdate = await this.titleUpdateConfirmationCallback(
					conversation.name,
					newTitle
				);
				if (!shouldUpdate) return false;
			}

			await this.updateConversationName(convId, newTitle);
			return true;
		} catch (error) {
			console.error('Failed to update conversation title with confirmation:', error);
			throw error;
		}
	}

	/**
	 * Updates conversation lastModified timestamp and moves it to top of list
	 */
	async updateConversationTimestamp(): Promise<void> {
		if (!this.activeConversation) return;
		const activeId = this.activeConversation.id;
		await DatabaseService.updateConversation(activeId, {});
		await this.refreshConversationTimestamp(activeId);
	}

	/** Refreshes the in-memory timestamp after a DatabaseService domain mutation. */
	async refreshConversationTimestamp(convId = this.activeConversation?.id): Promise<void> {
		if (!convId) return;
		const persisted = await DatabaseService.getConversation(convId);
		if (!persisted) return;

		const chatIndex = this.conversations.findIndex((c) => c.id === convId);

		if (chatIndex !== -1) {
			this.conversations[chatIndex].lastModified = persisted.lastModified;
			this.conversations = sortConversationsForSidebar(this.conversations);
		}
		if (this.activeConversation?.id === convId) {
			this.activeConversation = {
				...this.activeConversation,
				lastModified: persisted.lastModified
			};
		}
	}

	/**
	 * Updates the current node of the active conversation
	 * @param nodeId - The new current node ID
	 */
	async updateCurrentNode(nodeId: string): Promise<void> {
		if (!this.activeConversation) return;
		await this.updateConversationCurrentNode(this.activeConversation.id, nodeId, 'branch');
	}

	/** Persists a branch selection for its owner, independently of the current view. */
	async updateConversationCurrentNode(
		convId: string,
		nodeId: string,
		entryOrigin?: 'branch'
	): Promise<void> {
		this.invalidateBranchSelection(convId);
		const inView = this.activeConversation?.id === convId;
		if (inView) this.selectionRevision += 1;
		const generation = this.loadGeneration;
		const selection = this.captureBranchSelection(convId);
		await this.persistBranchSelection(
			convId,
			nodeId,
			() => selection.isCurrent() && (!inView || generation === this.loadGeneration),
			entryOrigin
		);
	}

	private async persistBranchSelection(
		convId: string,
		nodeId: string,
		isCurrent: () => boolean,
		entryOrigin?: 'branch'
	): Promise<void> {
		this.messagePublished(convId);
		if (!(await DatabaseService.selectCurrentNode(convId, nodeId, isCurrent)) || !isCurrent())
			return;
		this.messagePublished(convId);
		this.conversations = this.conversations.map((conversation) =>
			conversation.id === convId ? { ...conversation, currNode: nodeId } : conversation
		);
		await this.refreshActiveMessages(convId, entryOrigin);
	}

	/**
	 *
	 *
	 * Branch Navigation
	 *
	 *
	 */

	/**
	 * Navigates to a specific sibling branch by updating currNode and refreshing messages.
	 * @param siblingId - The sibling message ID to navigate to
	 */
	async navigateToSibling(siblingId: string): Promise<void> {
		const convId = this.activeConversation?.id;
		if (!convId) return;
		this.selectionRevision += 1;
		this.invalidateBranchSelection(convId);
		this.messagePublished(convId);
		const generation = this.loadGeneration;
		const selection = this.captureBranchSelection(convId);
		const isCurrent = () =>
			selection.isCurrent() &&
			generation === this.loadGeneration &&
			this.activeConversation?.id === convId;

		const allMessages = await DatabaseService.getConversationMessages(convId);
		if (!isCurrent()) return;
		const rootMessage = allMessages.find((m) => m.type === 'root' && m.parent === null);
		const currentFirstUserMessage = this.activeMessages.find(
			(m) => m.role === MessageRole.USER && m.parent === rootMessage?.id
		);

		const currentLeafNodeId = findLeafNode(allMessages, siblingId);

		await this.persistBranchSelection(convId, currentLeafNodeId, isCurrent, 'branch');
		if (!isCurrent()) return;
		this.composerBranchId = currentLeafNodeId;

		if (rootMessage && this.activeMessages.length > 0) {
			const newFirstUserMessage = this.activeMessages.find(
				(m) => m.role === MessageRole.USER && m.parent === rootMessage.id
			);

			if (
				newFirstUserMessage &&
				newFirstUserMessage.content.trim() &&
				(!currentFirstUserMessage ||
					newFirstUserMessage.id !== currentFirstUserMessage.id ||
					newFirstUserMessage.content.trim() !== currentFirstUserMessage.content.trim())
			) {
				await this.updateConversationTitleWithConfirmation(
					convId,
					generateConversationTitle(
						newFirstUserMessage.content,
						Boolean(config().titleGenerationUseFirstLine)
					)
				).catch((error) => {
					// The branch has already changed; a title failure must not undo navigation.
					console.warn('Failed to update branch title:', error);
				});
			}
		}
	}

	/**
	 *
	 *
	 * MCP Server Overrides
	 *
	 *
	 */

	/**
	 * Gets MCP server override for a specific server in the active conversation.
	 * Falls back to pending overrides if no active conversation exists.
	 * @param serverId - The server ID to check
	 * @returns The override if set, undefined if using global setting
	 */
	getMcpServerOverride(serverId: string): McpServerOverride | undefined {
		if (this.activeConversation) {
			return this.activeConversation.mcpServerOverrides?.find(
				(o: McpServerOverride) => o.serverId === serverId
			);
		}
		return this.pendingMcpServerOverrides.find((o) => o.serverId === serverId);
	}

	/**
	 * Get all MCP server overrides for the current conversation.
	 * Returns pending overrides if no active conversation.
	 */
	getAllMcpServerOverrides(): McpServerOverride[] {
		if (this.activeConversation?.mcpServerOverrides) {
			return this.activeConversation.mcpServerOverrides;
		}
		return this.pendingMcpServerOverrides;
	}

	/**
	 * Checks if an MCP server is enabled for the active conversation.
	 * @param serverId - The server ID to check
	 * @returns True if server is enabled for this conversation
	 */
	isMcpServerEnabledForChat(serverId: string): boolean {
		const override = this.getMcpServerOverride(serverId);
		return override?.enabled ?? false;
	}

	/**
	 * Sets or removes MCP server override for the active conversation.
	 * If no conversation exists, stores as pending override.
	 * @param serverId - The server ID to override
	 * @param enabled - The enabled state, or undefined to remove override
	 */
	async setMcpServerOverride(serverId: string, enabled: boolean | undefined): Promise<void> {
		if (!this.activeConversation) {
			this.setPendingMcpServerOverride(serverId, enabled);
			return;
		}

		// Clone to plain objects to avoid Proxy serialization issues with IndexedDB
		const currentOverrides = (this.activeConversation.mcpServerOverrides || []).map(
			(o: McpServerOverride) => ({
				serverId: o.serverId,
				enabled: o.enabled
			})
		);
		let newOverrides: McpServerOverride[];

		if (enabled === undefined) {
			newOverrides = currentOverrides.filter((o: McpServerOverride) => o.serverId !== serverId);
		} else {
			const existingIndex = currentOverrides.findIndex(
				(o: McpServerOverride) => o.serverId === serverId
			);
			if (existingIndex >= 0) {
				newOverrides = [...currentOverrides];
				newOverrides[existingIndex] = { serverId, enabled };
			} else {
				newOverrides = [...currentOverrides, { serverId, enabled }];
			}
		}

		await DatabaseService.updateConversation(this.activeConversation.id, {
			mcpServerOverrides: newOverrides.length > 0 ? newOverrides : undefined
		});

		this.activeConversation = {
			...this.activeConversation,
			mcpServerOverrides: newOverrides.length > 0 ? newOverrides : undefined
		};

		const convIndex = this.conversations.findIndex((c) => c.id === this.activeConversation!.id);
		if (convIndex !== -1) {
			this.conversations[convIndex].mcpServerOverrides =
				newOverrides.length > 0 ? newOverrides : undefined;
			this.conversations = [...this.conversations];
		}
	}

	/**
	 * Sets or removes a pending MCP server override (for new conversations).
	 */
	private setPendingMcpServerOverride(serverId: string, enabled: boolean | undefined): void {
		if (enabled === undefined) {
			this.pendingMcpServerOverrides = this.pendingMcpServerOverrides.filter(
				(o) => o.serverId !== serverId
			);
		} else {
			const existingIndex = this.pendingMcpServerOverrides.findIndex(
				(o) => o.serverId === serverId
			);
			if (existingIndex >= 0) {
				const newOverrides = [...this.pendingMcpServerOverrides];
				newOverrides[existingIndex] = { serverId, enabled };
				this.pendingMcpServerOverrides = newOverrides;
			} else {
				this.pendingMcpServerOverrides = [...this.pendingMcpServerOverrides, { serverId, enabled }];
			}
		}
		this.saveMcpDefaults();
	}

	/**
	 * Toggles MCP server enabled state for the active conversation.
	 * @param serverId - The server ID to toggle
	 */
	async toggleMcpServerForChat(serverId: string): Promise<void> {
		const currentEnabled = this.isMcpServerEnabledForChat(serverId);
		await this.setMcpServerOverride(serverId, !currentEnabled);
	}

	/**
	 * Removes MCP server override for the active conversation.
	 * @param serverId - The server ID to remove override for
	 */
	async removeMcpServerOverride(serverId: string): Promise<void> {
		await this.setMcpServerOverride(serverId, undefined);
	}

	/**
	 * Clears all pending MCP server overrides.
	 */
	clearPendingMcpServerOverrides(): void {
		this.pendingMcpServerOverrides = [];
		this.saveMcpDefaults();
	}

	/**
	 * Forks a conversation at a specific message, creating a new conversation
	 * containing messages from root up to the target message, then navigates to it.
	 *
	 * @param messageId - The message ID to fork at
	 * @param options - Fork options (name and whether to include attachments)
	 * @returns The new conversation ID, or null if fork failed
	 */
	async forkConversation(
		messageId: string,
		options: { name: string; includeAttachments: boolean }
	): Promise<string | null> {
		if (!this.activeConversation) return null;

		try {
			const newConv = await DatabaseService.forkConversation(
				this.activeConversation.id,
				messageId,
				options
			);

			this.conversations = [newConv, ...this.conversations];

			await goto(`#/chat/${newConv.id}`);

			toast.success(t('chat.conversationForked'));

			return newConv.id;
		} catch (error) {
			console.error('Failed to fork conversation:', error);
			toast.error(t('chat.failedToForkConversation'));

			return null;
		}
	}

	/**
	 *
	 *
	 * Import & Export
	 *
	 *
	 */

	/**
	 * Generates a sanitized filename for a conversation export
	 * @param conversation - The conversation metadata
	 * @param msgs - Optional array of messages belonging to the conversation
	 * @returns The generated filename string
	 */
	generateConversationFilename(
		conversation: { id?: string; name?: string },
		msgs?: DatabaseMessage[]
	): string {
		const conversationName = (conversation.name ?? '').trim().toLowerCase();

		const sanitizedName = conversationName
			.replace(NON_ALPHANUMERIC_REGEX, EXPORT_CONV_NONALNUM_REPLACEMENT)
			.replace(MULTIPLE_UNDERSCORE_REGEX, '_')
			.substring(0, EXPORT_CONV_NAME_SUFFIX_MAX_LENGTH);

		// If we have messages, use the timestamp of the newest message
		const referenceDate = msgs?.length
			? new Date(Math.max(...msgs.map((m) => m.timestamp)))
			: new Date();

		const iso = referenceDate.toISOString().slice(0, ISO_TIMESTAMP_SLICE_LENGTH);
		const formattedDate = iso
			.replace(ISO_DATE_TIME_SEPARATOR, ISO_DATE_TIME_SEPARATOR_REPLACEMENT)
			.replaceAll(ISO_TIME_SEPARATOR, ISO_TIME_SEPARATOR_REPLACEMENT);
		const trimmedConvId = conversation.id?.slice(0, EXPORT_CONV_ID_TRIM_LENGTH) ?? '';
		return `${formattedDate}_conv_${trimmedConvId}_${sanitizedName}.json`;
	}

	/**
	 * Triggers a browser download of the provided exported conversation data
	 * @param data - The exported conversation payload (either a single conversation or array of them)
	 * @param filename - Filename; if omitted, a deterministic name is generated
	 */
	downloadConversationFile(data: ExportedConversations, filename?: string): void {
		const conversations = Array.isArray(data) ? data : [data];
		// Choose the first conversation or message
		const conversation =
			'conv' in data ? data.conv : Array.isArray(data) ? data[0]?.conv : undefined;
		const msgs =
			'messages' in data ? data.messages : Array.isArray(data) ? data[0]?.messages : undefined;

		if (!conversation) {
			console.error('Invalid data: missing conversation');
			return;
		}

		const downloadFilename = filename ?? this.generateConversationFilename(conversation, msgs);

		const blob = new Blob(
			[
				JSON.stringify(
					createConversationExportEnvelope(conversations, packageJson.version),
					null,
					2
				)
			],
			{ type: 'application/json' }
		);
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = downloadFilename;
		document.body.appendChild(a);
		a.click();
		document.body.removeChild(a);
		URL.revokeObjectURL(url);
	}

	/**
	 * Downloads a conversation as JSON file.
	 * @param convId - The conversation ID to download
	 */
	async downloadConversation(convId: string): Promise<void> {
		const conversation = await DatabaseService.getConversation(convId);
		if (!conversation) return;
		const messages = await DatabaseService.getConversationMessages(convId);

		this.downloadConversationFile({ conv: conversation, messages });
	}

	/** Downloads selected conversations in one aggregate JSON file. */
	async downloadConversations(convIds: string[]): Promise<number> {
		const uniqueIds = [...new Set(convIds)];
		const exportedConversations = (
			await Promise.all(
				uniqueIds.map(async (id) => {
					const conversation = await DatabaseService.getConversation(id);
					if (!conversation) return null;

					return {
						conv: conversation,
						messages: await DatabaseService.getConversationMessages(id)
					};
				})
			)
		).filter((item): item is ExportedConversation => item !== null);

		if (exportedConversations.length === 0) return 0;

		this.downloadConversationFile(
			exportedConversations,
			`${new Date().toISOString().split(ISO_DATE_TIME_SEPARATOR)[0]}_conversations.json`
		);
		return exportedConversations.length;
	}

	/**
	 * Imports conversations from a JSON file
	 * Opens file picker and processes the selected file
	 * @returns The list of imported conversations
	 */
	async importConversations(): Promise<DatabaseConversation[]> {
		return new Promise((resolve, reject) => {
			const input = document.createElement('input');
			input.type = 'file';
			input.accept = '.json';

			input.onchange = async (e) => {
				const file = (e.target as HTMLInputElement)?.files?.[0];

				if (!file) {
					reject(new Error('No file selected'));
					return;
				}

				try {
					const text = await file.text();
					const importedData = parseConversationImport(JSON.parse(text));

					const result = await DatabaseService.importConversations(importedData);
					toast.success(
						formatPluralizedTranslation('settings.importExport.importSummary', result.imported, {
							skipped: result.skipped
						})
					);

					await this.loadConversations();

					const importedConversations = (
						Array.isArray(importedData) ? importedData : [importedData]
					).map((item) => item.conv);

					resolve(importedConversations);
				} catch (err: unknown) {
					const message = err instanceof Error ? err.message : t('common.unknownError');
					console.error('Failed to import conversations:', err);
					toast.error(t('settings.importExport.failedToImportConversations'), {
						description: message
					});
					reject(new Error(`Import failed: ${message}`));
				}
			};

			input.click();
		});
	}

	/**
	 * Imports conversations from provided data (without file picker)
	 * @param data - Array of conversation data with messages
	 * @returns Import result with counts
	 */
	async importConversationsData(
		data: ExportedConversations | ConversationExportEnvelope
	): Promise<{ imported: number; skipped: number }> {
		const result = await DatabaseService.importConversations(parseConversationImport(data));
		await this.loadConversations();
		return result;
	}
}

export const conversationsStore = new ConversationsStore();

// Auto-initialize in browser
if (browser) {
	conversationsStore.init();
}

export const conversations = () => conversationsStore.conversations;
export const activeConversation = () => conversationsStore.activeConversation;
export const activeMessages = () => conversationsStore.activeMessages;
export const isConversationsInitialized = () => conversationsStore.isInitialized;

/**
 * Builds a flat tree of conversations with depth levels for nested forks.
 * Accepts a pre-filtered list so search filtering stays in the component.
 */
export function buildConversationTree(convs: DatabaseConversation[]): ConversationTreeItem[] {
	const childrenByParent = new SvelteMap<string, DatabaseConversation[]>();
	const forkIds = new SvelteSet<string>();

	for (const conv of convs) {
		if (conv.forkedFromConversationId) {
			forkIds.add(conv.id);

			const siblings = childrenByParent.get(conv.forkedFromConversationId) || [];

			siblings.push(conv);
			childrenByParent.set(conv.forkedFromConversationId, siblings);
		}
	}

	const result: ConversationTreeItem[] = [];
	const visited = new SvelteSet<string>();

	function walk(conv: DatabaseConversation, depth: number) {
		if (visited.has(conv.id)) return;

		visited.add(conv.id);
		result.push({ conversation: conv, depth });

		const children = childrenByParent.get(conv.id);
		if (children) {
			children.sort(compareConversationsForSidebar);

			for (const child of children) {
				walk(child, depth + 1);
			}
		}
	}

	const orderedConversations = sortConversationsForSidebar(convs);
	const pinnedConversations = orderedConversations.filter((conversation) => conversation.pinned);
	for (const conversation of pinnedConversations) {
		walk(conversation, conversation.forkedFromConversationId ? 1 : 0);
	}

	const roots = orderedConversations.filter((c) => !forkIds.has(c.id));
	for (const root of roots) {
		walk(root, 0);
	}

	for (const conv of orderedConversations) {
		if (!visited.has(conv.id)) {
			walk(conv, conv.forkedFromConversationId ? 1 : 0);
		}
	}

	return result;
}
