<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { toast } from 'svelte-sonner';
	import { t } from '$lib/i18n';
	import { getChatActionsContext, setMessageEditContext } from '$lib/contexts';
	import { chatStore, pendingEditMessageId } from '$lib/stores/chat.svelte';
	import { SYSTEM_MESSAGE_PLACEHOLDER } from '$lib/constants';
	import { MessageRole, AttachmentType } from '$lib/enums';
	import ChatMessageAssistant from '$lib/components/app/chat/ChatMessages/ChatMessageAssistant.svelte';
	import ChatMessageUser from '$lib/components/app/chat/ChatMessages/ChatMessageUser.svelte';
	import ChatMessageSystem from '$lib/components/app/chat/ChatMessages/ChatMessageSystem.svelte';
	import ChatMessageMcpPrompt from '$lib/components/app/chat/ChatMessages/ChatMessageMcpPrompt.svelte';
	import { parseFilesToMessageExtras } from '$lib/utils/browser-only';
	import type { DatabaseMessageExtraMcpPrompt } from '$lib/types';
	import { setMessagePresentation } from '$lib/contexts/message-presentation.context';
	import { untrack } from 'svelte';

	interface Props {
		class?: string;
		message: DatabaseMessage;
		historical?: boolean;
		toolMessages?: DatabaseMessage[];
		isLastAssistantMessage?: boolean;
		siblingInfo?: ChatMessageSiblingInfo | null;
	}

	let {
		class: className = '',
		message,
		historical = false,
		toolMessages = [],
		isLastAssistantMessage = false,
		siblingInfo = null
	}: Props = $props();

	const chatActions = getChatActionsContext();
	setMessagePresentation({
		motionLedgers: new Map(),
		contentEntrances: new Set(),
		initialSources: untrack(
			() =>
				new Map(
					[message, ...toolMessages].map((item) => [
						item.id,
						{ content: item.content, reasoningContent: item.reasoningContent }
					])
				)
		),
		get historical() {
			return historical;
		}
	});

	let deletionInfo = $state<{
		totalCount: number;
		userMessages: number;
		assistantMessages: number;
		messageTypes: string[];
	} | null>(null);
	let editedContent = $derived(message.content);
	let editedExtras = $derived<DatabaseMessageExtra[]>(message.extra ? [...message.extra] : []);
	let editedUploadedFiles = $state<ChatUploadedFile[]>([]);
	let isEditing = $state(false);
	let isSaving = $state(false);
	let showDeleteDialog = $state(false);
	let shouldBranchAfterEdit = $state(false);
	let textareaElement: HTMLTextAreaElement | undefined = $state();

	let showSaveOnlyOption = $derived(message.role === MessageRole.USER);

	setMessageEditContext({
		get isEditing() {
			return isEditing;
		},
		get isSaving() {
			return isSaving;
		},
		get editedContent() {
			return editedContent;
		},
		get editedExtras() {
			return editedExtras;
		},
		get editedUploadedFiles() {
			return editedUploadedFiles;
		},
		get originalContent() {
			return message.content;
		},
		get originalExtras() {
			return message.extra || [];
		},
		get showSaveOnlyOption() {
			return showSaveOnlyOption;
		},
		setContent: (content: string) => {
			editedContent = content;
		},
		setExtras: (extras: DatabaseMessageExtra[]) => {
			editedExtras = extras;
		},
		setUploadedFiles: (files: ChatUploadedFile[]) => {
			editedUploadedFiles = files;
		},
		save: handleSaveEdit,
		saveOnly: handleSaveEditOnly,
		cancel: handleCancelEdit,
		startEdit: handleEdit
	});

	let mcpPromptExtra = $derived.by(() => {
		if (message.role !== MessageRole.USER) return null;
		if (message.content.trim()) return null;
		if (!message.extra || message.extra.length !== 1) return null;

		const extra = message.extra[0];

		if (extra.type === AttachmentType.MCP_PROMPT) {
			return extra as DatabaseMessageExtraMcpPrompt;
		}

		return null;
	});

	$effect(() => {
		const pendingId = pendingEditMessageId();

		if (pendingId && pendingId === message.id && !isEditing) {
			handleEdit();
			chatStore.clearPendingEditMessageId();
		}
	});

	async function handleCancelEdit() {
		if (isSaving) return;
		isEditing = false;

		// If canceling a new system message with placeholder content, remove it without deleting children
		if (message.role === MessageRole.SYSTEM) {
			const conversationDeleted = await chatStore.removeSystemPromptPlaceholder(message.id);

			if (conversationDeleted) {
				goto(resolve('/'));
			}

			return;
		}

		editedContent = message.content;
		editedExtras = message.extra ? [...message.extra] : [];
		editedUploadedFiles = [];
	}

	function handleCopy() {
		chatActions.copy(message, toolMessages);
	}

	function handleDownload() {
		chatActions.download(message, toolMessages);
	}

	async function handleConfirmDelete() {
		if (message.role === MessageRole.SYSTEM) {
			const conversationDeleted = await chatStore.removeSystemPromptPlaceholder(message.id);

			if (conversationDeleted) {
				goto(resolve('/'));
			}
		} else {
			chatActions.delete(message);
		}

		showDeleteDialog = false;
	}

	async function handleDelete() {
		deletionInfo = await chatStore.getDeletionInfo(message.id);
		showDeleteDialog = true;
	}

	function handleEdit() {
		isEditing = true;
		// Clear temporary placeholder content for system messages
		editedContent =
			message.role === MessageRole.SYSTEM && message.content === SYSTEM_MESSAGE_PLACEHOLDER
				? ''
				: message.content;
		textareaElement?.focus();
		editedExtras = message.extra ? [...message.extra] : [];
		editedUploadedFiles = [];

		setTimeout(() => {
			if (textareaElement) {
				textareaElement.focus();
				textareaElement.setSelectionRange(
					textareaElement.value.length,
					textareaElement.value.length
				);
			}
		}, 0);
	}

	function handleRegenerate(modelOverride?: string) {
		chatActions.regenerateWithBranching(message, modelOverride);
	}

	function handleForkConversation(options: { name: string; includeAttachments: boolean }) {
		chatActions.forkConversation(message, options);
	}

	function handleNavigateToSibling(siblingId: string) {
		chatActions.navigateToSibling(siblingId);
	}

	async function handleSaveEdit() {
		if (isSaving) return;
		if (message.role === MessageRole.SYSTEM) {
			const { convId, id: messageId } = message;
			const newContent = editedContent.trim();
			isSaving = true;
			try {
				// Keep the existing empty-content removal policy (also reachable with Enter).
				if (!newContent) {
					const conversationDeleted = await chatStore.removeSystemPromptPlaceholder(messageId);
					isEditing = false;
					if (conversationDeleted) {
						goto(resolve('/'));
					}
					return;
				}
				await chatStore.editSystemMessage(convId, messageId, newContent);
				isEditing = false;
			} catch (error) {
				toast.error(t('common.somethingWentWrong'), {
					description: error instanceof Error ? error.message : String(error)
				});
			} finally {
				isSaving = false;
			}
			return;
		} else if (message.role === MessageRole.USER) {
			const finalExtras = await getMergedExtras();
			if (!finalExtras) return;
			chatActions.editWithBranching(message, editedContent.trim(), finalExtras);
		} else {
			// For assistant messages, preserve exact content including trailing whitespace
			chatActions.editWithReplacement(message, editedContent, shouldBranchAfterEdit);
		}

		isEditing = false;
		shouldBranchAfterEdit = false;
		editedUploadedFiles = [];
	}

	async function handleSaveEditOnly() {
		if (message.role === MessageRole.USER) {
			// For user messages, trim to avoid accidental whitespace
			const finalExtras = await getMergedExtras();
			if (!finalExtras) return;
			chatActions.editUserMessagePreserveResponses(message, editedContent.trim(), finalExtras);
		}

		isEditing = false;
		editedUploadedFiles = [];
	}

	async function getMergedExtras(): Promise<DatabaseMessageExtra[] | null> {
		if (editedUploadedFiles.length === 0) {
			return editedExtras;
		}

		const plainFiles = $state.snapshot(editedUploadedFiles);
		try {
			const result = await parseFilesToMessageExtras(plainFiles);
			if (result.emptyFiles.length || result.failedFiles.length) {
				toast.error(t('attachments.fileUploadError'));
				return null;
			}
			return [...editedExtras, ...result.extras];
		} catch {
			toast.error(t('attachments.fileUploadError'));
			return null;
		}
	}

	function handleShowDeleteDialogChange(show: boolean) {
		showDeleteDialog = show;
	}
</script>

{#if message.role === MessageRole.SYSTEM}
	<ChatMessageSystem
		bind:textareaElement
		class={className}
		{deletionInfo}
		{message}
		onConfirmDelete={handleConfirmDelete}
		onCopy={handleCopy}
		onDelete={handleDelete}
		onEdit={handleEdit}
		onNavigateToSibling={handleNavigateToSibling}
		onShowDeleteDialogChange={handleShowDeleteDialogChange}
		{showDeleteDialog}
		{siblingInfo}
	/>
{:else if mcpPromptExtra}
	<ChatMessageMcpPrompt
		class={className}
		{deletionInfo}
		{message}
		mcpPrompt={mcpPromptExtra}
		onConfirmDelete={handleConfirmDelete}
		onCopy={handleCopy}
		onDelete={handleDelete}
		onEdit={handleEdit}
		onNavigateToSibling={handleNavigateToSibling}
		onShowDeleteDialogChange={handleShowDeleteDialogChange}
		{showDeleteDialog}
		{siblingInfo}
	/>
{:else if message.role === MessageRole.USER}
	<ChatMessageUser
		class={className}
		{deletionInfo}
		{message}
		onConfirmDelete={handleConfirmDelete}
		onCopy={handleCopy}
		onDelete={handleDelete}
		onEdit={handleEdit}
		onForkConversation={handleForkConversation}
		onNavigateToSibling={handleNavigateToSibling}
		onShowDeleteDialogChange={handleShowDeleteDialogChange}
		{showDeleteDialog}
		{siblingInfo}
	/>
{:else}
	<ChatMessageAssistant
		bind:textareaElement
		class={className}
		{deletionInfo}
		{isLastAssistantMessage}
		{message}
		{toolMessages}
		messageContent={message.content}
		onConfirmDelete={handleConfirmDelete}
		onCopy={handleCopy}
		onDownload={handleDownload}
		onDelete={handleDelete}
		onEdit={handleEdit}
		onForkConversation={handleForkConversation}
		onNavigateToSibling={handleNavigateToSibling}
		onRegenerate={handleRegenerate}
		onShowDeleteDialogChange={handleShowDeleteDialogChange}
		{showDeleteDialog}
		{siblingInfo}
	/>
{/if}
