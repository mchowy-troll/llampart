<script lang="ts">
	import { afterNavigate } from '$app/navigation';
	import ChatForm from '$lib/components/app/chat/ChatForm/ChatForm.svelte';
	import { onMount } from 'svelte';
	import { toast } from 'svelte-sonner';
	import type { ChatComposerDraft, ChatSendAdmission } from '$lib/types/chat';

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
	let previousIsLoading = $derived(isLoading);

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
			if (result?.status === 'accepted') {
				chatFormRef?.resetTextareaHeight();
			} else if (result?.status === 'rejected' && result.reason !== 'cancelled') {
				toast.error(result.error?.message ?? `Message not accepted: ${result.reason}`);
			}
		} catch (error) {
			// No optimistic clearing: even an unexpected pre-admission exception
			// leaves the draft with its original store owner.
			toast.error(error instanceof Error ? error.message : 'Message not accepted');
		}
	}

	function handleFilesAdd(files: File[]) {
		onFileUpload?.(files);
	}

	function handleUploadedFileRemove(fileId: string) {
		onFileRemove?.(fileId);
	}

	onMount(() => {
		setTimeout(() => chatFormRef?.focus(), 10);
	});

	afterNavigate(() => {
		setTimeout(() => chatFormRef?.focus(), 10);
	});

	$effect(() => {
		if (previousIsLoading && !isLoading) {
			setTimeout(() => chatFormRef?.focus(), 10);
		}

		previousIsLoading = isLoading;
	});
</script>

<div class="llampart-chat-composer-width relative mx-auto">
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
