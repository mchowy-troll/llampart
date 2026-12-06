<script lang="ts">
	import ChatMessageStatistics from '$lib/components/app/chat/ChatMessages/ChatMessageStatistics.svelte';
	import CollapsibleContentBlock from '$lib/components/app/content/CollapsibleContentBlock.svelte';
	import MarkdownContent from '$lib/components/app/content/MarkdownContent.svelte';
	import ReasoningContent from '$lib/components/app/content/ReasoningContent.svelte';
	import { reserveFooter } from '$lib/motion/footer-reservation';
	import { contentEntrance, imageEntrance } from '$lib/motion/content-entrance';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	import {
		getMessagePresentation,
		isHistoricalPresentation
	} from '$lib/contexts/message-presentation.context';
	const motionPolicy = getMotionPolicy();
	const presentation = getMessagePresentation();
	const entranceReceipts = presentation?.contentEntrances ?? new Set<string>();
	import InteractiveFormBlock from '$lib/components/app/forms/InteractiveFormBlock.svelte';
	import { formVisibleText } from '$lib/forms/form-protocol';
	import { chatStore } from '$lib/stores/chat.svelte';
	import { MAX_MESSAGE_CHARTS, scanChartFences } from '$lib/markdown/chart-blocks';
	import { MAX_MESSAGE_DIAGRAMS, scanMermaidFences } from '$lib/markdown/mermaid-blocks';
	import SyntaxHighlightedCode from '$lib/components/app/content/SyntaxHighlightedCode.svelte';
	import ChatMessageActionCardPermissionRequest from '$lib/components/app/chat/ChatMessages/ChatMessageActions/ChatMessageActionCard/ChatMessageActionCardPermissionRequest.svelte';
	import { config } from '$lib/stores/settings.svelte';
	import { Wrench, Loader2, Brain } from '@lucide/svelte';
	import {
		AgenticSectionType,
		FileTypeText,
		MessageRole,
		ToolPermissionDecision
	} from '$lib/enums';
	import { formatJsonPretty } from '$lib/utils';
	import {
		deriveAgenticSections,
		parseToolResultWithImages,
		type AgenticSection,
		type ToolResultLine
	} from '$lib/utils';
	import type { DatabaseMessage } from '$lib/types/database';
	import type { ChatMessageAgenticTimings, ChatMessageAgenticTurnStats } from '$lib/types/chat';
	import { ChatMessageStatsView } from '$lib/enums';
	import { t } from '$lib/i18n';
	import {
		agenticPendingPermissionRequest,
		agenticResolvePermission
	} from '$lib/stores/agentic.svelte';
	import type { Snippet } from 'svelte';

	interface Props {
		message: DatabaseMessage;
		toolMessages?: DatabaseMessage[];
		isStreaming?: boolean;
		isLastAssistantMessage?: boolean;
		highlightTurns?: boolean;
		footer?: Snippet;
	}

	let {
		message,
		toolMessages = [],
		isStreaming = false,
		isLastAssistantMessage = false,
		highlightTurns = false,
		footer
	}: Props = $props();

	// Only explicit user toggles are stored. The default is derived from the
	// section's current type, so it follows PENDING → done (and collapses).
	let expandedStates: Record<string, boolean> = $state({});

	const showToolCallInProgress = $derived(config().showToolCallInProgress as boolean);
	const showThoughtInProgress = $derived(config().showThoughtInProgress as boolean);
	const minimalAgenticIndicators = $derived(config().minimalAgenticIndicators as boolean);
	const renderReasoningContentAsMarkdown = $derived(
		config().renderReasoningContentAsMarkdown as boolean
	);

	let permissionDismissed = $state(false);
	const preparingForm = $derived(
		chatStore.isPreparingForm(message.convId, message.id) ||
			chatStore.isPreparingForm(message.convId, toolMessages.at(-1)?.id ?? '')
	);
	const waiting = $derived(
		[message, ...toolMessages].some(
			(candidate) =>
				chatStore.isAssistantActive(candidate.convId, candidate.id) &&
				!candidate.content?.trim() &&
				!candidate.reasoningContent &&
				!candidate.toolCalls &&
				!candidate.interactiveForm
		)
	);

	const pendingPermission = $derived(
		isStreaming && isLastAssistantMessage ? agenticPendingPermissionRequest(message.convId) : null
	);

	let previousPendingPermission = $state<typeof pendingPermission>(null);

	$effect(() => {
		if (pendingPermission !== previousPendingPermission) {
			previousPendingPermission = pendingPermission;
			permissionDismissed = false;
		}
	});

	function handlePermission(decision: ToolPermissionDecision) {
		permissionDismissed = true;
		agenticResolvePermission(message.convId, decision);
	}

	const formMessage = $derived(
		toolMessages.findLast(
			(candidate) =>
				candidate.role === MessageRole.ASSISTANT &&
				candidate.convId === message.convId &&
				candidate.interactiveForm
		) ?? (message.interactiveForm ? message : null)
	);

	function formDisplayMessage(candidate: DatabaseMessage, streaming: boolean): DatabaseMessage {
		const content =
			formVisibleText(candidate.content, !streaming) ||
			(!streaming && candidate.content
				? t(
						candidate.interactiveForm
							? 'interactiveForms.invalid'
							: 'interactiveForms.proposalFailed'
					)
				: '');
		return content === candidate.content ? candidate : { ...candidate, content };
	}

	const visibleToolMessages = $derived(
		toolMessages.map((candidate, index) =>
			candidate.role === MessageRole.ASSISTANT
				? formDisplayMessage(candidate, isStreaming && index === toolMessages.length - 1)
				: candidate
		)
	);
	const sections = $derived(
		deriveAgenticSections(
			formDisplayMessage(message, isStreaming),
			visibleToolMessages,
			[],
			isStreaming
		)
	);

	// Parse tool results with images
	const sectionsParsed = $derived(
		sections.map((section) => ({
			...section,
			resultMessageId: toolMessages.find(
				(candidate) =>
					candidate.role === MessageRole.TOOL &&
					section.id === `${candidate.parent}:tool:${candidate.toolCallId}`
			)?.id,
			parsedLines: section.toolResult
				? parseToolResultWithImages(section.toolResult, section.toolResultExtras || message?.extra)
				: ([] as ToolResultLine[])
		}))
	);

	const showMinimalReasoningStatus = $derived(
		minimalAgenticIndicators &&
			isStreaming &&
			sectionsParsed.some((section) => section.type === AgenticSectionType.REASONING_PENDING)
	);

	const showMinimalToolsStatus = $derived(
		minimalAgenticIndicators &&
			isStreaming &&
			sectionsParsed.some(
				(section) =>
					section.type === AgenticSectionType.TOOL_CALL_PENDING ||
					section.type === AgenticSectionType.TOOL_CALL_STREAMING
			)
	);

	const showMinimalInlineStatuses = $derived(showMinimalReasoningStatus || showMinimalToolsStatus);

	function shouldRenderAgenticPanel(section: AgenticSection): boolean {
		if (!minimalAgenticIndicators) return true;

		if (section.type === AgenticSectionType.TEXT) return true;

		// Minimalistic mode keeps Reasoning / Tools panels out of the message body
		// in every normal state. Permission requests are rendered separately below.
		return false;
	}

	// Group flat sections into agentic turns
	// A new turn starts when a non-tool section follows a tool section
	const turnGroups = $derived.by(() => {
		const turns: { sections: (typeof sectionsParsed)[number][]; flatIndices: number[] }[] = [];
		let currentTurn: (typeof sectionsParsed)[number][] = [];
		let currentIndices: number[] = [];
		let prevWasTool = false;

		for (let i = 0; i < sectionsParsed.length; i++) {
			const section = sectionsParsed[i];
			const isTool =
				section.type === AgenticSectionType.TOOL_CALL ||
				section.type === AgenticSectionType.TOOL_CALL_PENDING ||
				section.type === AgenticSectionType.TOOL_CALL_STREAMING;

			if (!isTool && prevWasTool && currentTurn.length > 0) {
				turns.push({ sections: currentTurn, flatIndices: currentIndices });
				currentTurn = [];
				currentIndices = [];
			}

			currentTurn.push(section);
			currentIndices.push(i);
			prevWasTool = isTool;
		}

		if (currentTurn.length > 0) {
			turns.push({ sections: currentTurn, flatIndices: currentIndices });
		}

		return turns;
	});

	function getDefaultExpanded(section: AgenticSection): boolean {
		if (
			section.type === AgenticSectionType.TOOL_CALL_PENDING ||
			section.type === AgenticSectionType.TOOL_CALL_STREAMING
		) {
			return showToolCallInProgress;
		}

		if (section.type === AgenticSectionType.REASONING_PENDING) {
			return showThoughtInProgress;
		}

		return false;
	}

	function isExpanded(section: AgenticSection): boolean {
		if (expandedStates[section.id] !== undefined) {
			return expandedStates[section.id];
		}

		return getDefaultExpanded(section);
	}

	function toggleExpanded(section: AgenticSection) {
		const currentState = isExpanded(section);

		expandedStates[section.id] = !currentState;
	}

	function buildTurnAgenticTimings(stats: ChatMessageAgenticTurnStats): ChatMessageAgenticTimings {
		return {
			turns: 1,
			toolCallsCount: stats.toolCalls.length,
			toolsMs: stats.toolsMs,
			toolCalls: stats.toolCalls,
			llm: stats.llm
		};
	}
</script>

{#snippet renderMinimalInlineStatus(label: string)}
	<div
		class="llampart-inline-processing-status llampart-agentic-inline-status"
		role="status"
		aria-label={label}
	>
		<span
			class="llampart-inline-processing-status__symbol llampart-inline-processing-status__symbol--animated"
			aria-hidden="true"
		>
			•
		</span>
		<span class="llampart-inline-processing-status__label">{label}</span>
	</div>
{/snippet}

{#snippet renderSection(section: (typeof sectionsParsed)[number], index: number)}
	{#if !shouldRenderAgenticPanel(section)}
		<!-- Hidden by Minimalistic Reasoning/Tools mode. -->
	{:else if section.type === AgenticSectionType.TEXT}
		<div class="agentic-text">
			<MarkdownContent
				class="llampart-assistant-markdown"
				allowMathFrames
				allowCharts
				allowDiagrams
				{isStreaming}
				chartLimit={Math.max(
					0,
					MAX_MESSAGE_CHARTS -
						sectionsParsed
							.slice(0, index)
							.filter((section) => section.type === AgenticSectionType.TEXT)
							.reduce((count, section) => count + scanChartFences(section.content).count, 0)
				)}
				content={section.content}
				sourceContext={section.sourceContext}
				motionIdentity={section.motionIdentity}
				diagramLimit={Math.max(
					0,
					MAX_MESSAGE_DIAGRAMS -
						sectionsParsed
							.slice(0, index)
							.filter((section) => section.type === AgenticSectionType.TEXT)
							.reduce((count, section) => count + scanMermaidFences(section.content).count, 0)
				)}
				attachments={message?.extra}
			/>
		</div>
	{:else if section.type === AgenticSectionType.TOOL_CALL_STREAMING}
		{@const streamingIcon = Loader2}
		{@const streamingIconClass = isStreaming ? 'h-4 w-4 animate-spin' : 'h-4 w-4'}

		<CollapsibleContentBlock
			open={isExpanded(section)}
			class="my-2"
			icon={streamingIcon}
			iconClass={streamingIconClass}
			title={section.toolName || t('messages.agenticToolCall')}
			subtitle={isStreaming ? '' : t('messages.agenticIncomplete')}
			{isStreaming}
			onToggle={() => toggleExpanded(section)}
		>
			<div class="pt-3">
				<div class="my-3 flex items-center gap-2 text-xs text-muted-foreground">
					<span>{t('messages.agenticArguments')}</span>

					{#if isStreaming}
						<Loader2 class="h-3 w-3 animate-spin" />
					{/if}
				</div>
				{#if section.toolArgs}
					<SyntaxHighlightedCode
						code={formatJsonPretty(section.toolArgs)}
						motionIdentity={`${section.id}:arguments`}
						{isStreaming}
						language={FileTypeText.JSON}
						maxHeight="20rem"
						class="text-xs"
					/>
				{:else if isStreaming}
					<div class="rounded bg-muted/30 p-2 text-xs text-muted-foreground italic">
						{t('messages.agenticReceivingArguments')}
					</div>
				{:else}
					<div class="rounded bg-yellow-500/10 p-2 text-xs text-yellow-600 italic">
						{t('messages.agenticResponseTruncated')}
					</div>
				{/if}
			</div>
		</CollapsibleContentBlock>
	{:else if section.type === AgenticSectionType.TOOL_CALL || section.type === AgenticSectionType.TOOL_CALL_PENDING}
		{@const isPending = section.type === AgenticSectionType.TOOL_CALL_PENDING}
		{@const isActivePending = isPending && isStreaming}
		{@const toolIcon = isActivePending ? Loader2 : Wrench}
		{@const toolIconClass = isActivePending ? 'h-4 w-4 animate-spin' : 'h-4 w-4'}

		<CollapsibleContentBlock
			open={isExpanded(section)}
			class="my-2"
			icon={toolIcon}
			iconClass={toolIconClass}
			title={section.toolName || ''}
			subtitle={isActivePending ? t('messages.agenticExecuting') : undefined}
			isStreaming={isActivePending}
			onToggle={() => toggleExpanded(section)}
		>
			{#if section.toolArgs && section.toolArgs !== '{}'}
				<div class="pt-3">
					<div class="my-3 text-xs text-muted-foreground">{t('messages.agenticArguments')}</div>

					<SyntaxHighlightedCode
						code={formatJsonPretty(section.toolArgs)}
						motionIdentity={`${section.id}:arguments`}
						isStreaming={isActivePending}
						language={FileTypeText.JSON}
						maxHeight="20rem"
						class="text-xs"
					/>
				</div>
			{/if}

			<div class="pt-3">
				<div class="my-3 flex items-center gap-2 text-xs text-muted-foreground">
					<span>{t('messages.agenticResult')}</span>

					{#if isActivePending}
						<Loader2 class="h-3 w-3 animate-spin" />
					{/if}
				</div>
				{#if section.toolResult}
					<div
						class="overflow-auto rounded-lg border border-border bg-muted p-4"
						use:contentEntrance={{
							policy: motionPolicy,
							identity: `${message.convId}:${section.id}:result`,
							ready: true,
							kind: 'tool-result',
							seen: entranceReceipts,
							historical: isHistoricalPresentation(presentation, {
								live: section.resultMessageId
									? chatStore.isLiveMessage(section.resultMessageId)
									: undefined
							})
						}}
					>
						{#each section.parsedLines as line, i (i)}
							<div class="font-mono text-xs leading-relaxed whitespace-pre-wrap">{line.text}</div>
							{#if line.image}
								<img
									src={line.image.base64Url}
									alt={line.image.name}
									class="mt-2 mb-2 h-auto max-w-full rounded-lg"
									loading="lazy"
									use:imageEntrance={{
										policy: motionPolicy,
										identity: `${message.convId}:${section.id}:${line.image.name}:${i}`,
										ready: false,
										kind: 'image',
										seen: entranceReceipts,
										historical: isHistoricalPresentation(presentation, {
											live: section.resultMessageId
												? chatStore.isLiveMessage(section.resultMessageId)
												: undefined
										})
									}}
								/>
							{/if}
						{/each}
					</div>
				{:else if isPending}
					<div class="rounded bg-muted/30 p-2 text-xs text-muted-foreground italic">
						{t('messages.agenticWaitingForResult')}
					</div>
				{/if}
			</div>
		</CollapsibleContentBlock>
	{:else if section.type === AgenticSectionType.REASONING || section.type === AgenticSectionType.REASONING_PENDING}
		{@const pendingReasoning = section.type === AgenticSectionType.REASONING_PENDING && isStreaming}
		{@const reasoningTitle = pendingReasoning
			? t('messages.agenticReasoningStreaming')
			: t('messages.agenticReasoning')}
		{@const reasoningSubtitle =
			section.type === AgenticSectionType.REASONING_PENDING && !isStreaming
				? t('messages.agenticIncomplete')
				: ''}

		<CollapsibleContentBlock
			open={isExpanded(section)}
			class="my-2"
			icon={Brain}
			title={reasoningTitle}
			subtitle={reasoningSubtitle}
			{isStreaming}
			onToggle={() => toggleExpanded(section)}
		>
			<div class="pt-3">
				<ReasoningContent
					content={section.content}
					identity={section.motionIdentity}
					visible={isExpanded(section)}
					isStreaming={pendingReasoning}
					markdown={renderReasoningContentAsMarkdown}
					attachments={message?.extra}
				/>
			</div>
		</CollapsibleContentBlock>
	{/if}
{/snippet}

<div
	use:reserveFooter
	class="agentic-content llampart-assistant-message"
	class:minimal-agentic-mode={minimalAgenticIndicators}
>
	{#if waiting && !preparingForm}
		{@render renderMinimalInlineStatus(t('messages.statsGenerationWaiting'))}
	{/if}
	{#if showMinimalInlineStatuses}
		<div class="minimal-agentic-inline-statuses" aria-live="polite">
			{#if showMinimalReasoningStatus}
				{@render renderMinimalInlineStatus(t('messages.minimalReasoningStatus'))}
			{/if}

			{#if showMinimalToolsStatus}
				{@render renderMinimalInlineStatus(t('messages.minimalToolsStatus'))}
			{/if}
		</div>
	{/if}

	{#if !minimalAgenticIndicators && highlightTurns && turnGroups.length > 1}
		{#each turnGroups as turn, turnIndex (turnIndex)}
			{@const turnStats = message?.timings?.agentic?.perTurn?.[turnIndex]}
			<div
				class="agentic-turn my-2 hover:bg-muted/80"
				data-llampart-decorative-transition
				use:reserveFooter={'.turn-stats'}
			>
				<span class="agentic-turn-label">{t('messages.agenticTurn')} {turnIndex + 1}</span>
				{#each turn.sections as section, sIdx (section.id)}
					{@render renderSection(section, turn.flatIndices[sIdx])}
				{/each}
				{#if turnStats}
					<div class="turn-stats">
						<ChatMessageStatistics
							promptTokens={turnStats.llm.prompt_n}
							promptMs={turnStats.llm.prompt_ms}
							predictedTokens={turnStats.llm.predicted_n}
							predictedMs={turnStats.llm.predicted_ms}
							agenticTimings={turnStats.toolCalls.length > 0
								? buildTurnAgenticTimings(turnStats)
								: undefined}
							initialView={ChatMessageStatsView.GENERATION}
							hideSummary
						/>
					</div>
				{/if}
			</div>
		{/each}
	{:else}
		{#each sectionsParsed as section, index (section.id)}
			{@render renderSection(section, index)}
		{/each}
	{/if}

	{#if preparingForm}
		<div class="llampart-inline-processing-status" role="status">
			{t('interactiveForms.preparing')}
		</div>
	{/if}

	{#if formMessage}
		<InteractiveFormBlock message={formMessage} />
	{/if}

	{#if pendingPermission && !permissionDismissed}
		<ChatMessageActionCardPermissionRequest
			toolName={pendingPermission.toolName}
			serverLabel={pendingPermission.serverLabel}
			onDecision={handlePermission}
		/>
	{/if}

	{#if footer}
		<div class="agentic-footer-slot">
			{@render footer()}
		</div>
	{/if}
</div>

<style>
	.llampart-assistant-message {
		color: var(--llampart-assistant-message-foreground);
	}

	.agentic-content {
		position: relative;
		display: flex;
		flex-direction: column;
		gap: 0.5rem;
		width: 100%;
		min-width: 0;
		max-width: var(--llampart-chat-message-max-width);
		border: 1px solid var(--llampart-assistant-message-border-color);
		border-radius: var(--llampart-message-shell-radius);
		padding: 1rem;
	}

	.minimal-agentic-inline-statuses {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		width: 100%;
		gap: 0.25rem;
		margin: 0 0 0.5rem;
		pointer-events: none;
	}

	.llampart-agentic-inline-status {
		max-width: 100%;
	}

	.agentic-text {
		width: 100%;
		min-width: 0;
	}

	/* llampart-assistant-markdown-top-edge-alignment */
	.agentic-text :global(.llampart-assistant-markdown > :first-child),
	.agentic-text :global(.llampart-assistant-markdown p:first-child),
	.agentic-text :global(.llampart-assistant-markdown h1:first-child),
	.agentic-text :global(.llampart-assistant-markdown h2:first-child),
	.agentic-text :global(.llampart-assistant-markdown h3:first-child),
	.agentic-text :global(.llampart-assistant-markdown h4:first-child),
	.agentic-text :global(.llampart-assistant-markdown h5:first-child),
	.agentic-text :global(.llampart-assistant-markdown h6:first-child),
	.agentic-text :global(.llampart-assistant-markdown ul:first-child),
	.agentic-text :global(.llampart-assistant-markdown ol:first-child),
	.agentic-text :global(.llampart-assistant-markdown blockquote:first-child),
	.agentic-text :global(.llampart-assistant-markdown pre:first-child),
	.agentic-text :global(.llampart-assistant-markdown table:first-child) {
		margin-top: 0 !important;
	}

	/* llampart-minimalistic-first-markdown-top-edge */
	.minimal-agentic-mode .agentic-text :global(.markdown-content > :first-child),
	.minimal-agentic-mode .agentic-text :global(.markdown-user-content > :first-child),
	.minimal-agentic-mode .agentic-text :global(p:first-child),
	.minimal-agentic-mode .agentic-text :global(h1:first-child),
	.minimal-agentic-mode .agentic-text :global(h2:first-child),
	.minimal-agentic-mode .agentic-text :global(h3:first-child),
	.minimal-agentic-mode .agentic-text :global(h4:first-child),
	.minimal-agentic-mode .agentic-text :global(h5:first-child),
	.minimal-agentic-mode .agentic-text :global(h6:first-child),
	.minimal-agentic-mode .agentic-text :global(ul:first-child),
	.minimal-agentic-mode .agentic-text :global(ol:first-child),
	.minimal-agentic-mode .agentic-text :global(blockquote:first-child),
	.minimal-agentic-mode .agentic-text :global(pre:first-child),
	.minimal-agentic-mode .agentic-text :global(table:first-child) {
		margin-top: 0 !important;
	}
	/* /llampart-minimalistic-first-markdown-top-edge */

	.agentic-turn {
		position: relative;
		border: 1.5px dashed var(--llampart-agentic-turn-border-color);
		border-radius: 0.75rem;
		padding: 1rem;
		transition: background var(--llampart-motion-agentic-hover);
	}

	.agentic-turn-label {
		position: absolute;
		top: -1rem;
		left: 0.75rem;
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.125rem 0.375rem;
		background-color: var(--background);
		border: 1px solid color-mix(in oklch, var(--border) 70%, transparent);
		border-radius: 0.375rem;
		box-shadow: none;
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.7);
		line-height: 1rem;
		font-weight: 400;
		color: var(--muted-foreground);
		text-transform: uppercase;
		letter-spacing: 0.05em;
		white-space: nowrap;
	}

	.turn-stats {
		margin-top: 0.75rem;
		padding-top: 0.5rem;
		border-top: 1px solid hsl(var(--muted) / 0.5);
	}

	.agentic-footer-slot {
		margin-top: 0.375rem;
		padding-top: 0.125rem;
		border-top: 0;
	}
</style>
