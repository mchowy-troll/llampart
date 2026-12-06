<script lang="ts">
	import ChatForm from '$lib/components/app/chat/ChatForm/ChatForm.svelte';
	import { composerFocus } from '$lib/motion/focus';
	import { toast } from 'svelte-sonner';
	import { t } from '$lib/i18n';
	import type {
		ChatComposerDraft,
		ChatSendAdmission,
		ChatSendRejectionReason
	} from '$lib/types/chat';

	interface Props {
		class?: string;
		disabled?: boolean;
		draft: ChatComposerDraft;
		isLoading?: boolean;
		onFileRemove?: (fileId: string) => void;
		onFileUpload?: (files: File[]) => void;
		onSend?: () => Promise<ChatSendAdmission>;
		onStop?: () => void;
		onSystemPromptAdd?: () => void;
	}

	let {
		class: className,
		disabled = false,
		draft,
		isLoading = false,
		onFileRemove,
		onFileUpload,
		onSend,
		onStop,
		onSystemPromptAdd
	}: Props = $props();

	let chatFormRef: ChatForm | undefined = $state(undefined);

	function handleSystemPromptClick() {
		onSystemPromptAdd?.();
	}

	let hasLoadingAttachments = $derived(draft.files.some((f) => f.isLoading));

	async function handleSubmit() {
		if (
			(!draft.message.trim() && draft.files.length === 0) ||
			disabled ||
			isLoading ||
			hasLoadingAttachments
		)
			return;

		if (!chatFormRef?.checkModelSelected()) return;

		try {
			const result = await onSend?.();
			if (result?.status === 'rejected' && result.reason !== 'cancelled') {
				showRejection(result.reason, result.error);
			}
		} catch (error) {
			// No optimistic clearing: even an unexpected pre-admission exception
			// leaves the draft with its original store owner.
			showRejection('preparation-failed', error instanceof Error ? error : undefined);
		}
	}

	/** The only presentation channel for sends rejected before admission. */
	function showRejection(reason: ChatSendRejectionReason, error?: Error) {
		// Fixed reasons carry only the store's technical default message.
		if (reason === 'busy') return toast.error(t('chat.sendRejectedBusy'));
		if (reason === 'context-changed') return toast.error(t('chat.sendRejectedContextChanged'));
		if (reason === 'invalid-input') return toast.error(t('chat.sendRejectedEmpty'));
		const title = t(
			reason === 'attachment-failed' ? 'attachments.fileUploadError' : 'chat.sendFailed'
		);
		const detail = error?.message;
		toast.error(title, { description: detail && detail !== title ? detail : undefined });
	}

	function handleFilesAdd(files: File[]) {
		onFileUpload?.(files);
	}

	function handleUploadedFileRemove(fileId: string) {
		onFileRemove?.(fileId);
	}
</script>

<div
	class="llampart-chat-composer-width relative mx-auto"
	use:composerFocus={{ identity: draft.id, busy: isLoading, disabled }}
>
	<ChatForm
		bind:this={chatFormRef}
		bind:value={draft.message}
		bind:uploadedFiles={draft.files}
		class={className}
		{disabled}
		{isLoading}
		showMcpPromptButton
		onFilesAdd={handleFilesAdd}
		{onStop}
		onSubmit={handleSubmit}
		onSystemPromptClick={handleSystemPromptClick}
		onUploadedFileRemove={handleUploadedFileRemove}
	/>
</div>
