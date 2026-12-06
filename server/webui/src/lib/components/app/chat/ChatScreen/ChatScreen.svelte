<script lang="ts">
	import { afterNavigate } from '$app/navigation';
	import { t } from '$lib/i18n';
	import ChatScreenForm from '$lib/components/app/chat/ChatScreen/ChatScreenForm.svelte';
	import ChatMessages from '$lib/components/app/chat/ChatMessages/ChatMessages.svelte';
	import ChatScreenProcessingInfo from '$lib/components/app/chat/ChatScreen/ChatScreenProcessingInfo.svelte';
	import DialogChatError from '$lib/components/app/dialogs/DialogChatError.svelte';
	import ServerLoadingSplash from '$lib/components/app/connection/ServerLoadingSplash.svelte';
	import DialogConfirmation from '$lib/components/app/dialogs/DialogConfirmation.svelte';
	import ProviderConnectionNotice from '$lib/components/app/connection/ProviderConnectionNotice.svelte';
	import * as AlertDialog from '$lib/components/ui/alert-dialog';
	import ScrollportScrollbar from '$lib/components/ui/scrollbar/ScrollportScrollbar.svelte';
	import { KeyboardKey } from '$lib/enums';
	import { createAutoScrollController } from '$lib/hooks/use-auto-scroll.svelte';
	import {
		chatStore,
		errorDialog,
		isLoading,
		isChatStreaming,
		isEditing,
		getAddFilesHandler
	} from '$lib/stores/chat.svelte';
	import {
		conversationsStore,
		activeMessages,
		activeConversation
	} from '$lib/stores/conversations.svelte';
	import { config } from '$lib/stores/settings.svelte';
	import { serverLoading, serverStore, isRouterMode } from '$lib/stores/backend.svelte';
	import { providerConnectionDisconnected } from '$lib/stores/provider-connection.svelte';
	import { modelsStore, modelOptions, selectedModelId } from '$lib/stores/models.svelte';
	import { isFileTypeSupported, filterFilesByModalities } from '$lib/utils';
	import { parseFilesToMessageExtras, processFilesToChatUploaded } from '$lib/utils/browser-only';
	import { ErrorDialogType } from '$lib/enums';
	import { onMount, untrack } from 'svelte';
	import { ConversationEntry, setConversationEntry } from '$lib/motion/conversation-entry.svelte';
	import { policyTransitions } from '$lib/motion/transitions';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	const motionPolicy = getMotionPolicy();
	const { fade } = policyTransitions(motionPolicy);
	import { Trash2 } from '@lucide/svelte';
	import ChatScreenDragOverlay from './ChatScreenDragOverlay.svelte';
	import type { ChatSendAdmission } from '$lib/types/chat';

	let { showCenteredEmpty = false } = $props();

	let disableAutoScroll = $derived(Boolean(config().disableAutoScroll));
	let chatScrollContainer: HTMLDivElement | undefined = $state();
	const chatScrollId = $props.id();
	let dragCounter = $state(0);
	let isDragOver = $state(false);
	let showFileErrorDialog = $state(false);
	let composerDraft = $derived(chatStore.getComposerDraft());

	const autoScroll = createAutoScrollController({ isColumnReverse: true });
	const conversationEntry = new ConversationEntry(motionPolicy, autoScroll);
	setConversationEntry(conversationEntry);
	let conversationContent = $state<HTMLDivElement>();
	let conversationCurtain = $state<HTMLDivElement>();

	let fileErrorData = $state<{
		generallyUnsupported: File[];
		modalityUnsupported: File[];
		modalityReasons: Record<string, string>;
		supportedTypes: string[];
	}>({
		generallyUnsupported: [],
		modalityUnsupported: [],
		modalityReasons: {},
		supportedTypes: []
	});

	let showDeleteDialog = $state(false);

	let isEmpty = $derived(
		showCenteredEmpty && !activeConversation() && activeMessages().length === 0 && !isLoading()
	);

	let activeErrorDialog = $derived(errorDialog());
	let isServerLoading = $derived(serverLoading());
	let hasPropsError = $derived(providerConnectionDisconnected());

	let isCurrentConversationLoading = $derived(isLoading() || isChatStreaming());
	let isComposerBusy = $derived(isCurrentConversationLoading || chatStore.isSendPending());

	let isRouter = $derived(isRouterMode());

	let conversationModel = $derived(
		chatStore.getConversationModel(activeMessages() as DatabaseMessage[])
	);

	let activeModelId = $derived.by(() => {
		const options = modelOptions();

		if (!isRouter && !modelsStore.usesSelectableModelList) {
			return options.length > 0 ? options[0].model : null;
		}

		const selectedId = selectedModelId();
		if (selectedId) {
			const model = options.find((m) => m.id === selectedId);
			if (model) return model.model;
		}

		if (conversationModel) {
			const model = options.find((m) => m.model === conversationModel);
			if (model) return model.model;
		}

		return null;
	});

	let modelPropsVersion = $state(0);

	$effect(() => {
		if (activeModelId && modelsStore.supportsModelProps) {
			const cached = modelsStore.getModelProps(activeModelId);
			if (!cached) {
				modelsStore.fetchModelProps(activeModelId).then(() => {
					modelPropsVersion++;
				});
			}
		}
	});

	let hasAudioModality = $derived.by(() => {
		if (activeModelId) {
			void modelPropsVersion;
			return modelsStore.modelSupportsAudio(activeModelId);
		}

		return modelsStore.modelSupportsAudio('');
	});

	let hasVideoModality = $derived.by(() => {
		if (activeModelId) {
			void modelPropsVersion;

			return modelsStore.modelSupportsVideo(activeModelId);
		}

		return modelsStore.modelSupportsVideo('');
	});

	let hasVisionModality = $derived.by(() => {
		if (activeModelId) {
			void modelPropsVersion;

			return modelsStore.modelSupportsVision(activeModelId);
		}

		return modelsStore.modelSupportsVision('');
	});

	async function handleDeleteConfirm() {
		const conversation = activeConversation();

		if (conversation) {
			await conversationsStore.deleteConversation(conversation.id);
		}

		showDeleteDialog = false;
	}

	function handleDragEnter(event: DragEvent) {
		event.preventDefault();

		dragCounter++;

		if (event.dataTransfer?.types.includes('Files')) {
			isDragOver = true;
		}
	}

	function handleDragLeave(event: DragEvent) {
		event.preventDefault();

		dragCounter--;

		if (dragCounter === 0) {
			isDragOver = false;
		}
	}

	function handleErrorDialogOpenChange(open: boolean) {
		if (!open) {
			chatStore.dismissErrorDialog();
		}
	}

	function handleDragOver(event: DragEvent) {
		event.preventDefault();
	}

	function handleDrop(event: DragEvent) {
		event.preventDefault();

		isDragOver = false;
		dragCounter = 0;

		if (event.dataTransfer?.files) {
			const files = Array.from(event.dataTransfer.files);

			if (isEditing()) {
				const handler = getAddFilesHandler();

				if (handler) {
					handler(files);
					return;
				}
			}

			processFiles(files);
		}
	}

	function handleFileRemove(fileId: string) {
		composerDraft.files = composerDraft.files.filter((f) => f.id !== fileId);
	}

	function handleFileUpload(files: File[]) {
		processFiles(files);
	}

	function handleKeydown(event: KeyboardEvent) {
		const isCtrlOrCmd = event.ctrlKey || event.metaKey;

		if (
			isCtrlOrCmd &&
			event.shiftKey &&
			(event.key === KeyboardKey.D_LOWER || event.key === KeyboardKey.D_UPPER)
		) {
			event.preventDefault();
			if (activeConversation()) {
				showDeleteDialog = true;
			}
		}
	}

	async function handleSystemPromptAdd() {
		await chatStore.addSystemPrompt();
	}

	async function handleSendMessage(): Promise<ChatSendAdmission> {
		// The store reserves and captures context/model before conversion starts.
		const operation = chatStore.sendComposerDraft(async (files, model, signal) => {
			const result = await parseFilesToMessageExtras(files, model ?? undefined);
			if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
			if (result.emptyFiles.length) throw new Error(t('attachments.emptyFilesCannotBeProcessed'));
			if (result.failedFiles.length) throw new Error(t('attachments.fileUploadError'));
			return result.extras;
		}, activeModelId);
		autoScroll.enable();
		const result = await operation.admission;
		if (result.status === 'accepted' && activeConversation()?.id === result.conversationId)
			autoScroll.scrollToBottom();
		return result;
	}

	async function processFiles(files: File[]) {
		const model = activeModelId;
		const generallySupported: File[] = [];
		const generallyUnsupported: File[] = [];

		for (const file of files) {
			if (isFileTypeSupported(file.name, file.type)) {
				generallySupported.push(file);
			} else {
				generallyUnsupported.push(file);
			}
		}

		// Use model-specific capabilities for file validation
		const capabilities = {
			hasVision: hasVisionModality,
			hasAudio: hasAudioModality,
			hasVideo: hasVideoModality
		};
		const { supportedFiles, unsupportedFiles, modalityReasons } = filterFilesByModalities(
			generallySupported,
			capabilities
		);

		const allUnsupportedFiles = [...generallyUnsupported, ...unsupportedFiles];

		if (allUnsupportedFiles.length > 0) {
			const supportedTypes: string[] = ['text files', 'PDFs'];

			if (hasVisionModality) supportedTypes.push('images');
			if (hasAudioModality) supportedTypes.push('audio files');
			if (hasVideoModality) supportedTypes.push('video files');

			fileErrorData = {
				generallyUnsupported,
				modalityUnsupported: unsupportedFiles,
				modalityReasons,
				supportedTypes
			};
			showFileErrorDialog = true;
		}

		if (supportedFiles.length > 0) {
			await chatStore.prepareComposerFiles(supportedFiles, (files) =>
				processFilesToChatUploaded(files, model ?? undefined)
			);
		}
	}

	afterNavigate(() => {
		if (!disableAutoScroll) {
			autoScroll.enable();
		}
	});

	onMount(() => {
		autoScroll.startObserving();

		if (!disableAutoScroll) {
			autoScroll.enable();
		}
		return () => {
			conversationEntry.destroy();
			autoScroll.destroy();
		};
	});

	$effect.pre(() => {
		const entry = conversationsStore.entry;
		untrack(() => conversationEntry.begin(entry));
	});

	$effect(() => {
		autoScroll.setContainer(chatScrollContainer);
		conversationEntry.bind(chatScrollContainer, conversationContent, conversationCurtain);
	});

	$effect(() => {
		const entry = conversationsStore.entry;
		if (entry?.origin !== 'branch') untrack(() => autoScroll.reset(entry?.key));
	});

	$effect(() => {
		autoScroll.setDisabled(disableAutoScroll);
	});
</script>

{#if isDragOver}
	<ChatScreenDragOverlay />
{/if}

<svelte:window onkeydown={handleKeydown} />

{#if !isEmpty}
	<div class="llampart-scrollport" data-entry-phase={conversationEntry.phase}>
		<div
			bind:this={chatScrollContainer}
			id={chatScrollId}
			aria-label={t('chat.chatInterfaceWithFileDropZone')}
			class="llampart-chat-scroll-container flex h-full flex-col-reverse overflow-y-auto"
			data-scrollbar="overlay"
			ondragenter={handleDragEnter}
			ondragleave={handleDragLeave}
			ondragover={handleDragOver}
			ondrop={handleDrop}
			role="main"
		>
			<div class="flex flex-col">
				<div
					bind:this={conversationContent}
					inert={conversationEntry.phase === 'preparing'}
					aria-busy={conversationEntry.phase === 'preparing'}
				>
					<ChatMessages
						class="llampart-chat-messages-bottom-spacer"
						messages={activeMessages()}
						onUserAction={() => {
							autoScroll.enable();
							autoScroll.scrollToBottom();
						}}
					/>
				</div>

				<div
					class="pointer-events-none sticky right-0 bottom-4 left-0 z-20 mt-auto"
					in:fade={{ durationToken: 'screen-composer', profile: 'screenTransitions' }}
				>
					<!-- llampart-chat-composer-boundary-fade-owner -->
					<div
						class="llampart-composer-fade-curtain llampart-wallpaper-replica pointer-events-none fixed inset-x-0 bottom-0 z-10 overflow-hidden"
						aria-hidden="true"
					></div>

					<div class="relative z-20">
						<ChatScreenProcessingInfo />
					</div>

					{#if hasPropsError}
						<div class="llampart-chat-composer-width pointer-events-auto mx-auto mb-4 px-1">
							<ProviderConnectionNotice />
						</div>
					{/if}

					<div class="conversation-chat-form pointer-events-auto relative z-20 rounded-t-3xl">
						<ChatScreenForm
							disabled={hasPropsError || isEditing()}
							draft={composerDraft}
							isLoading={isComposerBusy}
							onFileRemove={handleFileRemove}
							onFileUpload={handleFileUpload}
							onSend={handleSendMessage}
							onStop={() => chatStore.stopGeneration()}
							onSystemPromptAdd={handleSystemPromptAdd}
						/>
					</div>
				</div>
			</div>
		</div>
		<div
			bind:this={conversationCurtain}
			class="llampart-conversation-curtain llampart-wallpaper-replica"
			hidden={conversationEntry.phase === 'idle'}
			aria-hidden="true"
		></div>
		<ScrollportScrollbar
			controller={autoScroll}
			resetKey={conversationsStore.entry?.key}
			controls={chatScrollId}
			label={t('chat.chatInterfaceWithFileDropZone')}
		/>
	</div>
{:else if isServerLoading}
	<!-- Server Loading State -->
	<ServerLoadingSplash />
{:else}
	<div
		aria-label={t('chat.welcomeScreenWithFileDropZone')}
		class="flex h-full items-center justify-center"
		ondragenter={handleDragEnter}
		ondragleave={handleDragLeave}
		ondragover={handleDragOver}
		ondrop={handleDrop}
		role="main"
	>
		<div class="llampart-welcome-frame llampart-empty-chat-form llampart-chat-composer-width px-4">
			<div
				class="mb-10 text-center"
				in:fade={{ durationToken: 'screen', profile: 'screenTransitions' }}
			>
				<h1
					class="llampart-empty-chat-title mb-2 text-2xl font-semibold tracking-tight md:text-3xl"
				>
					llampart
				</h1>

				<p class="llampart-empty-chat-subtitle text-muted-foreground md:text-lg">
					{serverStore.props?.modalities?.audio
						? t('home.recordAudioTypeMessageOrUploadFiles')
						: t('home.typeMessageOrUploadFiles')}
				</p>
			</div>

			{#if hasPropsError}
				<div class="mb-4">
					<ProviderConnectionNotice />
				</div>
			{/if}

			<div
				in:fade={{
					durationToken: 'screen-form',
					delayToken: hasPropsError ? undefined : 'screen-delay',
					profile: 'screenTransitions'
				}}
			>
				<ChatScreenForm
					disabled={hasPropsError}
					draft={composerDraft}
					isLoading={isComposerBusy}
					onFileRemove={handleFileRemove}
					onFileUpload={handleFileUpload}
					onSend={handleSendMessage}
					onStop={() => chatStore.stopGeneration()}
					onSystemPromptAdd={handleSystemPromptAdd}
				/>
			</div>
		</div>
	</div>
{/if}

<!-- File Upload Error Alert Dialog -->
<AlertDialog.Root bind:open={showFileErrorDialog}>
	<AlertDialog.Portal>
		<AlertDialog.Overlay />

		<AlertDialog.Content class="flex max-w-md flex-col">
			<AlertDialog.Header>
				<AlertDialog.Title>{t('attachments.fileUploadError')}</AlertDialog.Title>

				<AlertDialog.Description class="text-sm text-muted-foreground">
					{t('attachments.someFilesCannotBeUploadedWithCurrentModel')}
				</AlertDialog.Description>
			</AlertDialog.Header>

			<div class="!max-h-[50vh] min-h-0 flex-1 space-y-4 overflow-y-auto">
				{#if fileErrorData.generallyUnsupported.length > 0}
					<div class="space-y-2">
						<h4 class="text-sm font-medium text-destructive">
							{t('attachments.unsupportedFileTypes')}
						</h4>

						<div class="space-y-1">
							{#each fileErrorData.generallyUnsupported as file (file.name)}
								<div class="rounded-md bg-destructive/10 px-3 py-2">
									<p class="font-mono text-sm break-all text-destructive">
										{file.name}
									</p>

									<p class="mt-1 text-xs text-muted-foreground">
										{t('attachments.fileTypeNotSupported')}
									</p>
								</div>
							{/each}
						</div>
					</div>
				{/if}

				{#if fileErrorData.modalityUnsupported.length > 0}
					<div class="space-y-2">
						<div class="space-y-1">
							{#each fileErrorData.modalityUnsupported as file (file.name)}
								<div class="rounded-md bg-destructive/10 px-3 py-2">
									<p class="font-mono text-sm break-all text-destructive">
										{file.name}
									</p>

									<p class="mt-1 text-xs text-muted-foreground">
										{fileErrorData.modalityReasons[file.name] ||
											t('attachments.notSupportedByCurrentModel')}
									</p>
								</div>
							{/each}
						</div>
					</div>
				{/if}
			</div>

			<div class="rounded-md bg-muted/50 p-3">
				<h4 class="mb-2 text-sm font-medium">{t('attachments.thisModelSupports')}</h4>

				<p class="text-sm text-muted-foreground">
					{fileErrorData.supportedTypes.join(', ')}
				</p>
			</div>

			<AlertDialog.Footer>
				<AlertDialog.Action onclick={() => (showFileErrorDialog = false)}>
					{t('common.gotIt')}
				</AlertDialog.Action>
			</AlertDialog.Footer>
		</AlertDialog.Content>
	</AlertDialog.Portal>
</AlertDialog.Root>

<DialogConfirmation
	bind:open={showDeleteDialog}
	title={t('sidebar.deleteConversationTitle')}
	description={t('sidebar.deleteConversationDescription')}
	confirmText={t('common.delete')}
	cancelText={t('common.cancel')}
	variant="destructive"
	icon={Trash2}
	onConfirm={handleDeleteConfirm}
	onCancel={() => (showDeleteDialog = false)}
/>

<DialogChatError
	message={activeErrorDialog?.message ?? ''}
	contextInfo={activeErrorDialog?.contextInfo}
	onOpenChange={handleErrorDialogOpenChange}
	open={Boolean(activeErrorDialog)}
	type={activeErrorDialog?.type ?? ErrorDialogType.SERVER}
/>

<style>
	.llampart-conversation-curtain {
		position: absolute;
		inset: 0;
		z-index: 10;
		pointer-events: none;
		background-color: var(--background);
		clip-path: inset(0);
	}

	.llampart-chat-scroll-container {
		overscroll-behavior: contain;
	}

	.conversation-chat-form {
		position: relative;

		&::after {
			content: '';
			position: absolute;
			bottom: 0;
			z-index: -1;
			left: 0;
			right: 0;
			width: 100%;
			height: 2.375rem;
			background-color: var(--background);
		}
	}
</style>
