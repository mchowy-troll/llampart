<script lang="ts">
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	const motionPolicy = getMotionPolicy();
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import {
		Download,
		ListChecks,
		Pencil,
		Pin,
		PinOff,
		Plus,
		Search,
		Settings,
		Trash2,
		X
	} from '@lucide/svelte';
	import { toast } from 'svelte-sonner';
	import { onDestroy } from 'svelte';
	import { ConversationRenameState } from './conversation-rename.svelte';
	import ChatSidebarConversationItem from '$lib/components/app/chat/ChatSidebar/ChatSidebarConversationItem.svelte';
	import DialogConfirmation from '$lib/components/app/dialogs/DialogConfirmation.svelte';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import { Button } from '$lib/components/ui/button';
	import Label from '$lib/components/ui/label/label.svelte';
	import ScrollArea from '$lib/components/ui/scroll-area/scroll-area.svelte';
	import * as Sidebar from '$lib/components/ui/sidebar';
	import * as Tooltip from '$lib/components/ui/tooltip';
	import Input from '$lib/components/ui/input/input.svelte';
	import {
		conversationsStore,
		conversations,
		buildConversationTree
	} from '$lib/stores/conversations.svelte';
	import { config, settingsStore } from '$lib/stores/settings.svelte';
	import { getPreviewText } from '$lib/utils';
	import { getChatSettingsDialogContext } from '$lib/contexts';
	import { getInterfaceLanguage, t } from '$lib/i18n';
	import { marqueeSelection } from '$lib/actions/marquee-selection';
	import { sidebarDrag, type SidebarDragMode } from '$lib/actions/sidebar-drag';
	import { sidebarColumns } from '$lib/actions/sidebar-columns';
	import { projectConversationSections } from '$lib/utils/conversation-sections';
	import {
		selectAllVisibleConversations,
		updateConversationSelection
	} from '$lib/utils/conversation-selection';

	const chatSettingsDialog = getChatSettingsDialogContext();
	const sidebar = Sidebar.useSidebar();

	type ConversationCountVariant = 'one' | 'few' | 'many';
	type CountTranslationKeys = {
		one: string;
		few?: string;
		many: string;
	};

	function getConversationCountVariant(count: number): ConversationCountVariant {
		const language = getInterfaceLanguage();

		if (language === 'pl') {
			const mod10 = count % 10;
			const mod100 = count % 100;

			if (count === 1) return 'one';
			if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return 'few';

			return 'many';
		}

		return count === 1 ? 'one' : 'many';
	}

	function formatCountTranslation(keys: CountTranslationKeys, count: number) {
		const variant = getConversationCountVariant(count);
		const key =
			variant === 'one' ? keys.one : variant === 'few' ? (keys.few ?? keys.many) : keys.many;

		return t(key).replace('{count}', String(count));
	}

	let currentChatId = $derived(page.params.id);
	let isSearchModeActive = $state(false);
	let isSelectionModeActive = $state(false);
	let searchQuery = $state('');
	let showDeleteDialog = $state(false);
	let showBulkDeleteDialog = $state(false);
	let deleteWithForks = $state(false);
	let selectedConversationIds = $state<string[]>([]);
	let selectionAnchorId = $state<string | null>(null);
	let bulkDeleteTargetIds = $state<string[]>([]);
	let selectedConversation = $state<DatabaseConversation | null>(null);
	const rename = new ConversationRenameState();
	onDestroy(() => rename.reset());
	let renameInput = $state<HTMLInputElement | null>(null);
	$effect(() => {
		if (rename.hasError && !rename.pending) renameInput?.focus();
	});
	let sidebarSearchInput: HTMLInputElement | null = $state(null);
	let sidebarContent: HTMLDivElement;
	let isCompactSidebar = $derived(Boolean(config().compactSidebar));

	function getSidebarDragMode(): 'compact' | 'wide' {
		const grid = sidebarContent.querySelector('.llampart-conversation-grid-menu');
		return isCompactSidebar ||
			!grid ||
			getComputedStyle(grid).gridTemplateColumns.split(' ').length < 2
			? 'compact'
			: 'wide';
	}

	function changeSidebarDragMode(mode: SidebarDragMode) {
		const compactSidebar = mode === 'compact';
		if (Boolean(config().compactSidebar) === compactSidebar) return true;
		try {
			settingsStore.updateConfig('compactSidebar', compactSidebar);
			return true;
		} catch (error) {
			console.error('Failed to update sidebar mode:', error);
			toast.error(t('settings.storageSaveError'));
			return false;
		}
	}
	let selectedConversationNamePreview = $derived.by(() =>
		selectedConversation ? getPreviewText(selectedConversation.name) : ''
	);

	let hasSelectedConversations = $derived(selectedConversationIds.length > 0);
	let bulkDeleteTargetCount = $derived(bulkDeleteTargetIds.length);
	let bulkDeletePinnedCount = $derived.by(() => {
		const targetIds = new Set(bulkDeleteTargetIds);
		return conversations().filter(
			(conversation) => targetIds.has(conversation.id) && conversation.pinned
		).length;
	});
	let bulkDeleteDialogTitle = $derived.by(() =>
		bulkDeleteTargetCount === 1
			? t('sidebar.deleteSelectedConversationTitle')
			: t('sidebar.deleteSelectedConversationsTitle')
	);
	let bulkDeleteDialogDescription = $derived.by(() => {
		const description = formatCountTranslation(
			{
				one: 'sidebar.deleteSelectedConversationDescriptionOne',
				few: 'sidebar.deleteSelectedConversationsDescriptionFew',
				many: 'sidebar.deleteSelectedConversationsDescriptionMany'
			},
			bulkDeleteTargetCount
		);

		return bulkDeletePinnedCount > 0
			? `${description} ${t('sidebar.pinnedConversationsWillBeSkipped').replace(
					'{count}',
					String(bulkDeletePinnedCount)
				)}`
			: description;
	});

	let filteredConversations = $derived.by(() => {
		if (searchQuery.trim().length > 0) {
			return conversations().filter((conversation: { name: string }) =>
				conversation.name.toLowerCase().includes(searchQuery.toLowerCase())
			);
		}

		return conversations();
	});

	let conversationTree = $derived(buildConversationTree(filteredConversations));
	let conversationSections = $derived(projectConversationSections(conversationTree));
	let visibleConversationIds = $derived(
		conversationSections.flatMap(({ items }) => items.map(({ conversation }) => conversation.id))
	);

	$effect(() => {
		const existingConversationIds = new Set(conversations().map((conversation) => conversation.id));
		const availableSelectedIds = selectedConversationIds.filter((id) =>
			existingConversationIds.has(id)
		);
		const availableTargetIds = bulkDeleteTargetIds.filter((id) => existingConversationIds.has(id));

		if (availableSelectedIds.length !== selectedConversationIds.length) {
			selectedConversationIds = availableSelectedIds;
		}

		if (availableTargetIds.length !== bulkDeleteTargetIds.length) {
			bulkDeleteTargetIds = availableTargetIds;
		}
	});

	let selectedConversationHasDescendants = $derived.by(() => {
		if (!selectedConversation) return false;

		const allConvs = conversations();
		const queue = [selectedConversation.id];

		while (queue.length > 0) {
			const parentId = queue.pop()!;

			for (const c of allConvs) {
				if (c.forkedFromConversationId === parentId) return true;
			}
		}

		return false;
	});

	async function handleEditConversation(id: string) {
		const conversation = conversations().find((conv) => conv.id === id);
		if (conversation) {
			rename.openFor(conversation);
		}
	}

	function setSelectedConversationChecked(id: string, checked: boolean, extendRange: boolean) {
		const result = updateConversationSelection(
			selectedConversationIds,
			visibleConversationIds,
			id,
			selectionAnchorId,
			checked,
			extendRange
		);

		selectedConversationIds = result.selectedIds;
		selectionAnchorId = result.anchorId;
	}

	async function handleConversationPinnedChange(id: string, pinned: boolean) {
		try {
			await conversationsStore.setConversationPinned(id, pinned);
		} catch (error) {
			console.error('Failed to update pinned conversation:', error);
			toast.error(t('common.unknownError'));
		}
	}

	function handleSearchModeDeactivate() {
		isSearchModeActive = false;
		searchQuery = '';
	}

	function activateSelectionMode() {
		isSelectionModeActive = true;
	}

	function deactivateSelectionMode() {
		isSelectionModeActive = false;
		selectedConversationIds = [];
		selectionAnchorId = null;
		bulkDeleteTargetIds = [];
	}

	function handleSelectAllVisible() {
		selectedConversationIds = selectAllVisibleConversations(
			selectedConversationIds,
			visibleConversationIds
		);
		selectionAnchorId = visibleConversationIds.at(-1) ?? null;
	}

	function handleClearSelection() {
		selectedConversationIds = [];
		selectionAnchorId = null;
	}

	async function handleBulkPinnedChange(pinned: boolean) {
		if (!hasSelectedConversations) return;

		try {
			await conversationsStore.setConversationsPinned(selectedConversationIds, pinned);
			toast.success(
				t('sidebar.bulkPinUpdated')
					.replace('{count}', String(selectedConversationIds.length))
					.replace('{action}', pinned ? t('sidebar.pinned') : t('sidebar.unpinned'))
			);
		} catch (error) {
			console.error('Failed to update selected conversation pins:', error);
			toast.error(t('common.unknownError'));
		}
	}

	async function handleBulkExport() {
		if (!hasSelectedConversations) return;

		try {
			const exportedCount = await conversationsStore.downloadConversations(selectedConversationIds);
			toast.success(
				t('sidebar.exportedSelectedConversations').replace('{count}', String(exportedCount))
			);
		} catch (error) {
			console.error('Failed to export selected conversations:', error);
			toast.error(t('sidebar.failedToExportConversations'));
		}
	}

	$effect(() => {
		if (isSearchModeActive) {
			sidebarSearchInput?.focus();
		}
	});

	// llampart-sidebar-search-hide-layout-trigger
	$effect(() => {
		if (typeof document === 'undefined') return;

		document.documentElement.classList.toggle('llampart-sidebar-search-active', isSearchModeActive);

		return () => {
			document.documentElement.classList.remove('llampart-sidebar-search-active');
		};
	});

	// llampart-compact-sidebar-layout-trigger
	$effect(() => {
		if (typeof document === 'undefined') return;

		document.documentElement.classList.toggle('llampart-compact-sidebar', isCompactSidebar);

		return () => {
			document.documentElement.classList.remove('llampart-compact-sidebar');
		};
	});

	function handleBulkDeleteClick() {
		if (!hasSelectedConversations) return;

		bulkDeleteTargetIds = [...selectedConversationIds];
		showBulkDeleteDialog = true;
	}

	async function handleConfirmBulkDelete() {
		const targetIds = [...bulkDeleteTargetIds];
		showBulkDeleteDialog = false;

		if (targetIds.length === 0) {
			return;
		}

		try {
			const result = await conversationsStore.deleteConversations(targetIds);
			const remainingIds = new Set(conversations().map((conversation) => conversation.id));
			selectedConversationIds = selectedConversationIds.filter((id) => remainingIds.has(id));
			selectionAnchorId = null;
			bulkDeleteTargetIds = [];
			const message = formatCountTranslation(
				{
					one: 'sidebar.deletedSelectedConversation',
					few: 'sidebar.deletedSelectedConversationsFew',
					many: 'sidebar.deletedSelectedConversations'
				},
				result.deletedCount
			);

			if (result.skippedPinnedCount > 0) {
				toast.info(message, {
					description: t('sidebar.skippedPinnedConversations').replace(
						'{count}',
						String(result.skippedPinnedCount)
					)
				});
			} else {
				toast.success(message);
				deactivateSelectionMode();
			}
		} catch (error) {
			console.error('Failed to delete conversations:', error);
			toast.error(t('sidebar.failedToDeleteConversations'), {
				description: error instanceof Error ? error.message : t('common.unknownError')
			});
		}
	}

	function handleConfirmDelete() {
		if (selectedConversation) {
			const convId = selectedConversation.id;
			const withForks = deleteWithForks;
			showDeleteDialog = false;

			setTimeout(async () => {
				try {
					await conversationsStore.deleteConversation(convId, {
						deleteWithForks: withForks
					});
					toast.success(t('sidebar.deletedConversation'));
				} catch (error) {
					console.error('Failed to delete conversation:', error);
					toast.error(t('sidebar.failedToDeleteConversations'), {
						description: error instanceof Error ? error.message : t('common.unknownError')
					});
				}
			}, 100);
		}
	}

	export function activateSearchMode() {
		isSearchModeActive = true;
	}

	export function editActiveConversation() {
		if (currentChatId) {
			const activeConversation = filteredConversations.find((conv) => conv.id === currentChatId);

			if (activeConversation) {
				const event = new CustomEvent('edit-active-conversation', {
					detail: { conversationId: currentChatId }
				});
				document.dispatchEvent(event);
			}
		}
	}

	async function selectConversation(id: string) {
		if (isSearchModeActive) {
			isSearchModeActive = false;
			searchQuery = '';
		}

		await goto(`#/chat/${id}`);
	}

	function handleSettingsClick() {
		chatSettingsDialog.open();
	}
</script>

<div
	class="flex h-[100vh] flex-col"
	bind:this={sidebarContent}
	use:sidebarColumns={{ compact: isCompactSidebar, open: sidebar.open, policy: motionPolicy }}
	use:sidebarDrag={{
		enabled: sidebar.open && !isSelectionModeActive,
		getMode: getSidebarDragMode,
		onModeChange: changeSidebarDragMode,
		onClose: () => sidebar.setOpen(false)
	}}
>
	<div
		class="llampart-sidebar-conversations-frame mx-4 mt-3 mb-4 flex min-h-0 flex-1 flex-col rounded-xl border border-border bg-background shadow-none"
		data-llampart-decorative-transition
	>
		<div class="llampart-sidebar-conversations-layout flex min-h-0 flex-1 flex-col">
			<div
				class="llampart-sidebar-frame-header mb-3 grid min-h-12 -translate-y-4 grid-cols-1 items-center"
			>
				<h2 class="justify-self-center text-center text-sm font-semibold text-foreground">
					{t('sidebar.conversations')}
				</h2>
			</div>

			<div class="llampart-sidebar-header-separator llampart-sidebar-title-separator"></div>

			{#if isSelectionModeActive}
				<div
					class="llampart-sidebar-header-actions llampart-sidebar-action-band flex h-[3.25rem] items-center justify-between gap-3"
				>
					<span class="text-sm font-medium text-foreground">
						{t('sidebar.selectedCount').replace('{count}', String(selectedConversationIds.length))}
					</span>

					<Button
						aria-label={t('sidebar.exitSelectionMode')}
						class="llampart-sidebar-selection-close h-8 w-8 p-0"
						onclick={deactivateSelectionMode}
						variant="ghost"
					>
						<X class="h-4 w-4" />
					</Button>
				</div>
			{:else if isSearchModeActive}
				<div
					class="llampart-sidebar-header-actions llampart-sidebar-action-band flex h-[3.25rem] items-center"
				>
					<div
						class="relative w-full min-w-0"
						data-llampart-sidebar-search-input="llampart-sidebar-search-input-action-row"
					>
						<Search
							class="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#333333]"
						/>

						<Input
							bind:ref={sidebarSearchInput}
							bind:value={searchQuery}
							onkeydown={(e) => e.key === 'Escape' && handleSearchModeDeactivate()}
							placeholder={t('sidebar.searchConversationsPlaceholder')}
							class="llampart-sidebar-action-search-input h-10 rounded-lg border-border bg-background pr-9 pl-9 text-sm font-medium text-[#333333] shadow-none placeholder:text-[#333333] hover:bg-background focus-visible:border-input focus-visible:ring-0 focus-visible:ring-transparent"
						/>

						<button
							aria-label={t('common.close')}
							class="llampart-sidebar-search-close absolute top-1/2 flex -translate-y-1/2 items-center justify-center text-[#333333] transition-colors hover:text-[#333333]"
							onclick={handleSearchModeDeactivate}
							type="button"
						>
							<X class="h-4 w-4" />
						</button>
					</div>
				</div>
			{:else}
				<div
					class="llampart-sidebar-header-actions llampart-sidebar-action-band llampart-sidebar-primary-actions flex min-h-[3.25rem] flex-wrap items-center justify-between gap-3"
				>
					<Button
						aria-label={t('sidebar.newChat')}
						class="llampart-sidebar-primary-action llampart-sidebar-new-chat-action -ml-1 h-10 justify-start gap-2 rounded-lg pr-3 pl-0 text-sm font-medium text-[#333333] shadow-none backdrop-blur-none! transition-colors hover:bg-transparent hover:text-[#333333] focus-visible:bg-transparent focus-visible:text-[#333333] active:bg-transparent"
						href="?new_chat=true#/"
						variant="ghost"
					>
						<Plus class="llampart-sidebar-primary-action-icon h-4 w-4 shrink-0" />

						<span class="llampart-sidebar-primary-action-text">{t('sidebar.newChat')}</span>
					</Button>

					<Button
						aria-label={t('sidebar.search')}
						class="llampart-sidebar-primary-action llampart-sidebar-search-action h-10 justify-end gap-2 rounded-lg px-3 text-sm font-medium text-[#333333] shadow-none backdrop-blur-none! transition-colors hover:bg-transparent hover:text-[#333333] focus-visible:bg-transparent focus-visible:text-[#333333] active:bg-transparent"
						onclick={() => {
							isSearchModeActive = true;
						}}
						variant="ghost"
					>
						<span class="llampart-sidebar-primary-action-text">{t('sidebar.search')}</span>

						<Search class="llampart-sidebar-primary-action-icon h-4 w-4 shrink-0" />
					</Button>
				</div>
			{/if}

			<div class="llampart-sidebar-header-separator llampart-sidebar-actions-separator"></div>

			{#if isSelectionModeActive}
				<div class="mb-3 grid grid-cols-6 gap-1" aria-label={t('sidebar.bulkActions')}>
					<Tooltip.Root>
						<Tooltip.Trigger class="min-w-0">
							<button
								class="llampart-sidebar-bulk-action w-full"
								data-llampart-decorative-transition
								type="button"
								aria-label={t('sidebar.selectAllVisible')}
								onclick={handleSelectAllVisible}
							>
								<ListChecks class="h-4 w-4" />
							</button>
						</Tooltip.Trigger>

						<Tooltip.Content>
							<p>{t('sidebar.selectAllVisible')}</p>
						</Tooltip.Content>
					</Tooltip.Root>

					<Tooltip.Root>
						<Tooltip.Trigger class="min-w-0">
							<button
								class="llampart-sidebar-bulk-action w-full"
								data-llampart-decorative-transition
								type="button"
								aria-label={t('sidebar.clearSelection')}
								onclick={handleClearSelection}
							>
								<X class="h-4 w-4" />
							</button>
						</Tooltip.Trigger>

						<Tooltip.Content>
							<p>{t('sidebar.clearSelection')}</p>
						</Tooltip.Content>
					</Tooltip.Root>

					<Tooltip.Root>
						<Tooltip.Trigger class="min-w-0">
							<button
								class="llampart-sidebar-bulk-action w-full"
								data-llampart-decorative-transition
								type="button"
								aria-label={t('sidebar.pinSelected')}
								disabled={!hasSelectedConversations}
								onclick={() => handleBulkPinnedChange(true)}
							>
								<Pin class="h-4 w-4" />
							</button>
						</Tooltip.Trigger>

						<Tooltip.Content>
							<p>{t('sidebar.pinSelected')}</p>
						</Tooltip.Content>
					</Tooltip.Root>

					<Tooltip.Root>
						<Tooltip.Trigger class="min-w-0">
							<button
								class="llampart-sidebar-bulk-action w-full"
								data-llampart-decorative-transition
								type="button"
								aria-label={t('sidebar.unpinSelected')}
								disabled={!hasSelectedConversations}
								onclick={() => handleBulkPinnedChange(false)}
							>
								<PinOff class="h-4 w-4" />
							</button>
						</Tooltip.Trigger>

						<Tooltip.Content>
							<p>{t('sidebar.unpinSelected')}</p>
						</Tooltip.Content>
					</Tooltip.Root>

					<Tooltip.Root>
						<Tooltip.Trigger class="min-w-0">
							<button
								class="llampart-sidebar-bulk-action w-full"
								data-llampart-decorative-transition
								type="button"
								aria-label={t('sidebar.exportSelected')}
								disabled={!hasSelectedConversations}
								onclick={handleBulkExport}
							>
								<Download class="h-4 w-4" />
							</button>
						</Tooltip.Trigger>

						<Tooltip.Content>
							<p>{t('sidebar.exportSelected')}</p>
						</Tooltip.Content>
					</Tooltip.Root>

					<Tooltip.Root>
						<Tooltip.Trigger class="min-w-0">
							<button
								class="llampart-sidebar-bulk-action w-full"
								data-llampart-decorative-transition
								type="button"
								aria-label={t('sidebar.deleteSelectedConversationsButton')}
								disabled={!hasSelectedConversations}
								onclick={handleBulkDeleteClick}
							>
								<Trash2 class="h-4 w-4" />
							</button>
						</Tooltip.Trigger>

						<Tooltip.Content>
							<p>{t('sidebar.deleteSelectedConversationsButton')}</p>
						</Tooltip.Content>
					</Tooltip.Root>
				</div>
			{/if}

			<ScrollArea class="llampart-sidebar-conversations-scroll min-h-0 flex-1">
				<Sidebar.Group class="llampart-sidebar-conversations-list m-0 space-y-2 p-0">
					{#if filteredConversations.length > 0 && isSearchModeActive}
						<Sidebar.GroupLabel class="px-0 text-sm font-semibold text-foreground/80">
							{t('sidebar.searchResults')}
						</Sidebar.GroupLabel>
					{/if}

					<Sidebar.GroupContent>
						<div
							use:marqueeSelection={{
								enabled: isSelectionModeActive,
								selectedIds: selectedConversationIds,
								onSelectionChange: (ids) => {
									selectedConversationIds = ids;
									selectionAnchorId = null;
								}
							}}
						>
							{#each conversationSections as section (section.key)}
								{#if section.key !== 'all'}
									<Sidebar.GroupLabel class="llampart-conversation-section-label px-0">
										{t(section.key === 'pinned' ? 'sidebar.pinnedSection' : 'sidebar.otherSection')}
									</Sidebar.GroupLabel>
								{/if}
								<Sidebar.Menu class="llampart-conversation-grid-menu">
									{#each section.items as { conversation, depth } (conversation.id)}
										<Sidebar.MenuItem
											class="llampart-conversation-grid-item p-0"
											data-llampart-decorative-transition
										>
											<ChatSidebarConversationItem
												conversation={{
													id: conversation.id,
													name: conversation.name,
													lastModified: conversation.lastModified,
													currNode: conversation.currNode,
													forkedFromConversationId: conversation.forkedFromConversationId,
													pinned: conversation.pinned
												}}
												{depth}
												isActive={currentChatId === conversation.id}
												selectionMode={isSelectionModeActive}
												selectionChecked={selectedConversationIds.includes(conversation.id)}
												selectionAriaLabel={t('sidebar.selectConversation').replace(
													'{name}',
													getPreviewText(conversation.name)
												)}
												onSelectionChange={setSelectedConversationChecked}
												onPinnedChange={handleConversationPinnedChange}
												onSelect={selectConversation}
												onEdit={handleEditConversation}
											/>
										</Sidebar.MenuItem>
									{/each}

									{#if conversationTree.length === 0}
										<div class="llampart-sidebar-empty-state px-2 py-4 text-center">
											<p class="mb-4 p-4 text-sm text-muted-foreground">
												{searchQuery.length > 0
													? t('sidebar.noResultsFound')
													: isSearchModeActive
														? t('sidebar.startTypingToSeeResults')
														: t('sidebar.noConversationsYet')}
											</p>
										</div>
									{/if}
								</Sidebar.Menu>
							{/each}
						</div>
					</Sidebar.GroupContent>
				</Sidebar.Group>
			</ScrollArea>

			<div class="llampart-sidebar-frame-footer mt-4 flex items-center justify-between">
				<Tooltip.Root>
					<Tooltip.Trigger>
						<Button
							aria-label={t('sidebar.settings')}
							class="llampart-sidebar-settings-button flex h-7 w-7 min-w-7 items-center justify-center rounded-md p-0 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none"
							onclick={handleSettingsClick}
							variant="ghost"
						>
							<span
								class="llampart-sidebar-settings-icon pointer-events-none flex items-center justify-center"
							>
								<Settings class="h-[18px] w-[18px]" />
							</span>
						</Button>
					</Tooltip.Trigger>

					<Tooltip.Content>
						<p>{t('sidebar.settings')}</p>
					</Tooltip.Content>
				</Tooltip.Root>

				<Tooltip.Root>
					<Tooltip.Trigger>
						<Button
							aria-label={isSelectionModeActive
								? t('sidebar.exitSelectionMode')
								: t('sidebar.enterSelectionMode')}
							class="llampart-sidebar-delete-button flex h-7 w-7 min-w-7 items-center justify-center rounded-md p-0 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground focus-visible:outline-none disabled:opacity-100"
							disabled={conversations().length === 0}
							onclick={() =>
								isSelectionModeActive ? deactivateSelectionMode() : activateSelectionMode()}
							variant="ghost"
						>
							<span
								class="llampart-sidebar-delete-icon pointer-events-none flex items-center justify-center"
							>
								{#if isSelectionModeActive}
									<X class="h-[18px] w-[18px]" />
								{:else}
									<ListChecks class="h-[18px] w-[18px]" />
								{/if}
							</span>
						</Button>
					</Tooltip.Trigger>

					<Tooltip.Content>
						<p>
							{isSelectionModeActive
								? t('sidebar.exitSelectionMode')
								: t('sidebar.enterSelectionMode')}
						</p>
					</Tooltip.Content>
				</Tooltip.Root>
			</div>
		</div>
	</div>
</div>

<DialogConfirmation
	bind:open={showBulkDeleteDialog}
	title={bulkDeleteDialogTitle}
	description={bulkDeleteDialogDescription}
	confirmText={t('sidebar.deleteSelectedConversationsConfirmText')}
	cancelText={t('common.cancel')}
	variant="destructive"
	icon={Trash2}
	onConfirm={handleConfirmBulkDelete}
	onCancel={() => {
		showBulkDeleteDialog = false;
		bulkDeleteTargetIds = [];
	}}
/>

<DialogConfirmation
	bind:open={showDeleteDialog}
	title={t('sidebar.deleteConversationTitle')}
	description={selectedConversation
		? t('sidebar.deleteConversationDescription').replace('{name}', selectedConversationNamePreview)
		: ''}
	confirmText={t('common.delete')}
	cancelText={t('common.cancel')}
	variant="destructive"
	icon={Trash2}
	onConfirm={handleConfirmDelete}
	onCancel={() => {
		showDeleteDialog = false;
		selectedConversation = null;
	}}
>
	{#if selectedConversationHasDescendants}
		<div class="flex items-center gap-2 py-2">
			<Checkbox id="delete-with-forks" bind:checked={deleteWithForks} />

			<Label for="delete-with-forks" class="text-sm">
				{t('sidebar.alsoDeleteForkedConversations')}
			</Label>
		</div>
	{/if}
</DialogConfirmation>

<DialogConfirmation
	bind:open={rename.open}
	title={t('sidebar.editConversationNameTitle')}
	description=""
	confirmText={rename.pending ? t('sidebar.savingConversationName') : t('common.save')}
	cancelText={t('common.cancel')}
	icon={Pencil}
	confirmOnEnter={false}
	pending={rename.pending}
	confirmDisabled={!rename.name.trim()}
	onConfirm={() => rename.save()}
	onCancel={() => rename.cancel()}
>
	<Input
		class="text-foreground"
		placeholder={t('sidebar.enterNewConversationName')}
		bind:ref={renameInput}
		aria-label={t('sidebar.enterNewConversationName')}
		aria-invalid={rename.hasError}
		aria-describedby={rename.hasError ? 'conversation-rename-error' : undefined}
		readonly={rename.pending}
		onkeydown={(event) => {
			if (event.key === 'Enter' && !event.isComposing) {
				event.preventDefault();
				event.stopPropagation();
				void rename.save();
			}
		}}
		type="text"
		bind:value={rename.name}
	/>
	{#if rename.hasError}
		<p id="conversation-rename-error" role="alert" class="text-sm text-destructive">
			{t('sidebar.failedToRenameConversation')}
		</p>
	{/if}
</DialogConfirmation>

<style>
	/* llampart-sidebar-search-hide-layout-trigger-css */
	:global(
		html.llampart-sidebar-search-active [data-sidebar='trigger'].llampart-sidebar-v-trigger-open
	) {
		display: none !important;
		pointer-events: none !important;
	}

	/* llampart-sidebar-header-separator-visible */
	:global(.llampart-sidebar-header-separator) {
		display: block !important;
		flex: 0 0 1px !important;
		width: 100% !important;
		height: 1px !important;
		margin: 0 !important;
		padding: 0 !important;
		background: var(--llampart-sidebar-header-separator-background) !important;
		border: 0 !important;
		box-shadow: none !important;
	}

	:global(.llampart-sidebar-title-separator) {
		margin: -1.75rem 0 0 0 !important;
	}

	:global(.llampart-sidebar-actions-separator) {
		margin: 0 0 1rem 0 !important;
	}

	/* llampart-sidebar-container-query-columns */
	:global(.llampart-sidebar-conversations-layout) {
		container-type: inline-size;
	}

	@media (min-width: 768px) {
		.llampart-sidebar-conversations-layout {
			/* Same final content box as the existing frame: margins + padding + border.
			   Independent of the animated frame width, so cards never stretch. */
			width: calc(var(--sidebar-width) - 4rem - 2px);
		}
	}

	/* The list scrollport reaches the frame's inner edge, so its scrollbar sits in the
	   frame's right padding strip; the list gets that strip back and cards stay put. */
	:global(.llampart-sidebar-conversations-scroll) {
		margin-right: calc(-1 * var(--llampart-sidebar-conversations-frame-padding));
	}

	:global(.llampart-sidebar-conversations-list) {
		padding-right: var(--llampart-sidebar-conversations-frame-padding);
	}

	:global([data-sidebar-columns-animating] .llampart-sidebar-conversations-frame) {
		overflow: hidden;
	}

	:global(.llampart-conversation-grid-menu) {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-content: start;
		gap: 1rem;
	}

	:global(.llampart-conversation-grid-item) {
		min-width: 0;
		position: relative;
	}

	:global(.llampart-sidebar-selection-close),
	.llampart-sidebar-bulk-action {
		background: transparent;
		color: var(--llampart-sidebar-action-foreground);
		transition: color 150ms ease-out;
	}

	:global(.llampart-sidebar-selection-close) {
		-webkit-backdrop-filter: none;
		backdrop-filter: none;
	}

	:global(.llampart-sidebar-selection-close svg),
	.llampart-sidebar-bulk-action :global(svg) {
		stroke-width: 1.65;
	}

	.llampart-sidebar-bulk-action {
		display: flex;
		height: 2rem;
		align-items: center;
		justify-content: center;
		border-radius: 0.375rem;
	}

	:global(.llampart-sidebar-selection-close:hover:not(:disabled)),
	:global(.llampart-sidebar-selection-close:focus-visible:not(:disabled)),
	.llampart-sidebar-bulk-action:hover:not(:disabled),
	.llampart-sidebar-bulk-action:focus-visible:not(:disabled) {
		color: var(--llampart-sidebar-action-hover-foreground);
	}

	.llampart-sidebar-bulk-action:focus-visible:not(:disabled) {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	.llampart-sidebar-bulk-action:disabled {
		cursor: not-allowed;
		opacity: 1;
	}

	/* llampart-sidebar-empty-state-centered */
	.llampart-sidebar-empty-state {
		grid-column: 1 / -1;
		display: flex;
		width: 100%;
		justify-content: center;
	}

	.llampart-sidebar-empty-state p {
		margin-right: auto;
		margin-left: auto;
	}

	/* Layout is based on usable card space, never the physical screen width.
	   Compact preference remains independent of the responsive fallback. */
	@container (min-width: 28rem) {
		:global(.llampart-conversation-grid-menu) {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}

	:global(.llampart-conversation-section-label) {
		margin-block: 0.5rem;
	}

	:global(.llampart-sidebar-conversations-frame) {
		--llampart-sidebar-conversations-frame-padding: 1rem;
		padding: var(--llampart-sidebar-conversations-frame-padding);
		border-width: 1px;
		border-style: solid;
		border-color: var(--llampart-sidebar-conversations-frame-border-color);
		box-shadow: none;
	}

	:global(.llampart-sidebar-frame-header button) {
		color: var(--llampart-sidebar-action-foreground);
	}

	:global(.llampart-sidebar-delete-button:hover),
	:global(.llampart-sidebar-delete-button:focus-visible) {
		background-color: transparent;
		box-shadow: none;
		color: var(--llampart-sidebar-action-hover-foreground);
	}

	:global(.llampart-sidebar-delete-button:active) {
		background-color: transparent;
		box-shadow: none;
	}

	:global(.llampart-sidebar-delete-button:disabled),
	:global(.llampart-sidebar-delete-button:disabled:hover),
	:global(.llampart-sidebar-delete-button:disabled:focus-visible) {
		background-color: transparent;
		box-shadow: none;
		color: color-mix(in oklch, var(--muted-foreground) 45%, transparent);
	}

	:global(.llampart-sidebar-delete-icon) {
		opacity: 1;
		transform: none;
		transition: none;
	}

	/* llampart sidebar polish: icon action hover parity */
	:global(.llampart-sidebar-delete-button) {
		border: 0;
		background-color: transparent;
		box-shadow: none;
		color: var(--llampart-sidebar-conversation-control-foreground);
		transition:
			background-color 150ms ease-out,
			color 150ms ease-out;
	}

	:global(.llampart-sidebar-delete-button:hover:not(:disabled)),
	:global(.llampart-sidebar-delete-button:focus-visible:not(:disabled)) {
		background-color: var(--accent);
		box-shadow: none;
		color: var(--accent-foreground);
	}

	:global(.llampart-sidebar-delete-button:disabled),
	:global(.llampart-sidebar-delete-button:disabled:hover),
	:global(.llampart-sidebar-delete-button:disabled:focus-visible) {
		background: transparent;
		box-shadow: none;
		color: color-mix(in oklch, var(--muted-foreground) 45%, transparent);
	}
</style>
