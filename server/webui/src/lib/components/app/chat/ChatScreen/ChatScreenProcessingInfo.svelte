<script lang="ts">
	import { untrack } from 'svelte';
	import { Layers, Cpu, Gauge } from '@lucide/svelte';
	import { PROCESSING_INFO_TIMEOUT } from '$lib/constants';
	import { t } from '$lib/i18n';
	import { useProcessingState } from '$lib/hooks/use-processing-state.svelte';
	import { chatStore, isLoading, isChatStreaming } from '$lib/stores/chat.svelte';
	import { activeMessages, activeConversation } from '$lib/stores/conversations.svelte';
	import { config } from '$lib/stores/settings.svelte';
	import { numberSlot } from '$lib/actions/number-slot';

	const processingState = useProcessingState();

	let isCurrentConversationLoading = $derived(isLoading());
	let isStreaming = $derived(isChatStreaming());
	let showComposerProcessingStats = $derived(config().showComposerStats !== false);
	let supportsComposerProcessingStats = $derived(showComposerProcessingStats);
	let composerProcessingStats = $derived(
		supportsComposerProcessingStats ? processingState.getComposerProcessingStats() : null
	);
	let hasProcessingData = $derived(
		supportsComposerProcessingStats && composerProcessingStats !== null
	);
	const rateValue = (rate: number | null | undefined) => (rate == null ? '—' : rate.toFixed(1));
	let linger = $state(false);

	let showProcessingInfo = $derived(
		supportsComposerProcessingStats &&
			hasProcessingData &&
			(isCurrentConversationLoading || isStreaming || config().keepStatsVisible || linger)
	);

	$effect(() => {
		const owner = activeConversation()?.id;
		void owner;
		if (isCurrentConversationLoading || isStreaming || config().keepStatsVisible) {
			linger = true;
			return;
		}
		const timeout = setTimeout(() => {
			linger = false;
		}, PROCESSING_INFO_TIMEOUT);
		return () => clearTimeout(timeout);
	});

	$effect(() => {
		const conversation = activeConversation();

		untrack(() =>
			chatStore.setActiveProcessingConversation(
				supportsComposerProcessingStats ? (conversation?.id ?? null) : null
			)
		);
	});

	$effect(() => {
		if (!supportsComposerProcessingStats) {
			processingState.stopMonitoring();
			return;
		}

		const keepStatsVisible = config().keepStatsVisible;
		const shouldMonitor = keepStatsVisible || isCurrentConversationLoading || isStreaming;

		if (shouldMonitor) {
			processingState.startMonitoring();
		}

		if (!isCurrentConversationLoading && !isStreaming && !keepStatsVisible) {
			const timeout = setTimeout(() => {
				if (!config().keepStatsVisible && !isChatStreaming()) {
					processingState.stopMonitoring();
				}
			}, PROCESSING_INFO_TIMEOUT);

			return () => clearTimeout(timeout);
		}
	});

	$effect(() => {
		if (!supportsComposerProcessingStats) {
			return;
		}

		const conversation = activeConversation();
		const messages = activeMessages() as DatabaseMessage[];
		const keepStatsVisible = config().keepStatsVisible;

		if (keepStatsVisible && conversation) {
			if (messages.length === 0) {
				untrack(() => chatStore.clearProcessingState(conversation.id));
				return;
			}

			if (!isCurrentConversationLoading && !isStreaming) {
				untrack(() => chatStore.restoreProcessingStateFromMessages(messages, conversation.id));
			}
		}
	});
</script>

{#snippet statisticNumber(value: string | number)}
	<span use:numberSlot={value}></span>
{/snippet}

<div class="chat-processing-info-container pointer-events-none" class:visible={showProcessingInfo}>
	{#if showProcessingInfo && composerProcessingStats}
		<div class="chat-processing-info-slot">
			<dl
				class="llampart-chat-composer-width chat-processing-info-frame pointer-events-auto"
				aria-label={t('messages.composerStatsLabel')}
			>
				<div class="chat-processing-info-item chat-processing-info-item-context">
					<dt class="chat-processing-info-label">
						<Layers class="size-3.5" aria-hidden="true" />{t('messages.composerStatsContext')}
					</dt>
					<span class="chat-processing-info-separator" aria-hidden="true">|</span>
					<dd class="chat-processing-info-value chat-processing-info-context-value">
						{#if composerProcessingStats.context}
							{@render statisticNumber(composerProcessingStats.context.used)}
							{t('messages.composerStatsContextOf')}
							{composerProcessingStats.context.total}
							({composerProcessingStats.context.percent}%)
						{:else}
							—
						{/if}
					</dd>
				</div>

				<div
					class="chat-processing-info-item chat-processing-info-item-speed"
					title={t(
						composerProcessingStats.prompt.current
							? 'interfaceText.backendCurrent'
							: 'interfaceText.lastReported'
					)}
				>
					<dt class="chat-processing-info-label">
						<Cpu class="size-3.5" aria-hidden="true" />{t('messages.composerStatsPromptProcessing')}
					</dt>
					<span class="chat-processing-info-separator" aria-hidden="true">|</span>
					<dd class="chat-processing-info-value chat-processing-info-speed-value">
						{@render statisticNumber(rateValue(composerProcessingStats.prompt.tokensPerSecond))} t/s
					</dd>
				</div>
				<div
					class="chat-processing-info-item chat-processing-info-item-speed"
					title={t(
						composerProcessingStats.generation.current
							? 'interfaceText.backendCurrent'
							: 'interfaceText.lastReported'
					)}
				>
					<dt class="chat-processing-info-label">
						<Gauge class="size-3.5" aria-hidden="true" />{t(
							'messages.composerStatsTokenGeneration'
						)}
					</dt>
					<span class="chat-processing-info-separator" aria-hidden="true">|</span>
					<dd class="chat-processing-info-value chat-processing-info-speed-value">
						{@render statisticNumber(rateValue(composerProcessingStats.generation.tokensPerSecond))} t/s
					</dd>
				</div>
			</dl>
		</div>
	{/if}
</div>

<style>
	.chat-processing-info-container {
		display: grid;
		grid-template-rows: 0fr;
		overflow: hidden;
		position: sticky;
		top: 0;
		z-index: 10;
		padding: 0 1rem 0;
		opacity: 0;
		/* This is a glass ancestor: layout/material changes are immediate. */
	}

	.chat-processing-info-container.visible {
		grid-template-rows: 1fr;
		overflow: visible;
		padding-bottom: var(--llampart-composer-processing-stats-bottom-gap);
		opacity: 1;
	}

	.chat-processing-info-slot {
		min-height: 0;
		overflow: visible;
	}

	.chat-processing-info-frame {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		align-items: center;
		box-sizing: border-box;
		width: 100%;
		min-height: var(--llampart-composer-processing-stats-min-height);
		margin: 0 auto;
		padding-inline: var(--llampart-composer-processing-stats-padding-inline);
		/* Exact thirds of the available inner width. A gap between tracks would
		   shift the second/third anchors away from 1/3 and 2/3. Metric gaps
		   remain owned by the original token below. */
		gap: 0;
		border: 1px solid var(--llampart-composer-processing-stats-border);
		border-radius: var(--llampart-composer-processing-stats-radius);
		background: var(--llampart-composer-processing-stats-background);
		background-color: var(--llampart-composer-processing-stats-background);
		background-image: var(--llampart-composer-processing-stats-background-image, none);
		box-shadow: var(--llampart-composer-processing-stats-shadow);
		-webkit-backdrop-filter: var(--llampart-composer-processing-stats-filter);
		backdrop-filter: var(--llampart-composer-processing-stats-filter);
		color: var(--llampart-composer-processing-stats-foreground);
		text-shadow: var(--llampart-composer-processing-stats-text-shadow);
		font-family: inherit;
		font-size: var(--llampart-composer-processing-stats-font-size);
		font-weight: var(--llampart-composer-processing-stats-font-weight);
		line-height: var(--llampart-composer-processing-stats-line-height);
	}

	.chat-processing-info-item {
		display: inline-flex;
		align-items: center;
		min-width: 0;
		column-gap: var(--llampart-composer-processing-stats-item-gap);
		white-space: nowrap;
	}
	.chat-processing-info-item:nth-child(2) {
		justify-self: center;
	}
	.chat-processing-info-item:nth-child(3) {
		justify-self: end;
	}

	.chat-processing-info-label,
	.chat-processing-info-value {
		flex: 0 0 auto;
		min-width: 0;
		margin: 0;
	}
	.chat-processing-info-label {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
	}
	.chat-processing-info-label :global(svg) {
		flex-shrink: 0;
	}

	.chat-processing-info-separator {
		flex: 0 0 auto;
		color: var(--llampart-composer-processing-stats-separator);
	}

	.chat-processing-info-value {
		font-variant-numeric: tabular-nums;
		font-feature-settings: 'tnum' 1;
		letter-spacing: var(--llampart-composer-processing-stats-value-letter-spacing);
	}

	.chat-processing-info-context-value {
		text-align: left;
	}

	.chat-processing-info-speed-value {
		text-align: left;
	}

	@media (max-width: 768px) {
		.chat-processing-info-frame {
			font-size: var(--llampart-composer-processing-stats-font-size-sm);
		}
	}
</style>
