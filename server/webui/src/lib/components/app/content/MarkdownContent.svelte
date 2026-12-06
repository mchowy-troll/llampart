<script lang="ts">
	import type { Root as HastRoot, RootContent as HastRootContent } from 'hast';
	import type { Root as MdastRoot } from 'mdast';
	import { browser } from '$app/env';
	import { getAllContexts, onDestroy, setContext, tick, untrack } from 'svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import * as Dialog from '$lib/components/ui/dialog';
	import * as Tooltip from '$lib/components/ui/tooltip';
	import { buttonVariants } from '$lib/components/ui/button';
	import './visualization-frame.css';
	import './code-block.css';
	import { codeFileFormat, downloadCodeFromAction } from '$lib/markdown/code-download';
	import { loadHighlightThemeCss } from '$lib/utils/syntax-highlighting';
	import { copyCodeToClipboard, copyTableToClipboard } from '$lib/utils/clipboard';
	import { toast } from 'svelte-sonner';
	import { downloadChartBlob } from '$lib/charts/chart-csv';
	import { tableCsv, tableCsvFilename } from '$lib/markdown/table-csv';
	import { mathFrames } from '$lib/markdown/math-frames';
	import { isClosedMathNode, markIncompleteMath } from '$lib/markdown/math-blocks';
	import { hasRenderableMath, preprocessLaTeX } from '$lib/utils/latex-protection';
	import {
		getMarkdownFallbackText,
		getSafeImageFallbackLinkUrl
	} from '$lib/utils/content-fallback';
	import { detectIncompleteCodeBlock, type IncompleteCodeBlock } from '$lib/utils/code';
	import type { MarkdownProcessor } from '$lib/markdown/markdown-runtime';
	import {
		detectIncompleteMathBlock,
		detectIncompleteChartBlock,
		detectIncompleteMermaidBlock,
		detectIncompleteVisualizationOpening
	} from '$lib/markdown/markdown-streaming-policy';
	import {
		MARKDOWN_PRESENTATION_SELECTORS,
		MARKDOWN_RENDERED_CODE_BLOCK_CLASS,
		MARKDOWN_RENDERED_CODE_PREVIEW_BUTTON_CLASS,
		buildMarkdownRenderedPreviewHtml,
		getCodeInfoFromActionTarget,
		isMarkdownCodeNode,
		renderMarkdownRenderedCodeBlockShell
	} from '$lib/markdown/markdown-presentation';
	import '$styles/katex-custom.scss';
	import {
		IMAGE_NOT_ERROR_BOUND_SELECTOR,
		DATA_ERROR_BOUND_ATTR,
		DATA_ERROR_HANDLED_ATTR,
		BOOL_TRUE_STRING,
		SETTINGS_KEYS
	} from '$lib/constants';
	import { UrlProtocol } from '$lib/enums';
	import ActionIconsCodeBlock from '$lib/components/app/actions/ActionIconsCodeBlock.svelte';
	import DialogCodePreview from '$lib/components/app/dialogs/DialogCodePreview.svelte';
	import { createAutoScrollController } from '$lib/hooks/use-auto-scroll.svelte';
	import type { DatabaseMessageExtra } from '$lib/types/database';
	import { config } from '$lib/stores/settings.svelte';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	import { RenderedTextLedger, sameTextTemplate } from '$lib/motion/rendered-text';
	import { textReveal } from '$lib/motion/text-reveal';
	import { markdownContentEntrance } from '$lib/motion/markdown-content';
	import {
		entryReady,
		getConversationEntry,
		entryVisualization
	} from '$lib/motion/conversation-entry.svelte';
	import { readMotionDuration, readMotionEasing } from '$lib/motion/timing';
	import {
		textTemplate,
		mapText,
		TextSourceCache,
		type TextTemplate
	} from '$lib/markdown/text-provenance';
	import { motionIdentityKey, type MotionIdentity, type RenderCommit } from '$lib/motion/types';
	import { captureSourceSelection, type SourceSelection } from '$lib/motion/selection';
	import { captureSourceFocus } from '$lib/motion/focus';
	import { settledPresentationHtml } from '$lib/motion/serialization';
	import {
		getMessagePresentation,
		isHistoricalPresentation
	} from '$lib/contexts/message-presentation.context';
	import { chatStore } from '$lib/stores/chat.svelte';
	// Keep the small frame owners available immediately; their engines stay lazy.
	import ChartBlock from './ChartBlock.svelte';
	import DiagramBlock from './DiagramBlock.svelte';
	import { t } from '$lib/i18n';
	import { portalToBody } from '$lib/utils/portal-to-body';
	import VisualizationFallback from './VisualizationFallback.svelte';
	import { adjacentDiagramTitle } from '$lib/diagrams/diagram-title';
	import { MAX_DIAGRAM_SOURCE } from '$lib/diagrams/mermaid-policy';
	import {
		MERMAID_LANGUAGE,
		MAX_MESSAGE_DIAGRAMS,
		preprocessMermaidMarkdown,
		withoutClosedMermaidFences,
		isMermaidNode,
		isClosedMermaidNode
	} from '$lib/markdown/mermaid-blocks';
	import {
		CHART_LANGUAGE,
		MAX_MESSAGE_CHARTS,
		MAX_CHART_SOURCE_BYTES,
		preprocessChartMarkdown,
		withoutClosedChartFences,
		isChartNode,
		isClosedChartNode
	} from '$lib/markdown/chart-blocks';
	import type { ChartResult } from '$lib/charts/chart-schema';
	import type { MessageContentSource, VisualizationSource } from '$lib/types/visualization-source';
	import { diagnostic } from '$lib/visualizations/diagnostics';
	import {
		VISUALIZATION_REPAIR_CONTEXT,
		type VisualizationRepairContext
	} from '$lib/visualizations/repair-context';

	interface Props {
		attachments?: DatabaseMessageExtra[];
		content: string;
		sourceContext?: MessageContentSource;
		class?: string;
		disableMath?: boolean;
		/** Opt in only for the visible assistant answer, not other Markdown contexts. */
		allowMathFrames?: boolean;
		inheritTypography?: boolean;
		allowCharts?: boolean;
		allowDiagrams?: boolean;
		isStreaming?: boolean;
		motionIdentity?: MotionIdentity;
		motionVisible?: boolean;
		plainText?: boolean;
		baselineOnMount?: boolean;
		chartLimit?: number;
		diagramLimit?: number;
	}

	type MarkdownBlock = {
		id: string;
		contentHash?: string;
		template?: TextTemplate;
	} & (
		| { kind: 'html'; html: string }
		| { kind: 'chart'; chart: { result?: ChartResult; source: string } }
		| { kind: 'diagram'; source: string; allowed: boolean; title?: string }
	);

	let {
		content,
		sourceContext,
		attachments,
		class: className = '',
		disableMath = false,
		allowMathFrames = false,
		inheritTypography = false,
		allowCharts = false,
		allowDiagrams = false,
		isStreaming = false,
		motionIdentity,
		motionVisible = true,
		plainText = false,
		baselineOnMount = false,
		chartLimit = MAX_MESSAGE_CHARTS,
		diagramLimit = MAX_MESSAGE_DIAGRAMS
	}: Props = $props();
	let chartsActive = $derived(allowCharts && config().chartsEnabled);
	const messagePresentation = getMessagePresentation();
	const motionPolicy = getMotionPolicy();
	const conversationEntry = getConversationEntry();
	let textLedger = $state.raw(new RenderedTextLedger());
	let timedLedger: RenderedTextLedger | undefined;
	const provenanceCache = new TextSourceCache();
	const entranceReceipts = messagePresentation?.contentEntrances ?? new SvelteSet<string>();
	let selectedLedgerIdentity = '';
	// Pipeline-only latch: reset on identity change, committed once per baseline.
	// It must not schedule another render or replay baselineOnMount.
	let baselineCommitted = false;
	let highlightReady = $state(false);
	let revealActive = $derived(isStreaming && motionVisible && !!(motionIdentity ?? sourceContext));
	let presentationMessageId = $derived((motionIdentity ?? sourceContext)?.messageId);
	let historical = $derived(
		isHistoricalPresentation(messagePresentation, {
			// A new continuation may be grouped under a restored assistant bubble.
			live:
				messagePresentation?.historical && presentationMessageId
					? chatStore.isLiveMessage(presentationMessageId)
					: undefined
		})
	);
	let diagramsActive = $derived(allowDiagrams && config().diagramsEnabled);
	setContext<VisualizationRepairContext>(VISUALIZATION_REPAIR_CONTEXT, {
		available: () => sourceContext?.origin === 'assistant-message-content' && !isStreaming,
		owns: (source) =>
			source.origin === 'assistant-message-content' &&
			source.field === 'content' &&
			sourceContext?.origin === source.origin &&
			sourceContext.field === source.field &&
			sourceContext.conversationId === source.conversationId &&
			sourceContext.messageId === source.messageId &&
			content === source.originalContent,
		resolve: (element) => getVisualizationSource(element)
	});

	let containerRef = $state<HTMLDivElement>();
	const mathContext = getAllContexts();
	interface Snapshot extends RenderCommit<MarkdownBlock> {
		revision: number;
		ledgerKey: string;
		selection?: SourceSelection;
		focus?: string;
		blocks: MarkdownBlock[];
		tail: string;
		tailTemplate?: TextTemplate;
		fallback: string;
		code: IncompleteCodeBlock | null;
		visualization: boolean;
		opening: boolean;
		codeHtml: string;
	}
	const emptySnapshot = (): Snapshot => ({
		identity: { conversationId: '', messageId: '', sectionId: '' },
		ledgerKey: '',
		active: false,
		revision: 0,
		blocks: [],
		tail: '',
		fallback: '',
		code: null,
		visualization: false,
		opening: false,
		codeHtml: ''
	});
	let renderCommit = $state.raw<Snapshot>(emptySnapshot());
	// Entrance identities change with the committed HTML, never during async preparation.
	const ledgerIdentity = $derived(renderCommit.ledgerKey);
	let renderedBlocks = $derived(renderCommit.blocks);
	let unstableBlockHtml = $derived(renderCommit.tail);
	let markdownFallbackText = $derived(renderCommit.fallback);
	let incompleteCodeBlock = $derived(renderCommit.code);
	let incompleteVisualizationBlock = $derived(renderCommit.visualization);
	let pendingVisualizationOpening = $derived(renderCommit.opening);
	let streamingHighlightedHtml = $derived(renderCommit.codeHtml);
	let streamingHighlightRequestId = 0;
	let highlightThemeRequestId = 0;
	let previewDialogOpen = $state(false);
	let previewCode = $state('');
	let previewLanguage = $state('text');
	let tablePreviewDialogOpen = $state(false);
	let tablePreviewHtml = $state('');
	let tablePreviewTrigger: HTMLButtonElement | null = null;
	let markdownRenderedPreviewDialogOpen = $state(false);
	let markdownRenderedPreviewHtml = $state('');
	let tableTooltipOpen = $state(false);
	let tableTooltipLabel = $state('');
	let tableTooltipAnchorStyle = $state('');
	let streamingCodeScrollContainer = $state<HTMLDivElement>();
	let activeTableTooltipButton: HTMLButtonElement | null = null;
	let tableTooltipTimer: ReturnType<typeof setTimeout> | undefined;

	// Auto-scroll controller for streaming code block content
	const streamingAutoScroll = createAutoScrollController();

	let pendingMarkdown: string | null = null;
	let isProcessing = false;
	let markdownRevision = 0;
	let destroyed = false;

	// Per-instance transform cache, avoids re-transforming stable blocks during streaming
	// Garbage collected when component is destroyed (on conversation change)
	const transformCache = new SvelteMap<string, TextTemplate>();
	const chartCache = new SvelteMap<string, ChartResult>();
	let previousContent = '';
	let previousRenderPolicy = '';

	const themeStyleId = browser
		? `highlight-theme-${(window.idxThemeStyle = (window.idxThemeStyle ?? 0) + 1)}`
		: '';

	let markdownRuntimePromise: Promise<typeof import('$lib/markdown/markdown-runtime')> | null =
		null;

	function loadMarkdownRuntime() {
		markdownRuntimePromise ??= import('$lib/markdown/markdown-runtime');

		return markdownRuntimePromise;
	}

	async function createProcessor(
		markdown: string,
		normalizedSource = normalizeMarkdown(markdown)
	): Promise<MarkdownProcessor> {
		const enableMath = !disableMath && hasRenderableMath(markdown);
		const { createMarkdownProcessor } = await loadMarkdownRuntime();

		return createMarkdownProcessor({
			attachments,
			disableMath: !enableMath,
			source: normalizedSource,
			provenanceCache
		});
	}

	function renderPolicyKey() {
		return `${allowCharts}:${allowDiagrams}:${chartsActive}:${diagramsActive}:${chartLimit}:${diagramLimit}:${disableMath}:${isStreaming}:${plainText}`;
	}

	/** Identify a live visualization, not an HTML/unstable block or a portalled preview. */
	function mountedVisualization(element: HTMLElement) {
		if (!containerRef?.isConnected || !element.isConnected) return null;
		const wrapper = element.closest<HTMLElement>('.markdown-block');
		if (
			!wrapper ||
			wrapper.parentElement !== containerRef ||
			wrapper.classList.contains('markdown-block--unstable') ||
			wrapper.classList.contains('markdown-block--fallback')
		)
			return null;
		const matches = renderedBlocks.flatMap((block, index) =>
			block.id === wrapper.dataset.blockId ? [{ block, index }] : []
		);
		if (matches.length !== 1) return null;
		const { block, index } = matches[0];
		if (block.kind === 'html') return null;
		const selector =
			block.kind === 'chart'
				? '.llampart-chart-frame, .llampart-chart-fallback'
				: '.llampart-diagram-frame, .llampart-diagram-fallback';
		const frame = wrapper.querySelector<HTMLElement>(selector);
		if (
			!frame ||
			frame.closest('.markdown-block') !== wrapper ||
			(!frame.contains(element) && !element.contains(frame))
		)
			return null;
		return { wrapper, frame, block, index };
	}

	/** Resolve a frozen original-content descriptor on demand; never writes to storage. */
	export async function getVisualizationSource(
		element: HTMLElement
	): Promise<VisualizationSource | null> {
		if (!browser || !(element instanceof HTMLElement) || destroyed) return null;
		const owner = sourceContext;
		if (
			owner?.origin !== 'assistant-message-content' ||
			owner.field !== 'content' ||
			!owner.conversationId ||
			!owner.messageId
		)
			return null;
		const ownership: MessageContentSource = { ...owner };
		const originalContent = content;
		const revision = markdownRevision;
		const policy = renderPolicyKey();
		const container = containerRef;
		const mounted = mountedVisualization(element);
		if (!mounted) return null;
		// Copy primitives: $state may deeply proxy blocks, so object identity is not evidence.
		const { wrapper, frame, index } = mounted;
		const { id, kind, contentHash } = mounted.block;
		const source =
			mounted.block.kind === 'chart' ? mounted.block.chart.source : mounted.block.source;
		const sourceLimit = kind === 'chart' ? MAX_CHART_SOURCE_BYTES : MAX_DIAGRAM_SOURCE;
		if (source.length > sourceLimit) return null;
		if (new TextEncoder().encode(source).byteLength > sourceLimit) return null;
		const current = () => {
			if (
				destroyed ||
				isStreaming ||
				isProcessing ||
				pendingMarkdown !== null ||
				markdownFallbackText ||
				markdownRevision !== revision ||
				containerRef !== container ||
				content !== originalContent ||
				previousContent !== originalContent ||
				renderPolicyKey() !== policy ||
				previousRenderPolicy !== policy ||
				sourceContext?.origin !== ownership.origin ||
				sourceContext.field !== ownership.field ||
				sourceContext.conversationId !== ownership.conversationId ||
				sourceContext.messageId !== ownership.messageId
			)
				return false;
			const live = mountedVisualization(element);
			return (
				!!live &&
				live.wrapper === wrapper &&
				live.frame === frame &&
				live.index === index &&
				live.block.id === id &&
				live.block.kind === kind &&
				live.block.contentHash === contentHash &&
				(live.block.kind === 'chart' ? live.block.chart.source : live.block.source) === source
			);
		};
		if (!current()) return null;
		try {
			// Flush queued prop/effect/DOM updates before loading or parsing anything.
			await tick();
			if (!current()) return null;
			const [runtime, locator] = await Promise.all([
				loadMarkdownRuntime(),
				import('$lib/markdown/visualization-source')
			]);
			if (!current()) return null;
			const processor = await runtime.createMarkdownProcessor({
				attachments,
				disableMath: disableMath || !hasRenderableMath(originalContent)
			});
			if (!current()) return null;
			const normalizedContent = normalizeMarkdown(originalContent);
			const originalAst = processor.parse(originalContent) as MdastRoot;
			const normalizedAst = processor.parse(normalizedContent) as MdastRoot;
			const node = normalizedAst.children[index];
			if (
				!node ||
				getHastNodeId(node as HastRootContent, index) !== id ||
				getMdastNodeHash(node, index) !== contentHash ||
				!(kind === 'chart' ? isChartNode(node) : isMermaidNode(node))
			)
				return null;
			const result = locator.locateVisualizationSource({
				originalContent,
				normalizedContent,
				originalAst,
				normalizedAst,
				sourceContext: ownership,
				nodeIndex: index,
				kind,
				source
			});
			return current() &&
				result &&
				result.exactOriginalFence === originalContent.slice(result.rawStart, result.rawEnd)
				? result
				: null;
		} catch {
			return null;
		}
	}

	/**
	 * Removes click event listeners from copy and preview buttons.
	 * Called on component destroy.
	 */
	function cleanupEventListeners() {
		closeTableTooltip();
		if (!containerRef) return;

		const copyButtons = containerRef.querySelectorAll<HTMLButtonElement>(
			MARKDOWN_PRESENTATION_SELECTORS.copyCodeButton
		);
		for (const button of containerRef.querySelectorAll(
			MARKDOWN_PRESENTATION_SELECTORS.downloadCodeButton
		)) {
			button.removeEventListener('click', handleCodeDownloadClick);
		}
		const previewButtons = containerRef.querySelectorAll<HTMLButtonElement>(
			MARKDOWN_PRESENTATION_SELECTORS.previewCodeButton
		);
		const tablePreviewButtons = containerRef.querySelectorAll<HTMLButtonElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tablePreviewButton
		);
		const tableCopyButtons = containerRef.querySelectorAll<HTMLButtonElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tableCopyButton
		);
		const tableCsvButtons = containerRef.querySelectorAll<HTMLButtonElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tableCsvButton
		);

		for (const button of copyButtons) {
			button.removeEventListener('click', handleCopyClick);
		}

		for (const button of previewButtons) {
			button.removeEventListener('click', handlePreviewClick);
		}

		for (const button of tablePreviewButtons) {
			button.removeEventListener('click', handleTablePreviewClick);
			button.removeEventListener('pointerenter', handleTableTooltipEnter);
			button.removeEventListener('pointerleave', handleTableTooltipLeave);
			button.removeEventListener('focus', handleTableTooltipFocus);
			button.removeEventListener('blur', handleTableTooltipBlur);
		}

		for (const button of [...tableCopyButtons, ...tableCsvButtons]) {
			button.removeEventListener('click', handleTableCopyClick);
			button.removeEventListener('click', handleTableCsvClick);
			button.removeEventListener('pointerenter', handleTableTooltipEnter);
			button.removeEventListener('pointerleave', handleTableTooltipLeave);
			button.removeEventListener('focus', handleTableTooltipFocus);
			button.removeEventListener('blur', handleTableTooltipBlur);
		}
	}

	/**
	 * Removes this component's highlight.js theme style from the document head.
	 * Called on component destroy to clean up injected styles.
	 */
	function cleanupHighlightTheme() {
		if (!browser) return;

		const existingTheme = document.getElementById(themeStyleId);
		existingTheme?.remove();
	}

	/**
	 * Loads the highlight.js theme CSS.
	 * Injects a scoped style element into the document head.
	 */
	async function loadHighlightTheme() {
		if (!browser) return;
		const request = ++highlightThemeRequestId;
		const css = await loadHighlightThemeCss();
		if (destroyed || request !== highlightThemeRequestId) return;
		const style = document.createElement('style');
		style.id = themeStyleId;
		style.textContent = css;
		document.getElementById(themeStyleId)?.remove();
		document.head.appendChild(style);
		highlightReady = true;
	}

	async function streamingTemplate(
		markdown: string,
		block: IncompleteCodeBlock
	): Promise<TextTemplate> {
		const requestId = ++streamingHighlightRequestId;
		const processor = await createProcessor(markdown, markdown);
		const ast = processor.parse(markdown) as MdastRoot;
		const child = ast.children.findLast((node) => node.type === 'code');
		if (!child) throw new Error('Missing streaming code AST');
		const root = (await processor.run({ type: 'root', children: [child] })) as HastRoot;
		let code: HastRootContent | undefined;
		const find = (node: HastRoot | HastRootContent) => {
			if (node.type === 'element' && node.tagName === 'code') code = node;
			else if ('children' in node) for (const child of node.children) find(child);
		};
		find(root);
		if (!code || requestId !== streamingHighlightRequestId || !markdown.endsWith(block.code))
			throw new Error('Stale streaming code');
		const template = textTemplate({ type: 'root', children: [code] }, markdown, (tree) =>
			processor.stringify(tree)
		);
		return {
			...template,
			html: template.html.replace(/^<code[^>]*>/, '').replace(/<\/code>$/, '')
		};
	}

	function selectLedger() {
		const identity =
			motionIdentity ??
			(sourceContext
				? {
						conversationId: sourceContext.conversationId,
						messageId: sourceContext.messageId,
						sectionId: sourceContext.field
					}
				: null);
		const key = identity ? motionIdentityKey(identity) : '';
		if (key !== selectedLedgerIdentity) {
			textLedger.finish();
			textLedger = messagePresentation?.motionLedgers?.get(key) ?? new RenderedTextLedger();
			messagePresentation?.motionLedgers?.set(key, textLedger);
			selectedLedgerIdentity = key;
			baselineCommitted = false;
			previousContent = '';
			previousRenderPolicy = '';
			streamingAutoScroll.reset(key);
		}
		return { key, identity };
	}
	async function prepareRestoredBaseline(current: () => boolean) {
		const { identity } = selectLedger();
		if (!identity || baselineCommitted || baselineOnMount || !isStreaming) return;
		const initial = messagePresentation?.initialSources?.get(identity.messageId);
		const source =
			identity.sectionId === 'reasoningContent' ? initial?.reasoningContent : initial?.content;
		if (!source) return;
		const processor = await createProcessor(source);
		const normalized = normalizeMarkdown(source);
		const ast = processor.parse(normalized) as MdastRoot;
		ast.children = ast.children.filter(
			(node) =>
				!(allowCharts && isChartNode(node)) &&
				!(allowDiagrams && isMermaidNode(node)) &&
				!isMarkdownCodeNode(node)
		);
		const tree = (await processor.run(ast)) as HastRoot;
		if (!current()) return;
		const baseline = textTemplate(tree, normalized, (root) => processor.stringify(root));
		textLedger.begin(performance.now(), false, 0, 'static');
		textLedger.render(baseline);
	}
	function publishSnapshot(next: Partial<Snapshot>, tail?: TextTemplate, code?: TextTemplate) {
		const previousKey = motionIdentityKey(renderCommit.identity);
		let selection = containerRef
			? captureSourceSelection(containerRef, textLedger.leaves)
			: undefined;
		let focus = containerRef ? captureSourceFocus(containerRef) : undefined;
		const { key, identity } = selectLedger();
		if (containerRef && timedLedger !== textLedger) {
			textLedger.setBaseDuration(
				readMotionDuration(containerRef, 'text-reveal'),
				readMotionDuration(containerRef, 'layout-min')
			);
			textLedger.easing = readMotionEasing(containerRef, 'text-easing');
			timedLedger = textLedger;
		}
		if (key !== previousKey) {
			selection = undefined;
			focus = undefined;
		}
		const active =
			revealActive && motionPolicy.allows('textReveal') && (!baselineOnMount || baselineCommitted);
		const blocks = next.blocks ?? [];
		const templates = [
			...blocks.flatMap((block) => (block.template ? [block.template] : [])),
			...(tail ? [tail] : []),
			...(code ? [code] : [])
		];
		for (const template of templates) {
			if (!textLedger.wasVisible(template)) continue;
			for (const match of template.html.matchAll(/data-motion-content-id="([^"]+)"/g))
				entranceReceipts.add(`${key}:${match[1]}`);
		}
		const size = active ? textLedger.countNew(templates) : 0;
		// Metadata and destination HTML are computed before the single DOM commit.
		textLedger.begin(
			performance.now(),
			active,
			size,
			revealActive ? 'active' : selection ? 'selection' : 'static',
			motionPolicy.allows('textReveal')
		);
		const previous = new Map(renderedBlocks.map((block) => [block.id, block]));
		const reused = new SvelteSet<MarkdownBlock>();
		const reuseTail =
			!!tail && key === previousKey && sameTextTemplate(renderCommit.tailTemplate, tail);
		if (reuseTail && tail) textLedger.include(tail);
		const prepared: Snapshot = {
			...emptySnapshot(),
			...next,
			revision: markdownRevision,
			selection,
			focus,
			identity: identity ?? emptySnapshot().identity,
			ledgerKey: key,
			active: revealActive,
			blocks: blocks.map((block) => {
				if (block.kind !== 'html' || !block.template) return block;
				const prior = previous.get(block.id);
				// Also after the stream ends: a changed {@html} string would replace the
				// block's DOM (images, KaTeX, hover). Settled spans already show opacity 1.
				if (
					key === previousKey &&
					prior?.kind === 'html' &&
					prior.contentHash === block.contentHash &&
					sameTextTemplate(prior.template, block.template)
				) {
					textLedger.include(block.template);
					reused.add(prior);
					return prior;
				}
				return { ...block, html: textLedger.render(block.template) };
			}),
			tail: reuseTail ? renderCommit.tail : tail ? textLedger.render(tail) : (next.tail ?? ''),
			tailTemplate: tail,
			codeHtml: code ? textLedger.render(code) : (next.codeHtml ?? '')
		};
		renderCommit = {
			...prepared,
			blocks: prepared.blocks.map((block) =>
				block.kind === 'html' && !reused.has(block)
					? { ...block, html: textLedger.settleHtml(block.html) }
					: block
			),
			tail: reuseTail ? prepared.tail : textLedger.settleHtml(prepared.tail),
			codeHtml: textLedger.settleHtml(prepared.codeHtml)
		};
		baselineCommitted = true;
		provenanceCache.retain(
			new Set(Array.from(textLedger.leaves.values(), (leaf) => leaf.sourceStart))
		);
		if (next.code) entranceReceipts.add(`${key}:pre:${next.code.openingIndex}`);
		// Only the latest revision and reusable mounted stable blocks are cached.
		const hashes = new Set(blocks.map((block) => block.contentHash));
		for (const hash of transformCache.keys()) if (!hashes.has(hash)) transformCache.delete(hash);
	}

	/**
	 * Generates a unique identifier for a HAST node based on its position.
	 * Used for stable block identification during incremental rendering.
	 * @param node - The HAST root content node
	 * @param indexFallback - Fallback index if position is unavailable
	 * @returns Unique string identifier for the node
	 */
	function getHastNodeId(node: HastRootContent, indexFallback: number): string {
		const position = node.position;

		if (position?.start?.offset != null) {
			return `source-block-${position.start.offset}`;
		}

		return `${node.type}-${indexFallback}`;
	}

	/**
	 * Generates a hash for MDAST node based on its position.
	 * Used for cache lookup during incremental rendering.
	 */
	function getMdastNodeHash(node: unknown, index: number): string {
		const n = node as {
			type?: string;
			position?: { start?: { offset?: number }; end?: { offset?: number } };
		};

		if (n.position?.start?.offset != null && n.position?.end?.offset != null) {
			// Normalization can keep offsets identical while changing raw text to math.
			// Positions identify DOM blocks, not their transformed content or node types.
			return `${n.type}-${n.position.start.offset}-${n.position.end.offset}:${JSON.stringify(node)}`;
		}

		return `${n.type}-idx${index}:${JSON.stringify(node)}`;
	}

	/**
	 * Check if we're in append-only mode (streaming).
	 */
	function isAppendMode(newContent: string): boolean {
		return previousContent.length > 0 && newContent.startsWith(previousContent);
	}

	async function renderStableMarkdownBlocks(prefixMarkdown: string): Promise<MarkdownBlock[]> {
		if (!prefixMarkdown.trim()) {
			return [];
		}

		const normalizedPrefix = normalizeMarkdown(prefixMarkdown);
		const processorInstance = await createProcessor(prefixMarkdown);
		const ast = processorInstance.parse(normalizedPrefix) as MdastRoot;
		const mdastChildren = (ast as { children?: unknown[] }).children ?? [];
		const nextBlocks: MarkdownBlock[] = [];

		// Check if we're in append mode for cache reuse.
		const appendMode = isAppendMode(prefixMarkdown);
		const previousBlockCount = appendMode ? renderedBlocks.length : 0;

		// All prefix blocks are stable because the pending structured content is rendered separately.
		for (let index = 0; index < mdastChildren.length; index++) {
			const child = mdastChildren[index];

			if (appendMode && index < previousBlockCount) {
				const prevBlock = renderedBlocks[index];
				const currentHash = getMdastNodeHash(child, index);

				if (prevBlock?.contentHash === currentHash) {
					nextBlocks.push(prevBlock);

					continue;
				}
			}

			nextBlocks.push(
				await renderBlock(
					processorInstance,
					child,
					index,
					normalizedPrefix,
					nextBlocks,
					mdastChildren[index - 1]
				)
			);
		}

		return nextBlocks;
	}

	async function renderBlock(
		processor: MarkdownProcessor,
		node: unknown,
		index: number,
		markdown: string,
		preceding: MarkdownBlock[],
		previousNode?: unknown
	): Promise<MarkdownBlock> {
		const hash = getMdastNodeHash(node, index);
		const id = getHastNodeId(
			{ position: (node as { position?: unknown }).position } as HastRootContent,
			index
		);
		if (destroyed) return { kind: 'html', id, contentHash: hash, html: '' };
		if (allowCharts && isChartNode(node) && isClosedChartNode(node, markdown)) {
			const source = node.value;
			if (!chartsActive) return { kind: 'chart', id, contentHash: hash, chart: { source } };
			let result = chartCache.get(source);
			if (preceding.filter((block) => block.kind === 'chart').length >= chartLimit)
				result = { success: false, diagnostic: diagnostic('chart.countLimit') };
			if (!result) {
				try {
					const { parseChart } = await import('$lib/charts/chart-schema');
					// A committed OFF may arrive while the validator chunk is in flight.
					if (destroyed || !chartsActive)
						return { kind: 'chart', id, contentHash: hash, chart: { source } };
					result = parseChart(source);
				} catch {
					// A missing validator chunk must affect only this visualization,
					// not replace the entire message with raw Markdown/source.
					console.error('Chart validation module failed: chart.module');
					result = { success: false, diagnostic: diagnostic('chart.module') };
				}
				chartCache.set(source, result);
			}
			return { kind: 'chart', id, contentHash: hash, chart: { result, source } };
		}
		if (allowDiagrams && isMermaidNode(node) && isClosedMermaidNode(node, markdown)) {
			return {
				kind: 'diagram',
				title: adjacentDiagramTitle(previousNode),
				id,
				contentHash: hash,
				source: node.value,
				allowed: preceding.filter((block) => block.kind === 'diagram').length < diagramLimit
			};
		}
		const { template } = await transformMdastNode(processor, node, index, markdown);
		return { kind: 'html', id, html: template.html, template, contentHash: hash };
	}

	async function renderMarkdownCodeBlock(node: {
		lang?: string;
		value?: string;
		position?: { start: { offset?: number } };
	}): Promise<string> {
		const rawCode = node.value ?? '';
		const language = node.lang || 'markdown';
		const codeId = `code-${(window.idxCodeBlock = (window.idxCodeBlock ?? 0) + 1)}`;
		const normalized = preprocessLaTeX(rawCode);
		// Nested Markdown has its own source coordinate space, not offsets into
		// the surrounding fenced block.
		const innerProcessor = await createProcessor(rawCode, normalized);
		const innerAst = innerProcessor.parse(normalized) as MdastRoot;
		const transformedRoot = (await innerProcessor.run(innerAst)) as HastRoot;
		markIncompleteMath(transformedRoot, innerAst, normalized);
		const renderedMarkdown = innerProcessor.stringify(transformedRoot);

		return renderMarkdownRenderedCodeBlockShell({
			codeId,
			language,
			previewMarkdownLabel: t('common.previewMarkdown'),
			rawCode,
			motionId: `rendered-code:${node.position?.start.offset ?? 0}`,
			renderedMarkdown
		});
	}

	/**
	 * Transforms a single MDAST node to HTML string with caching.
	 * Runs the full remark/rehype plugin pipeline (GFM, math, syntax highlighting, etc.)
	 * on an isolated single-node tree, then stringifies the resulting HAST to HTML.
	 * Results are cached by node position hash for streaming performance.
	 * @param processorInstance - The remark/rehype processor instance
	 * @param node - The MDAST node to transform
	 * @param index - Node index for hash fallback
	 * @returns Object containing the HTML string and cache hash
	 */
	async function transformMdastNode(
		processorInstance: MarkdownProcessor,
		node: unknown,
		index: number,
		markdown: string
	): Promise<{ template: TextTemplate; hash: string }> {
		const hash = getMdastNodeHash(node, index);

		const cached = transformCache.get(hash);
		if (cached) {
			return { template: cached, hash };
		}

		let template: TextTemplate;

		if (isMarkdownCodeNode(node)) {
			template = { html: await renderMarkdownCodeBlock(node), leaves: [] };
		} else {
			const singleNodeRoot = { type: 'root', children: [node] };
			const transformedRoot = (await processorInstance.run(
				singleNodeRoot as MdastRoot
			)) as HastRoot;
			markIncompleteMath(transformedRoot, singleNodeRoot, markdown);
			template = textTemplate(transformedRoot, markdown, (tree) =>
				processorInstance.stringify(tree)
			);
		}

		transformCache.set(hash, template);

		return { template, hash };
	}

	/** Download only the selected block using its current position in this message. */
	function handleCodeDownloadClick(event: Event) {
		event.preventDefault();
		event.stopPropagation();
		if (!containerRef) return;
		try {
			downloadCodeFromAction(event.currentTarget as HTMLButtonElement, containerRef);
		} catch (error) {
			console.error('Code download failed:', error);
			toast.error(t('common.failedToDownloadCode'));
		}
	}

	/** Copy the raw source, preserving the existing clipboard/toast behavior. */
	async function handleCopyClick(event: Event) {
		event.preventDefault();
		event.stopPropagation();

		const target = event.currentTarget as HTMLButtonElement | null;

		if (!target) {
			return;
		}

		const info = getCodeInfoFromActionTarget(target);

		if (!info) {
			return;
		}

		try {
			await copyCodeToClipboard(
				info.rawCode,
				t('common.codeCopiedToClipboard'),
				t('common.failedToCopyCode')
			);
		} catch (error) {
			console.error('Failed to copy code:', error);
		}
	}

	/**
	 * Handles preview dialog open state changes.
	 * Retains preview content throughout the shared dialog exit.
	 * @param open - Whether the dialog is being opened or closed
	 */
	function handlePreviewDialogOpenChange(open: boolean) {
		previewDialogOpen = open;
	}

	/**
	 * Handles click events on preview buttons within HTML code blocks.
	 * Opens a preview dialog with the rendered HTML content.
	 * @param event - The click event from the preview button
	 */
	function handlePreviewClick(event: Event) {
		event.preventDefault();
		event.stopPropagation();

		const target = event.currentTarget as HTMLButtonElement | null;

		if (!target) {
			return;
		}

		const wrapper = target.closest(
			MARKDOWN_PRESENTATION_SELECTORS.codeBlockWrapper
		) as HTMLElement | null;

		if (wrapper?.classList.contains(MARKDOWN_RENDERED_CODE_BLOCK_CLASS)) {
			const markdownPreviewHtml = buildMarkdownRenderedPreviewHtml(wrapper);

			if (markdownPreviewHtml) {
				markdownRenderedPreviewHtml = markdownPreviewHtml;
				markdownRenderedPreviewDialogOpen = true;
				return;
			}
		}

		const info = getCodeInfoFromActionTarget(target);

		if (!info) {
			return;
		}

		previewCode = info.rawCode;
		previewLanguage = info.language;
		previewDialogOpen = true;
	}

	/**
	 * Handles table preview dialog open state changes.
	 * Clears the source table reference when the dialog is closed.
	 */
	function handleTablePreviewDialogOpenChange(open: boolean) {
		tablePreviewDialogOpen = open;
	}

	function handleMarkdownRenderedPreviewDialogOpenChange(open: boolean) {
		markdownRenderedPreviewDialogOpen = open;
	}

	/**
	 * Handles click events on markdown table preview buttons.
	 * Opens a dialog with serialized HTML from the existing table.
	 */
	function handleTablePreviewClick(event: Event) {
		event.preventDefault();
		event.stopPropagation();
		closeTableTooltip();

		const target = event.currentTarget as HTMLButtonElement | null;
		const tableBlock = target?.closest(MARKDOWN_PRESENTATION_SELECTORS.tableBlock);
		const table = tableBlock?.querySelector<HTMLTableElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tableWrapperTable
		);

		if (!table) {
			return;
		}

		tablePreviewHtml = settledPresentationHtml(table);
		tablePreviewTrigger = target;
		tablePreviewDialogOpen = true;
	}

	/** Read the selected live DOM at click time, including the latest streamed rows. */
	function handleTableCsvClick(event: Event) {
		event.preventDefault();
		event.stopPropagation();
		closeTableTooltip();
		const target = event.currentTarget as HTMLButtonElement | null;
		const tableBlock = target?.closest(MARKDOWN_PRESENTATION_SELECTORS.tableBlock);
		const table = tableBlock?.querySelector<HTMLTableElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tableWrapperTable
		);
		if (!table || !containerRef) return;
		try {
			const tables = Array.from(
				containerRef.querySelectorAll<HTMLTableElement>(
					MARKDOWN_PRESENTATION_SELECTORS.tableWrapperTable
				)
			);
			downloadChartBlob(
				new Blob([tableCsv(table)], { type: 'text/csv;charset=utf-8' }),
				tableCsvFilename(tables.indexOf(table) + 1)
			);
		} catch (error) {
			console.error('Table CSV export failed:', error);
			toast.error(t('common.failedToExportTable'));
		}
	}

	/** Copies only the selected table in spreadsheet-compatible formats. */
	async function handleTableCopyClick(event: Event) {
		event.preventDefault();
		event.stopPropagation();
		closeTableTooltip();

		const target = event.currentTarget as HTMLButtonElement | null;
		const tableBlock = target?.closest(MARKDOWN_PRESENTATION_SELECTORS.tableBlock);
		const table = tableBlock?.querySelector<HTMLTableElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tableWrapperTable
		);

		if (!table) {
			return;
		}

		const rows = Array.from(table.rows, (row) =>
			Array.from(row.cells, (cell) => cell.innerText || cell.textContent || '')
		);

		await copyTableToClipboard(
			rows,
			settledPresentationHtml(table),
			t('common.tableCopiedToClipboard'),
			t('common.failedToCopyTable')
		);
	}

	function positionTableTooltip(button: HTMLButtonElement) {
		const rect = button.getBoundingClientRect();
		tableTooltipAnchorStyle = `left: ${rect.left}px; top: ${rect.top}px; width: ${rect.width}px; height: ${rect.height}px;`;
	}

	function closeTableTooltip() {
		if (tableTooltipTimer) {
			clearTimeout(tableTooltipTimer);
			tableTooltipTimer = undefined;
		}

		tableTooltipOpen = false;
		activeTableTooltipButton = null;
	}

	function handleTableTooltipViewportChange() {
		// Keyboard focus may scroll a long table into view after the focus event.
		// Keep that tooltip anchored rather than cancelling its pending timer.
		if (
			activeTableTooltipButton?.isConnected &&
			document.activeElement === activeTableTooltipButton
		) {
			positionTableTooltip(activeTableTooltipButton);
			return;
		}
		closeTableTooltip();
	}

	function scheduleTableTooltip(button: HTMLButtonElement) {
		if (activeTableTooltipButton === button && (tableTooltipOpen || tableTooltipTimer)) {
			return;
		}

		closeTableTooltip();
		activeTableTooltipButton = button;
		tableTooltipLabel = button.dataset.tableTooltip ?? '';
		positionTableTooltip(button);

		tableTooltipTimer = setTimeout(async () => {
			tableTooltipTimer = undefined;

			if (activeTableTooltipButton !== button || !button.isConnected) {
				return;
			}

			positionTableTooltip(button);
			await tick();
			if (!destroyed && activeTableTooltipButton === button && button.isConnected) {
				tableTooltipOpen = true;
			}
		}, 700);
	}

	function handleTableTooltipEnter(event: Event) {
		scheduleTableTooltip(event.currentTarget as HTMLButtonElement);
	}

	function handleTableTooltipLeave(event: Event) {
		const button = event.currentTarget as HTMLButtonElement;

		if (document.activeElement !== button) {
			closeTableTooltip();
		}
	}

	function handleTableTooltipFocus(event: Event) {
		scheduleTableTooltip(event.currentTarget as HTMLButtonElement);
	}

	function handleTableTooltipBlur(event: Event) {
		const button = event.currentTarget as HTMLButtonElement;

		// Removing a focused table during Markdown reconciliation fires blur
		// inside Svelte's render transaction. Keep the same tooltip behavior,
		// but mutate its state after that transaction, not from DOM teardown.
		queueMicrotask(() => {
			if (activeTableTooltipButton === button && !button.matches(':hover')) closeTableTooltip();
		});
	}

	/**
	 * Processes markdown content into stable and unstable HTML blocks.
	 * Uses incremental rendering: stable blocks are cached, unstable block is re-rendered.
	 * Incomplete code blocks are rendered using SyntaxHighlightedCode to maintain interactivity.
	 * @param markdown - The raw markdown string to process
	 */
	function normalizeMarkdown(markdown: string) {
		// Fence protection is independent of renderer permission and master toggles.
		return preprocessMermaidMarkdown(markdown, (source) =>
			preprocessChartMarkdown(source, preprocessLaTeX)
		);
	}

	async function processMarkdown(markdown: string, revision: number) {
		const current = () => !destroyed && revision === markdownRevision;
		await prepareRestoredBaseline(current);
		if (!current()) return;
		const renderPolicy = renderPolicyKey();
		if (renderPolicy !== previousRenderPolicy) {
			previousContent = '';
			previousRenderPolicy = renderPolicy;
		}
		// Early exit if content unchanged (can happen with rapid coalescing)
		if (markdown && markdown === previousContent) {
			return;
		}
		if (!isAppendMode(markdown)) {
			transformCache.clear();
			chartCache.clear();
		}

		if (!markdown) {
			publishSnapshot({});
			previousContent = '';
			return;
		}
		if (plainText) {
			const displayedText = markdown.replace(/\r\n?/g, '\n');
			const ranges = mapText(markdown, displayedText, 0, true);
			publishSnapshot(
				{},
				{
					html: '<!--llampart-text:0-->',
					leaves: [
						{
							semanticId: 'source:0',
							sourceStart: 0,
							sourceEnd: markdown.length,
							displayedText,
							kind: 'reasoning',
							ranges
						}
					]
				}
			);
			previousContent = markdown;
			return;
		}

		// Check for incomplete code block at the end of content
		const pendingOpening = isStreaming
			? detectIncompleteVisualizationOpening(markdown, {
					chart: allowCharts,
					diagram: allowDiagrams
				})
			: null;
		const visualizationBlock =
			detectIncompleteMermaidBlock(markdown) ?? detectIncompleteChartBlock(markdown);
		// The legacy generic detector truncates info strings at punctuation. Its
		// language hint alone is not evidence of an exact visualization language.
		const incompleteBlock = visualizationBlock ?? detectIncompleteCodeBlock(markdown);

		if (pendingOpening || incompleteBlock) {
			// Process only the prefix (content before the incomplete code block).
			const prefixMarkdown = markdown.slice(
				0,
				pendingOpening?.openingIndex ?? incompleteBlock!.openingIndex
			);

			const blocks = await renderStableMarkdownBlocks(prefixMarkdown);
			if (!current()) return;
			let code: TextTemplate | undefined;
			if (
				!(
					pendingOpening ||
					(allowCharts && visualizationBlock?.language === CHART_LANGUAGE) ||
					(allowDiagrams && visualizationBlock?.language === MERMAID_LANGUAGE)
				) &&
				incompleteBlock
			)
				code = await streamingTemplate(normalizeMarkdown(markdown), incompleteBlock);
			if (!current()) return;
			publishSnapshot(
				{
					blocks,
					opening: !!pendingOpening,
					code: pendingOpening ? null : incompleteBlock,
					visualization: !!visualizationBlock
				},
				undefined,
				code
			);
			previousContent = markdown;
			return;
		}

		const pendingMathBlock =
			disableMath || !isStreaming
				? null
				: detectIncompleteMathBlock(withoutClosedMermaidFences(withoutClosedChartFences(markdown)));

		if (pendingMathBlock) {
			const prefixMarkdown = markdown.slice(0, pendingMathBlock.openingIndex);

			const blocks = await renderStableMarkdownBlocks(prefixMarkdown);
			if (!current()) return;
			// Keep the completed prefix only: math has no placeholder geometry.
			publishSnapshot({ blocks });
			previousContent = markdown;

			return;
		}

		// No incomplete structured streaming block - use standard processing.
		const normalized = normalizeMarkdown(markdown);
		const processorInstance = await createProcessor(markdown);
		if (!current()) return;
		const ast = processorInstance.parse(normalized) as MdastRoot;
		const mdastChildren = (ast as { children?: unknown[] }).children ?? [];
		const last = mdastChildren.at(-1);
		// Closed visualizations are stable immediately, before any following paragraph.
		const stableCount =
			isClosedMathNode(last, normalized) ||
			(allowCharts && isChartNode(last) && isClosedChartNode(last, normalized)) ||
			(allowDiagrams && isMermaidNode(last) && isClosedMermaidNode(last, normalized))
				? mdastChildren.length
				: Math.max(mdastChildren.length - 1, 0);
		const nextBlocks: MarkdownBlock[] = [];

		// Check if we're in append mode for cache reuse
		const appendMode = isAppendMode(markdown);
		const previousBlockCount = appendMode ? renderedBlocks.length : 0;

		for (let index = 0; index < stableCount; index++) {
			const child = mdastChildren[index];

			// In append mode, reuse previous blocks if unchanged
			if (appendMode && index < previousBlockCount) {
				const prevBlock = renderedBlocks[index];
				const currentHash = getMdastNodeHash(child, index);
				if (prevBlock?.contentHash === currentHash) {
					nextBlocks.push(prevBlock);

					continue;
				}
			}

			// Transform this block (with caching)
			nextBlocks.push(
				await renderBlock(
					processorInstance,
					child,
					index,
					normalized,
					nextBlocks,
					mdastChildren[index - 1]
				)
			);
		}

		let unstableTemplate: TextTemplate | undefined;

		if (mdastChildren.length > stableCount) {
			const unstableChild = mdastChildren[stableCount];
			const transformed = await transformMdastNode(
				processorInstance,
				unstableChild,
				stableCount,
				normalized
			);

			unstableTemplate = transformed.template;
		}

		if (!current()) return;
		publishSnapshot({ blocks: nextBlocks }, unstableTemplate);
		previousContent = markdown;
		const activeSources = new Set(
			nextBlocks.flatMap((block) => (block.kind === 'chart' ? [block.chart.source] : []))
		);
		for (const source of chartCache.keys())
			if (!activeSources.has(source)) chartCache.delete(source);
	}

	/**
	 * Attaches click event listeners to copy and preview buttons in code blocks.
	 * Uses data-listener-bound attribute to prevent duplicate bindings.
	 */
	function setupCodeBlockActions() {
		if (!containerRef) return;

		const wrappers = containerRef.querySelectorAll<HTMLElement>(
			MARKDOWN_PRESENTATION_SELECTORS.codeBlockWrapper
		);

		for (const wrapper of wrappers) {
			// Streaming actions are Svelte-owned and remain disabled until the fence closes.
			if (wrapper.classList.contains('streaming-code-block')) continue;
			const downloadButton = wrapper.querySelector<HTMLButtonElement>(
				MARKDOWN_PRESENTATION_SELECTORS.downloadCodeButton
			);
			const copyButton = wrapper.querySelector<HTMLButtonElement>(
				MARKDOWN_PRESENTATION_SELECTORS.copyCodeButton
			);
			const previewButton = wrapper.querySelector<HTMLButtonElement>(
				MARKDOWN_PRESENTATION_SELECTORS.previewCodeButton
			);
			if (downloadButton) {
				const language = wrapper.querySelector(
					MARKDOWN_PRESENTATION_SELECTORS.codeLanguage
				)?.textContent;
				const { label } = codeFileFormat(language ?? '');
				downloadButton.textContent = label;
				// Reconciled HTML may already carry the old ghost variant, including its blur.
				downloadButton.classList.remove(
					...buttonVariants({ variant: 'ghost', size: 'sm' }).split(' ')
				);
				downloadButton.classList.add(
					...buttonVariants({ variant: 'text-action', size: 'sm' }).split(' ')
				);
				downloadButton.dataset.slot = 'button';
				const description = t('common.downloadCode').replace('{format}', label);
				downloadButton.setAttribute('aria-label', description);
				downloadButton.dataset.llampartCodeTooltip = description;
				if (downloadButton.dataset.listenerBound !== 'true') {
					downloadButton.dataset.listenerBound = 'true';
					downloadButton.addEventListener('click', handleCodeDownloadClick);
				}
			}

			if (copyButton) {
				const copyLabel = t('common.copyCode');
				copyButton.removeAttribute('title');
				copyButton.setAttribute('aria-label', copyLabel);
				copyButton.dataset.llampartCodeTooltip = copyLabel;
			}

			if (previewButton) {
				const previewLabel = previewButton.classList.contains(
					MARKDOWN_RENDERED_CODE_PREVIEW_BUTTON_CLASS
				)
					? t('common.previewMarkdown')
					: t('common.previewCode');
				previewButton.removeAttribute('title');
				previewButton.setAttribute('aria-label', previewLabel);
				previewButton.dataset.llampartCodeTooltip = previewLabel;
			}

			if (copyButton && copyButton.dataset.listenerBound !== 'true') {
				copyButton.dataset.listenerBound = 'true';
				copyButton.addEventListener('click', handleCopyClick);
			}

			if (previewButton && previewButton.dataset.listenerBound !== 'true') {
				previewButton.dataset.listenerBound = 'true';
				previewButton.addEventListener('click', handlePreviewClick);
			}
		}
	}

	/**
	 * Attaches click event listeners to markdown table action buttons.
	 * Uses data-listener-bound attribute to prevent duplicate bindings.
	 */
	function setupTableActions() {
		if (!containerRef) return;
		if (activeTableTooltipButton && !activeTableTooltipButton.isConnected) {
			closeTableTooltip();
		}

		const previewButtons = containerRef.querySelectorAll<HTMLButtonElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tablePreviewButton
		);
		const copyButtons = containerRef.querySelectorAll<HTMLButtonElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tableCopyButton
		);
		const csvButtons = containerRef.querySelectorAll<HTMLButtonElement>(
			MARKDOWN_PRESENTATION_SELECTORS.tableCsvButton
		);

		for (const button of previewButtons) {
			const label = t('common.tablePreview');
			button.removeAttribute('title');
			button.setAttribute('aria-label', label);
			button.dataset.tableTooltip = label;

			if (button.dataset.listenerBound !== 'true') {
				button.dataset.listenerBound = 'true';
				button.addEventListener('click', handleTablePreviewClick);
				button.addEventListener('pointerenter', handleTableTooltipEnter);
				button.addEventListener('pointerleave', handleTableTooltipLeave);
				button.addEventListener('focus', handleTableTooltipFocus);
				button.addEventListener('blur', handleTableTooltipBlur);
			}
		}

		for (const button of [...copyButtons, ...csvButtons]) {
			const isCsv = button.matches(MARKDOWN_PRESENTATION_SELECTORS.tableCsvButton);
			if (isCsv) {
				button.classList.remove(...buttonVariants({ variant: 'ghost', size: 'sm' }).split(' '));
				button.classList.add(...buttonVariants({ variant: 'text-action', size: 'sm' }).split(' '));
				button.dataset.slot = 'button';
			}
			const label = isCsv ? t('common.exportTableCsv') : t('common.copyTable');
			button.removeAttribute('title');
			button.setAttribute('aria-label', label);
			button.dataset.tableTooltip = label;

			if (button.dataset.listenerBound !== 'true') {
				button.dataset.listenerBound = 'true';
				button.addEventListener('click', isCsv ? handleTableCsvClick : handleTableCopyClick);
				button.addEventListener('pointerenter', handleTableTooltipEnter);
				button.addEventListener('pointerleave', handleTableTooltipLeave);
				button.addEventListener('focus', handleTableTooltipFocus);
				button.addEventListener('blur', handleTableTooltipBlur);
			}
		}
	}

	/**
	 * Attaches error handlers to images to show fallback UI when loading fails (e.g., CORS).
	 * Uses data-error-bound attribute to prevent duplicate bindings.
	 */
	function setupImageErrorHandlers() {
		if (!containerRef) return;

		const images = containerRef.querySelectorAll<HTMLImageElement>(IMAGE_NOT_ERROR_BOUND_SELECTOR);

		for (const img of images) {
			img.dataset[DATA_ERROR_BOUND_ATTR] = BOOL_TRUE_STRING;
			img.addEventListener('error', handleImageError);
		}
	}

	/**
	 * Handles image load errors by replacing the image with a fallback UI.
	 * Shows a placeholder with a link to open the image in a new tab.
	 */
	function handleImageError(event: Event) {
		const img = event.target as HTMLImageElement;
		if (!img || !img.src) return;

		// Don't handle data URLs or already-handled images
		if (
			img.src.startsWith(UrlProtocol.DATA) ||
			img.dataset[DATA_ERROR_HANDLED_ATTR] === BOOL_TRUE_STRING
		)
			return;
		img.dataset[DATA_ERROR_HANDLED_ATTR] = BOOL_TRUE_STRING;

		const src = img.src;
		const fallback = document.createElement('div');
		fallback.className = 'image-load-error';
		const content = document.createElement('div');
		content.className = 'image-error-content';
		const message = document.createElement('span');
		message.textContent = 'Image cannot be displayed';
		content.append(message);

		const safeUrl = getSafeImageFallbackLinkUrl(src, document.baseURI);
		if (safeUrl) {
			const link = document.createElement('a');
			link.href = safeUrl;
			link.target = '_blank';
			link.rel = 'noopener noreferrer';
			link.textContent = '(open link)';
			content.append(link);
		}
		fallback.append(content);

		// Replace image with fallback
		img.parentNode?.replaceChild(fallback, img);
	}

	/**
	 * Queues markdown for processing with coalescing support.
	 * Only processes the latest markdown when multiple updates arrive quickly.
	 * Uses requestAnimationFrame to yield to browser paint between batches.
	 * @param markdown - The markdown content to render
	 */
	async function updateRenderedBlocks(markdown: string) {
		markdownRevision++;
		pendingMarkdown = markdown;

		if (isProcessing) {
			return;
		}

		isProcessing = true;
		let processingMarkdown = markdown;
		let processingRevision = markdownRevision;

		try {
			while (pendingMarkdown !== null) {
				const nextMarkdown = pendingMarkdown;
				pendingMarkdown = null;
				processingMarkdown = nextMarkdown;
				processingRevision = markdownRevision;

				await processMarkdown(nextMarkdown, markdownRevision);

				// Yield to browser for paint. During this, new chunks coalesce
				// into pendingMarkdown, so we always render the latest state.
				if (pendingMarkdown !== null) {
					await new Promise((resolve) => requestAnimationFrame(resolve));
				}
			}
		} catch (error) {
			console.error('Failed to process markdown:', error);
			if (!destroyed && processingRevision === markdownRevision) {
				publishSnapshot({ fallback: getMarkdownFallbackText(processingMarkdown) });
			}
		} finally {
			isProcessing = false;
			if (!destroyed && pendingMarkdown !== null) void updateRenderedBlocks(pendingMarkdown);
		}
	}

	$effect(() => {
		void loadHighlightTheme().catch(() => {
			highlightReady = true;
		});
	});

	$effect(() => {
		if (!allowMathFrames || !containerRef) return;
		return mathFrames(containerRef, mathContext).destroy;
	});

	$effect(() => {
		void allowCharts;
		void allowDiagrams;
		void chartsActive;
		void diagramsActive;
		void chartLimit;
		void diagramLimit;
		void disableMath;
		void isStreaming;
		void plainText;
		void motionIdentity;
		void motionVisible;
		void sourceContext;
		void baselineOnMount;
		const markdown = content;
		// Track inputs, not selectLedger()/baseline bookkeeping read before the first await.
		untrack(() => updateRenderedBlocks(markdown));
	});

	$effect(() => {
		const hasRenderedBlocks = renderedBlocks.length > 0;
		const hasUnstableBlock = Boolean(unstableBlockHtml || markdownFallbackText);

		if ((hasRenderedBlocks || hasUnstableBlock) && containerRef) {
			setupCodeBlockActions();
			setupTableActions();
			setupImageErrorHandlers();
		} else {
			closeTableTooltip();
		}
	});

	$effect(() => {
		if (!browser) return;

		window.addEventListener('resize', handleTableTooltipViewportChange);
		window.addEventListener('scroll', handleTableTooltipViewportChange, true);

		return () => {
			window.removeEventListener('resize', handleTableTooltipViewportChange);
			window.removeEventListener('scroll', handleTableTooltipViewportChange, true);
		};
	});

	// Auto-scroll for streaming code block
	$effect(() => {
		streamingAutoScroll.setContainer(streamingCodeScrollContainer);
	});

	$effect(() => {
		streamingAutoScroll.updateInterval(incompleteCodeBlock !== null);
	});

	onDestroy(() => {
		destroyed = true;
		markdownRevision++;
		highlightThemeRequestId++;
		streamingHighlightRequestId++;
		pendingMarkdown = null;
		chartCache.clear();
		cleanupEventListeners();
		cleanupHighlightTheme();
		streamingAutoScroll.destroy();
		textLedger.finish();
		provenanceCache.clear();
	});
</script>

<div
	bind:this={containerRef}
	use:textReveal={{
		policy: motionPolicy,
		ledger: textLedger,
		active: revealActive,
		revision: renderCommit.revision,
		selection: renderCommit.selection,
		focus: renderCommit.focus
	}}
	use:markdownContentEntrance={{
		policy: motionPolicy,
		identity: ledgerIdentity,
		seen: entranceReceipts,
		historical: conversationEntry?.suppress(historical) ?? historical,
		entry: conversationEntry,
		visible: motionVisible,
		revision: renderCommit.revision,
		streaming: isStreaming
	}}
	use:entryReady={{
		entry: conversationEntry,
		ready: !motionVisible || (renderCommit.revision > 0 && highlightReady)
	}}
	class:whitespace-pre-wrap={plainText}
	class="llampart-markdown-content {className}{inheritTypography
		? ' markdown-inherit-typography'
		: ''}{config()[SETTINGS_KEYS.FULL_HEIGHT_CODE_BLOCKS] ? ' full-height-code-blocks' : ''}"
>
	{#each renderedBlocks as block (block.id)}
		<div
			use:entryVisualization={{ entry: conversationEntry, active: block.kind === 'chart' }}
			class="markdown-block"
			data-motion-deferred-surface={block.kind !== 'html' ? '' : undefined}
			data-block-id={block.id}
		>
			{#if block.kind === 'chart'}
				{#if !chartsActive}
					<VisualizationFallback
						source={block.chart.source}
						title={t('charts.title')}
						kind="chart"
						disabled
					/>
				{:else if block.chart.result}
					<ChartBlock
						result={block.chart.result}
						source={block.chart.source}
						motionIdentity={`${ledgerIdentity}:${block.id}`}
						{historical}
					/>
				{/if}
			{:else if block.kind === 'diagram'}
				{#if !diagramsActive}
					<VisualizationFallback
						source={block.source}
						title={t('diagrams.title')}
						kind="diagram"
						disabled
					/>
				{:else}
					<DiagramBlock
						source={block.source}
						motionIdentity={`${ledgerIdentity}:${block.id}`}
						allowed={block.allowed}
						contextTitle={block.title}
						{historical}
					/>
				{/if}
			{:else}
				<!-- eslint-disable-next-line no-at-html-tags -->
				{@html block.html}
			{/if}
		</div>
	{/each}

	{#if unstableBlockHtml}
		<div class="markdown-block markdown-block--unstable" data-block-id="unstable">
			<!-- eslint-disable-next-line no-at-html-tags -->
			{@html unstableBlockHtml}
		</div>
	{/if}

	{#if markdownFallbackText}
		<div class="markdown-block markdown-block--fallback" data-block-id="fallback">
			{markdownFallbackText}
		</div>
	{/if}

	{#if pendingVisualizationOpening && isStreaming}
		<div class="llampart-inline-processing-status" role="status">
			{t('messages.processingEllipsis')}
		</div>
	{:else if incompleteVisualizationBlock && incompleteCodeBlock && allowDiagrams && incompleteCodeBlock.language === MERMAID_LANGUAGE}
		{#if !diagramsActive}
			<VisualizationFallback
				source={incompleteCodeBlock.code}
				title={t('diagrams.title')}
				kind="diagram"
				disabled
			/>
		{:else if isStreaming}
			<div class="llampart-inline-processing-status" role="status">{t('diagrams.preparing')}</div>
		{:else}
			<VisualizationFallback
				source={incompleteCodeBlock.code}
				title={t('diagrams.title')}
				kind="diagram"
				problem={diagnostic('diagram.incomplete')}
			/>
		{/if}
	{:else if incompleteVisualizationBlock && incompleteCodeBlock && allowCharts && incompleteCodeBlock.language === CHART_LANGUAGE}
		{#if !chartsActive}
			<VisualizationFallback
				source={incompleteCodeBlock.code}
				title={t('charts.title')}
				kind="chart"
				disabled
			/>
		{:else if isStreaming}
			<div class="llampart-inline-processing-status" role="status">{t('charts.preparing')}</div>
		{:else}
			<VisualizationFallback
				source={incompleteCodeBlock.code}
				title={t('charts.title')}
				kind="chart"
				problem={diagnostic('chart.incomplete')}
			/>
		{/if}
	{:else if incompleteCodeBlock}
		<div class="code-block-wrapper streaming-code-block relative">
			<div class="code-block-header">
				<span class="code-language">{incompleteCodeBlock.language || 'text'}</span>
				<ActionIconsCodeBlock
					code={incompleteCodeBlock.code}
					language={incompleteCodeBlock.language || 'text'}
					disabled
					onPreview={(code, lang) => {
						previewCode = code;
						previewLanguage = lang;
						previewDialogOpen = true;
					}}
				/>
			</div>
			<div
				bind:this={streamingCodeScrollContainer}
				class="streaming-code-scroll-container"
				onscroll={() => streamingAutoScroll.handleScroll()}
			>
				<pre class="streaming-code-pre"><code
						class="hljs language-{incompleteCodeBlock.language || 'text'}"
						>{@html streamingHighlightedHtml}</code
					></pre>
			</div>
		</div>
	{/if}
</div>

<div class="contents" use:portalToBody>
	<Tooltip.Root bind:open={tableTooltipOpen} delayDuration={0}>
		<Tooltip.Trigger
			aria-hidden="true"
			class="pointer-events-none fixed z-[-1] block border-0 bg-transparent p-0 opacity-0"
			style={tableTooltipAnchorStyle}
			tabindex={-1}
		/>

		<Tooltip.Content>
			<p>{tableTooltipLabel}</p>
		</Tooltip.Content>
	</Tooltip.Root>
</div>

<DialogCodePreview
	open={previewDialogOpen}
	code={previewCode}
	language={previewLanguage}
	onOpenChange={handlePreviewDialogOpenChange}
	onOpenChangeComplete={(open) => {
		if (!open) {
			previewCode = '';
			previewLanguage = 'text';
		}
	}}
/>

<Dialog.Root
	open={tablePreviewDialogOpen}
	onOpenChange={handleTablePreviewDialogOpenChange}
	onOpenChangeComplete={(open) => {
		if (!open) tablePreviewHtml = '';
	}}
>
	<Dialog.Content
		class="table-preview-dialog-content llampart-table-preview-dialog flex !max-h-[80dvh] !w-[80vw] !max-w-[80vw] flex-col gap-0 overflow-hidden p-0"
		onCloseAutoFocus={(event) => {
			if (tablePreviewTrigger?.isConnected) {
				event.preventDefault();
				tablePreviewTrigger.focus();
			}
			tablePreviewTrigger = null;
		}}
	>
		<div class="table-preview-dialog">
			<div class="table-preview-header">
				<Dialog.Title class="table-preview-title">{t('common.tablePreview')}</Dialog.Title>
			</div>

			<div class="table-preview-body">
				<div class="table-preview-wrapper">
					{@html tablePreviewHtml}
				</div>
			</div>
		</div>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root
	open={markdownRenderedPreviewDialogOpen}
	onOpenChange={handleMarkdownRenderedPreviewDialogOpenChange}
	onOpenChangeComplete={(open) => {
		if (!open) markdownRenderedPreviewHtml = '';
	}}
>
	<Dialog.Content
		class="table-preview-dialog-content markdown-rendered-preview-dialog-content flex !max-h-[80dvh] !w-[80vw] !max-w-[80vw] flex-col gap-0 overflow-hidden p-0"
	>
		<div class="table-preview-dialog markdown-rendered-preview-dialog">
			<div class="table-preview-header">
				<Dialog.Title class="table-preview-title">{t('common.previewMarkdown')}</Dialog.Title>
			</div>

			<div class="table-preview-body markdown-rendered-preview-body">
				<div class="markdown-rendered-preview-wrapper">
					{@html markdownRenderedPreviewHtml}
				</div>
			</div>
		</div>
	</Dialog.Content>
</Dialog.Root>

<style>
	/* Embedded content owns horizontal overflow, not the conversation's wheel. */
	:global(.streaming-code-scroll-container),
	:global(.llampart-markdown-content pre),
	:global(.markdown-rendered-code-scroll-container),
	:global(.llampart-markdown-content .table-wrapper) {
		overscroll-behavior-x: contain;
	}

	/* Image material belongs to the frame, never to its decoded pixels. */
	:global(.llampart-markdown-content .llampart-image-frame) {
		display: block;
		width: fit-content;
		max-width: 100%;
		margin-block: 1.5rem;
		border-radius: var(--llampart-content-frame-radius);
		box-shadow: var(--llampart-image-frame-shadow);
	}
	:global(.llampart-markdown-content .llampart-image-frame > img) {
		margin: 0 !important;
		padding: 0 !important;
		border: 0 !important;
		background: none !important;
		box-shadow: none !important;
		-webkit-backdrop-filter: none !important;
		backdrop-filter: none !important;
	}

	:global(.markdown-rendered-code-block .markdown-rendered-code-content) {
		box-sizing: border-box;
		min-height: var(--min-message-height);
		max-height: var(--max-message-height);
		overflow-y: auto;
		overflow-x: auto;
		padding: 2.75rem 1.25rem 1.25rem;
	}

	.full-height-code-blocks :global(.markdown-rendered-code-block .markdown-rendered-code-content) {
		max-height: none;
		overflow-y: visible;
	}

	:global(.markdown-rendered-code-block .llampart-markdown-rendered-code-preview-btn svg) {
		width: 1rem;
		height: 1rem;
	}

	:global(.markdown-rendered-code-block .markdown-rendered-code-content > :first-child) {
		margin-top: 0;
	}

	:global(.markdown-rendered-code-block .markdown-rendered-code-content > :last-child) {
		margin-bottom: 0;
	}

	:global(.markdown-rendered-code-block .markdown-rendered-code-content .code-block-wrapper),
	:global(.markdown-rendered-code-block .markdown-rendered-code-content .table-block) {
		margin-top: 0.75rem;
		margin-bottom: 0.75rem;
	}

	.markdown-block--unstable {
		display: contents;
	}

	.markdown-block--fallback {
		display: contents;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	.llampart-markdown-content {
		max-width: 100%;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.llampart-markdown-content :global(.katex-display) {
		display: block;
		max-width: 100%;
		overflow-x: auto;
		overflow-y: hidden;
		margin: 1em 0;
		/* Leave room for glyph ink beyond KaTeX's positioning boxes when the
		 * formula itself is a horizontal scrollport. Do not alter its metrics. */
		padding-block: 0.125em;
		text-align: left;
		-webkit-overflow-scrolling: touch;
	}

	.llampart-markdown-content :global(.katex-display > .katex) {
		display: block;
		min-width: max-content;
		/* The wrapper inherits message size: scale exactly once, without changing
		 * KaTeX's internal metrics or the native size of inline equations. */
		font-size: 1.2em;
		text-align: left;
	}

	.llampart-markdown-content:global(.llampart-assistant-markdown) :global(.katex-display > .katex) {
		/* Keep the original 1.2em display scale and add 2 CSS px to the formula;
		 * inline math and Markdown outside assistant answers keep their sizing. */
		font-size: calc(1.2em + 2px);
	}

	:global(.markdown-rendered-preview-dialog-content) {
		background: hsl(var(--background)) !important;
		color: hsl(var(--foreground)) !important;
	}

	.markdown-rendered-preview-body {
		overflow: hidden !important;
	}

	.markdown-rendered-preview-wrapper {
		box-sizing: border-box;
		width: 100%;
		max-height: calc(80dvh - 5rem) !important;
		overflow: auto !important;
		border: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
		border-radius: 0.5rem;
		background: hsl(var(--background));
		color: hsl(var(--foreground));
		padding: 1rem;
	}

	.markdown-rendered-preview-wrapper :global(> :first-child) {
		margin-top: 0;
	}

	.markdown-rendered-preview-wrapper :global(> :last-child) {
		margin-bottom: 0;
	}

	.markdown-rendered-preview-wrapper :global(.code-block-actions),
	.markdown-rendered-preview-wrapper :global(.table-actions),
	.markdown-rendered-preview-wrapper :global(code[data-code-id][hidden]) {
		display: none !important;
	}

	div :global(.table-preview-button svg),
	div :global(.table-copy-button svg) {
		width: 0.875rem !important;
		height: 0.875rem !important;
		stroke-width: 2 !important;
	}

	div :global(.table-actions) {
		right: 1rem !important;
		gap: 0.25rem;
	}

	div :global(.table-preview-button),
	div :global(.table-copy-button) {
		width: 1.5rem !important;
		height: 1.5rem !important;
		min-width: 1.5rem !important;
		min-height: 1.5rem !important;
		padding: 0 !important;
		line-height: 1 !important;
	}

	div :global(.table-preview-button svg),
	div :global(.table-copy-button svg) {
		width: 0.875rem !important;
		height: 0.875rem !important;
		stroke-width: 2 !important;
	}

	:global(.table-preview-dialog-content) {
		width: 80vw !important;
		max-width: 80vw !important;
		height: auto !important;
		max-height: 80dvh !important;
	}

	:global(.table-preview-dialog) {
		display: flex;
		flex: 1 1 auto;
		flex-direction: column;
		min-height: 0;
		max-height: 80dvh;
	}

	:global(.table-preview-body) {
		flex: 1 1 auto;
		min-height: 0;
		padding: 1rem !important;
		overflow: hidden !important;
	}

	:global(.table-preview-body .table-wrapper),
	:global(.table-preview-body .table-preview-wrapper) {
		max-height: calc(80dvh - 5rem) !important;
		overflow: auto !important;
	}

	.table-preview-dialog {
		display: flex;
		min-height: 0;
		width: 100%;
		max-height: 80dvh;
		flex-direction: column;
	}

	.table-preview-header {
		display: flex;
		align-items: center;
		min-height: 3.25rem;
		padding: 0 1.25rem;
		border-bottom: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
	}

	.table-preview-title {
		font-size: calc(var(--llampart-text-unit, 1rem) * 1);
		font-weight: 600;
	}

	.table-preview-body {
		min-height: 0;
		flex: 0 1 auto;
		max-height: calc(80dvh - 3.25rem - 1px);
		overflow: auto;
		padding: 1rem;
	}

	.table-preview-body :global(.table-preview-wrapper) {
		margin: 0;
	}

	/* Streaming code block uses .code-block-wrapper styles */
	.streaming-code-block .streaming-code-pre {
		background: transparent;
		padding: 0.5rem;
		margin: 0;
		overflow-x: visible;
		border-radius: 0;
		border: none;
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.875);
	}

	/* Base typography styles */
	div :global(p) {
		margin-block: 1rem;
		line-height: 1.75;
	}

	div :global(:is(h1, h2, h3, h4, h5, h6):first-child) {
		margin-top: 0;
	}

	/* Headers with consistent spacing */
	div :global(h1) {
		font-size: calc(var(--llampart-text-unit, 1rem) * 1.875);
		font-weight: 700;
		line-height: 1.2;
		margin: 1.5rem 0 0.75rem 0;
	}

	div :global(h2) {
		font-size: calc(var(--llampart-text-unit, 1rem) * 1.5);
		font-weight: 600;
		line-height: 1.3;
		margin: 1.25rem 0 0.5rem 0;
	}

	div :global(h3) {
		font-size: calc(var(--llampart-text-unit, 1rem) * 1.25);
		font-weight: 600;
		margin: 1.5rem 0 0.5rem 0;
		line-height: 1.4;
	}

	div :global(h4) {
		font-size: calc(var(--llampart-text-unit, 1rem) * 1.125);
		font-weight: 600;
		margin: 0.75rem 0 0.25rem 0;
	}

	div :global(h5) {
		font-size: calc(var(--llampart-text-unit, 1rem) * 1);
		font-weight: 600;
		margin: 0.5rem 0 0.25rem 0;
	}

	div :global(h6) {
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.875);
		font-weight: 600;
		margin: 0.5rem 0 0.25rem 0;
	}

	/* Text formatting */
	div :global(strong) {
		font-weight: 600;
	}

	div :global(em) {
		font-style: italic;
	}

	div :global(del) {
		text-decoration: line-through;
		opacity: 0.7;
	}

	/* Inline code */
	div :global(code:not(pre code)) {
		background: var(--muted);
		color: var(--muted-foreground);
		padding: 0.125rem 0.375rem;
		border-radius: 0.375rem;
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.875);
		font-family:
			ui-monospace, SFMono-Regular, 'SF Mono', Monaco, 'Cascadia Code', 'Roboto Mono', Consolas,
			'Liberation Mono', Menlo, monospace;
	}

	div :global(pre) {
		display: inline;
		margin: 0 !important;
		overflow: hidden !important;
		background: var(--muted);
		overflow-x: auto;
		border-radius: 1rem;
		border: none;
		line-height: 1 !important;
	}

	div :global(pre code) {
		padding: 0 !important;
		display: inline !important;
	}

	div :global(code) {
		background: transparent;
		color: var(--code-foreground);
	}

	/* Links */
	div :global(a) {
		color: var(--primary);
		text-decoration: underline;
		text-underline-offset: 2px;
		transition: color var(--llampart-motion-hover) var(--llampart-motion-hover-easing);
		overflow-wrap: anywhere;
		word-break: break-all;
	}

	div :global(a:hover) {
		color: var(--primary);
	}

	/* Lists */
	div :global(ul) {
		list-style-type: disc;
		margin-inline-start: 1.5rem;
		margin-bottom: 1rem;
	}

	div :global(ol) {
		list-style-type: decimal;
		margin-inline-start: 1.5rem;
		margin-bottom: 1rem;
	}

	div :global(li) {
		margin-bottom: 0.25rem;
		padding-inline-start: 0.5rem;
	}

	div :global(li::marker) {
		color: currentColor;
		font-family: inherit;
		font-size: 1em;
		font-weight: inherit;
	}

	/* Nested lists */
	div :global(:is(ul, ol) ul) {
		list-style-type: disc;
		margin-top: 0.25rem;
		margin-bottom: 0.25rem;
	}

	div :global(ol ol) {
		list-style-type: lower-alpha;
		margin-top: 0.25rem;
		margin-bottom: 0.25rem;
	}

	/* Task lists */
	div :global(.task-list-item) {
		list-style: none;
		margin-inline-start: 0;
		padding-inline-start: 0;
	}

	div :global(.task-list-item input[type='checkbox']) {
		appearance: none;
		display: inline-grid;
		place-content: center;
		width: 1em;
		height: 1em;
		border: 1px solid var(--muted-foreground);
		border-radius: 0.2em;
		background: transparent;
		vertical-align: -0.125em;
		margin-right: 0.5rem;
		margin-top: 0.125rem;
		opacity: 1;
	}

	div :global(.task-list-item input[type='checkbox']:checked) {
		background: var(--muted-foreground);
		color: var(--background);
	}

	div :global(.task-list-item input[type='checkbox']:checked::after) {
		content: '';
		width: 0.55em;
		height: 0.3em;
		border-left: 0.125em solid currentColor;
		border-bottom: 0.125em solid currentColor;
		transform: translateY(-0.075em) rotate(-45deg);
	}

	/* Blockquotes */
	div :global(blockquote) {
		border-left: 4px solid var(--border);
		padding: 0.5rem 1rem;
		margin: 1.5rem 0;
		font-style: italic;
		color: var(--muted-foreground);
		background: var(--muted);
		border-radius: 0 0.375rem 0.375rem 0;
	}

	/* Tables */
	div :global(table) {
		display: table;
		width: 100%;
		max-width: 100%;
		margin: 1.25rem 0;
		border-collapse: collapse;
		border: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
		border-radius: 0;
		background: var(--background);
		table-layout: auto;
	}

	div :global(th) {
		background: color-mix(in oklch, var(--muted) 82%, var(--background));
		border: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
		padding: 0.55rem 0.75rem;
		text-align: left;
		font-weight: 650;
		letter-spacing: 0.01em;
		vertical-align: middle;
	}

	div :global(td) {
		border: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
		padding: 0.38rem 0.75rem;
		vertical-align: middle;
	}

	/* User message markdown should keep table borders visible on light primary backgrounds */
	div.markdown-user-content :global(table),
	div.markdown-user-content :global(th),
	div.markdown-user-content :global(td),
	div.markdown-user-content :global(.table-wrapper) {
		border-color: currentColor;
	}

	/* Horizontal rules */
	div :global(hr) {
		border: none;
		border-top: 1px solid var(--border);
		margin: 1.5rem 0;
	}

	/* Images */
	div :global(img) {
		border-radius: var(--llampart-content-frame-radius);
		box-shadow:
			0 1px 3px 0 rgb(0 0 0 / 0.1),
			0 1px 2px -1px rgb(0 0 0 / 0.1);
		margin: 1.5rem 0;
		max-width: 100%;
		height: auto;
	}

	/* Code blocks */

	div :global(.code-block-wrapper) {
		margin: 1.5rem 0;
		border-radius: var(--llampart-content-frame-radius);
		overflow: visible;
		border: var(--llampart-content-frame-border-width) solid
			var(--llampart-content-frame-border-color);
		background: var(--code-background);
		box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
		min-height: var(--min-message-height);
		max-height: none;
		display: flex;
		flex-direction: column;
	}

	/* Scroll container for code blocks (both streaming and completed) */
	div :global(.code-block-scroll-container),
	.streaming-code-scroll-container {
		min-height: var(--min-message-height);
		max-height: none;
		overflow-y: visible;
		overflow-x: auto;
		padding: 1rem;
		line-height: 1.3;
	}

	.full-height-code-blocks :global(.code-block-wrapper) {
		max-height: none;
	}

	.full-height-code-blocks :global(.code-block-scroll-container),
	.full-height-code-blocks .streaming-code-scroll-container {
		max-height: none;
		overflow-y: visible;
	}

	div :global(.code-block-header) {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 1rem 1rem 0.75rem;
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.875);
		position: relative;
		top: 0;
		left: 0;
		right: 0;
		overflow: visible;
		isolation: isolate;
		z-index: 2;
	}

	div :global(.code-language) {
		color: var(--color-foreground);
		text-transform: uppercase;
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.75);
		letter-spacing: 0.05em;
	}

	div :global(.code-block-actions) {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}

	div :global(.copy-code-btn),
	div :global(.preview-code-btn) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 1.5rem;
		height: 1.5rem;
		min-width: 1.5rem;
		min-height: 1.5rem;
		padding: 0;
		border: none;
		border-radius: 0.375rem;
		background: transparent;
		color: inherit;
		line-height: 1;
		cursor: pointer;
		transition: none;
	}

	div :global(.copy-code-btn:hover),
	div :global(.copy-code-btn:focus-visible),
	div :global(.copy-code-btn:active),
	div :global(.preview-code-btn:hover),
	div :global(.preview-code-btn:focus-visible),
	div :global(.preview-code-btn:active) {
		background: transparent;
		color: inherit;
		transform: none;
	}

	div :global(.copy-code-btn svg),
	div :global(.preview-code-btn svg) {
		width: 0.875rem !important;
		height: 0.875rem !important;
		stroke-width: 2 !important;
	}

	div :global(.code-block-wrapper pre) {
		background: transparent;
		margin: 0;
		border-radius: 0;
		border: none;
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.875);
	}

	/* Mentions and hashtags */
	div :global(.mention) {
		color: hsl(var(--primary));
		font-weight: 500;
		text-decoration: none;
	}

	div :global(.mention:hover) {
		text-decoration: underline;
	}

	/* Keep markdown tables visually stable, also for large generated tables. */
	div :global(table) {
		transition: border-color var(--llampart-motion-hover) var(--llampart-motion-hover-easing);
	}

	div :global(.table-wrapper tbody tr:hover > td) {
		background: color-mix(in oklch, var(--muted) 48%, transparent);
	}

	/* Disable hover effects when rendering user messages */
	.markdown-user-content :global(a),
	.markdown-user-content :global(a:hover) {
		color: inherit;
	}

	.markdown-user-content :global(table:hover) {
		box-shadow: none;
	}

	/* Enhanced blockquotes */
	div :global(blockquote) {
		transition: all var(--llampart-motion-hover) var(--llampart-motion-hover-easing);
		position: relative;
	}

	div :global(blockquote:hover) {
		border-left-width: 6px;
		background: var(--muted);
		transform: translateX(2px);
	}

	div :global(blockquote::before) {
		content: '"';
		position: absolute;
		top: -0.5rem;
		left: 0.5rem;
		font-size: calc(var(--llampart-text-unit, 1rem) * 3);
		color: var(--muted-foreground);
		font-family: serif;
		line-height: 1;
	}

	/* Enhanced images */
	div :global(img) {
		transition: all var(--llampart-motion-image-hover) var(--llampart-motion-hover-easing);
		cursor: pointer;
	}

	/* A framed image grows with its frame; the frame owns the hover lift and shadow. */
	div :global(.llampart-image-frame) {
		transition:
			transform var(--llampart-motion-image-hover) var(--llampart-motion-hover-easing),
			box-shadow var(--llampart-motion-image-hover) var(--llampart-motion-hover-easing);
	}

	div :global(:is(.llampart-image-frame, img:not(.llampart-image-frame img)):hover) {
		transform: scale(1.02);
		box-shadow:
			0 10px 15px -3px rgb(0 0 0 / 0.1),
			0 4px 6px -4px rgb(0 0 0 / 0.1);
	}

	/* Enhanced horizontal rules */
	div :global(hr) {
		border: none;
		height: 2px;
		background: linear-gradient(to right, transparent, var(--border), transparent);
		margin: 2rem 0;
		position: relative;
	}

	div :global(hr::after) {
		content: '';
		position: absolute;
		top: 50%;
		left: 50%;
		transform: translate(-50%, -50%);
		width: 1rem;
		height: 1rem;
		background: var(--border);
		border-radius: 50%;
	}

	/* Scrollable tables */
	div :global(.table-block) {
		position: relative;
		min-height: var(--min-message-height);
		height: auto;
		max-height: none;
		margin: 1.5rem 0;
		overflow: hidden;
		border: var(--llampart-content-frame-border-width) solid
			var(--llampart-content-frame-border-color);
		border-radius: var(--llampart-content-frame-radius);
		background: var(--code-background);
		box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
	}

	div :global(.table-actions) {
		position: absolute;
		top: 0.5rem;
		right: 1rem;
		z-index: 1;
		display: flex;
		align-items: center;
		justify-content: flex-end;
	}

	div :global(.table-preview-button),
	div :global(.table-copy-button) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 1.5rem;
		height: 1.5rem;
		border: none;
		border-radius: 0.375rem;
		background: transparent;
		color: inherit;
		line-height: 1;
		cursor: pointer;
		transition: none;
	}

	/* Text action styling comes from the shared Button primitive; sizing is shared with charts. */
	div :global(.table-csv-button) {
		cursor: pointer;
	}

	div :global(.table-preview-button:hover),
	div :global(.table-preview-button:focus-visible),
	div :global(.table-copy-button:hover),
	div :global(.table-copy-button:focus-visible) {
		background: transparent;
		color: inherit;
		transform: none;
	}

	div :global(.table-preview-button:focus-visible),
	div :global(.table-copy-button:focus-visible) {
		outline: 2px solid currentColor;
		outline-offset: 1px;
	}

	div :global(.table-preview-button:active),
	div :global(.table-copy-button:active) {
		transform: none;
	}

	div :global(.table-preview-button svg),
	div :global(.table-copy-button svg) {
		width: 0.875rem;
		height: 0.875rem;
		stroke-width: 2;
	}

	div :global(.table-wrapper) {
		max-width: 100%;
		height: auto;
		max-height: none;
		overflow-x: auto;
		/* With auto height there is no vertical scroll range, even though visible computes to auto. */
		overflow-y: visible;
		margin: 3rem 0 0;
		padding: 0 1rem 1rem;
		border: none;
		border-radius: 0;
		scrollbar-width: thin;
		scrollbar-color: transparent transparent;
		-webkit-overflow-scrolling: touch;
	}

	/* Both views fill the wrapper's content box, excluding its padding. Native
	   column minima may grow the table beyond it, inside the local scrollport. */
	div :global(.table-wrapper table),
	:global(.table-preview-body .table-preview-wrapper table) {
		display: table;
		table-layout: auto;
		width: 100%;
		min-width: 100%;
		max-width: none;
		margin: 0;
	}

	div :global(.table-wrapper table) {
		border: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
	}

	/* The preview copies only table HTML, not this conversation ancestor. Scale
	   once at the table; leave preview and inherited compact typography alone. */
	.llampart-markdown-content:not(.markdown-inherit-typography) :global(.table-wrapper > table) {
		font-size: 0.92em;
	}

	.llampart-markdown-content:not(.markdown-inherit-typography)
		:global(.table-wrapper code:not(pre code)) {
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.875 * 0.92);
	}

	div :global(.table-wrapper::-webkit-scrollbar) {
		height: 0.4rem;
	}

	div :global(.table-wrapper::-webkit-scrollbar-track) {
		background: transparent;
	}

	div :global(.table-wrapper::-webkit-scrollbar-thumb) {
		background: transparent;
		border-radius: 9999px;
	}

	div :global(.table-wrapper:hover),
	div :global(.table-wrapper:focus-within) {
		scrollbar-color: color-mix(in oklch, var(--muted-foreground) 45%, transparent) transparent;
	}

	div :global(.table-wrapper:hover::-webkit-scrollbar-thumb),
	div :global(.table-wrapper:focus-within::-webkit-scrollbar-thumb) {
		background: color-mix(in oklch, var(--muted-foreground) 45%, transparent);
	}

	div :global(.table-wrapper th),
	div :global(.table-wrapper td),
	:global(.table-preview-body .table-preview-wrapper th),
	:global(.table-preview-body .table-preview-wrapper td) {
		white-space: normal;
		word-break: normal;
		overflow-wrap: normal;
		text-align: left;
	}

	div :global(.table-wrapper .table-cell-content),
	:global(.table-preview-body .table-preview-wrapper .table-cell-content) {
		/* Reserve room for phrases, but cap short values at their natural width.
		   fit-content keeps words intact and lets descriptions use offered space. */
		display: inline-block;
		vertical-align: top;
		width: 24ch;
		min-width: fit-content;
		max-width: max-content;
		white-space: normal;
		word-break: normal;
		overflow-wrap: normal;
	}

	div :global(.table-wrapper [align='right']),
	:global(.table-preview-body .table-preview-wrapper [align='right']) {
		text-align: right;
	}

	div :global(.table-wrapper [align='center']),
	:global(.table-preview-body .table-preview-wrapper [align='center']) {
		text-align: center;
	}

	div :global(.table-wrapper .table-cell-content a),
	:global(.table-preview-wrapper .table-cell-content a) {
		word-break: normal;
		overflow-wrap: normal;
	}

	div :global(blockquote .table-csv-button),
	div :global(blockquote .table-preview-button),
	div :global(blockquote .table-preview-button *),
	div :global(blockquote .table-copy-button),
	div :global(blockquote .table-copy-button *) {
		font-style: normal !important;
	}

	:global(.table-preview-body .table-preview-wrapper) {
		max-width: 100%;
		max-height: calc(80dvh - 5rem) !important;
		overflow: auto !important;
		margin: 0;
		padding: 0;
		border: none;
		border-radius: 0;
		background: transparent;
		box-shadow: none;
		scrollbar-width: thin;
		scrollbar-color: transparent transparent;
		-webkit-overflow-scrolling: touch;
	}

	:global(.table-preview-body .table-preview-wrapper table) {
		border-collapse: collapse;
		border-spacing: 0;
		border: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
		border-radius: 0;
		background: var(--background);
		color: var(--foreground);
		box-shadow: none;
	}

	:global(.table-preview-body .table-preview-wrapper th) {
		border: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
		background: color-mix(in oklch, var(--muted) 82%, var(--background));
		padding: 0.55rem 0.75rem;
		color: var(--foreground);
		font-weight: 650;
		letter-spacing: 0.01em;
		text-align: left;
		vertical-align: middle;
		box-shadow: none;
		text-shadow: none;
	}

	:global(.table-preview-body .table-preview-wrapper td) {
		border: 1px solid color-mix(in oklch, var(--border) 68%, transparent);
		background: var(--background);
		padding: 0.38rem 0.75rem;
		color: var(--foreground);
		font-weight: 400;
		letter-spacing: normal;
		text-align: left;
		vertical-align: middle;
		box-shadow: none;
		text-shadow: none;
	}

	:global(.table-preview-body .table-preview-wrapper tr:nth-child(even)) {
		background: color-mix(in oklch, var(--muted) 24%, transparent);
	}

	:global(.table-preview-body .table-preview-wrapper tr:nth-child(even) td) {
		background: color-mix(in oklch, var(--muted) 24%, transparent);
	}

	:global(.table-preview-body .table-preview-wrapper::-webkit-scrollbar) {
		height: 0.4rem;
	}

	:global(.table-preview-body .table-preview-wrapper::-webkit-scrollbar-track) {
		background: transparent;
	}

	:global(.table-preview-body .table-preview-wrapper::-webkit-scrollbar-thumb) {
		background: transparent;
		border-radius: 9999px;
	}

	:global(.table-preview-body .table-preview-wrapper:hover),
	:global(.table-preview-body .table-preview-wrapper:focus-within) {
		scrollbar-color: color-mix(in oklch, var(--muted-foreground) 45%, transparent) transparent;
	}

	:global(.table-preview-body .table-preview-wrapper:hover::-webkit-scrollbar-thumb),
	:global(.table-preview-body .table-preview-wrapper:focus-within::-webkit-scrollbar-thumb) {
		background: color-mix(in oklch, var(--muted-foreground) 45%, transparent);
	}

	/* Responsive adjustments */
	@media (max-width: 640px) {
		div :global(h1) {
			font-size: calc(var(--llampart-text-unit, 1rem) * 1.5);
		}

		div :global(h2) {
			font-size: calc(var(--llampart-text-unit, 1rem) * 1.25);
		}

		div :global(h3) {
			font-size: calc(var(--llampart-text-unit, 1rem) * 1.125);
		}

		div :global(table) {
			font-size: calc(var(--llampart-text-unit, 1rem) * 0.875);
		}

		.llampart-markdown-content:not(.markdown-inherit-typography) :global(.table-wrapper > table) {
			font-size: calc(var(--llampart-text-unit, 1rem) * 0.875 * 0.92);
		}

		div :global(th),
		div :global(td) {
			padding: 0.375rem 0.5rem;
		}

		div :global(.table-wrapper) {
			padding-right: 0.75rem;
			padding-left: 0.75rem;
		}
	}

	/* Image load error fallback */
	div :global(.image-load-error) {
		display: flex;
		align-items: center;
		justify-content: center;
		margin: 1.5rem 0;
		padding: 1.5rem;
		border-radius: var(--llampart-content-frame-radius);
		background: var(--muted);
		border: 1px dashed var(--border);
	}

	div :global(.image-error-content) {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0.75rem;
		color: var(--muted-foreground);
		text-align: center;
	}

	div :global(.image-error-content svg) {
		opacity: 0.5;
	}

	div :global(.table-block .table-actions) {
		top: 0.9375rem !important;
	}

	div :global(.table-block .table-preview-button),
	div :global(.table-block .table-preview-button svg),
	div :global(.table-block .table-copy-button),
	div :global(.table-block .table-copy-button svg) {
		line-height: 1 !important;
		vertical-align: top !important;
	}
	/* Code/text/Markdown action icon sizing and Markdown rendered-frame scroll layout. */
	div :global(.code-block-actions) {
		flex: 0 0 auto;
		gap: 0.25rem;
		line-height: 1;
	}

	div :global(.copy-code-btn),
	div :global(.preview-code-btn) {
		width: 1.5rem;
		height: 1.5rem;
		min-width: 1.5rem;
		min-height: 1.5rem;
		flex: 0 0 auto;
		line-height: 1;
	}

	div :global(.copy-code-btn > span),
	div :global(.preview-code-btn > span) {
		display: flex;
		width: 100%;
		height: 100%;
		align-items: center;
		justify-content: center;
		line-height: 1;
	}

	div :global(.copy-code-btn svg),
	div :global(.preview-code-btn svg) {
		display: block;
		width: 0.875rem !important;
		height: 0.875rem !important;
		flex: 0 0 auto;
		stroke-width: 2 !important;
	}

	div :global(.markdown-rendered-code-block) {
		display: flex;
		min-height: var(--min-message-height);
		max-height: none;
		flex-direction: column;
		overflow: visible;
	}

	div :global(.markdown-rendered-code-block .code-block-header) {
		position: relative;
		flex: 0 0 auto;
		padding: 1rem 1rem 0.625rem;
		z-index: 2;
		overflow: visible;
		isolation: isolate;
	}

	div :global(.markdown-rendered-code-block .markdown-rendered-code-content) {
		flex: 1 1 auto;
		min-height: 0;
		padding: 1rem 1.25rem 1.25rem;
		overflow-x: auto;
		overflow-y: visible;
		max-height: none;
	}

	.full-height-code-blocks :global(.markdown-rendered-code-block) {
		max-height: none;
	}

	.full-height-code-blocks :global(.markdown-rendered-code-block .markdown-rendered-code-content) {
		overflow-y: visible;
	}
	/* /Code/text/Markdown action icon sizing and Markdown rendered-frame scroll layout. */

	/* llampart-code-header-tooltip-bridge: raw @html code buttons mirror the shared Tooltip primitive. */
	div :global(.code-block-header)::after {
		content: '';
		position: absolute;
		left: 1rem;
		right: 1rem;
		bottom: 0;
		z-index: 0;
		height: 1px;
		background: color-mix(in oklch, var(--border) 48%, transparent);
		pointer-events: none;
	}

	div :global(.code-block-header > *) {
		position: relative;
		z-index: 1;
	}

	div :global(.code-block-actions) {
		position: relative;
		z-index: 3;
		overflow: visible;
	}

	div :global(.download-code-btn[data-llampart-code-tooltip]),
	div :global(.copy-code-btn[data-llampart-code-tooltip]),
	div :global(.preview-code-btn[data-llampart-code-tooltip]) {
		position: relative;
		overflow: visible;
	}

	div :global(.download-code-btn[data-llampart-code-tooltip]:hover::after),
	div :global(.download-code-btn[data-llampart-code-tooltip]:focus-visible::after),
	div :global(.copy-code-btn[data-llampart-code-tooltip]:hover::after),
	div :global(.copy-code-btn[data-llampart-code-tooltip]:focus-visible::after),
	div :global(.preview-code-btn[data-llampart-code-tooltip]:hover::after),
	div :global(.preview-code-btn[data-llampart-code-tooltip]:focus-visible::after) {
		content: attr(data-llampart-code-tooltip);
		position: absolute;
		top: calc(100% + 0.625rem);
		left: 50%;
		z-index: 80;
		width: max-content;
		max-width: min(22rem, calc(100vw - 2rem));
		padding: 0.375rem 0.75rem;
		border-radius: 0.375rem;
		background: var(--primary);
		color: var(--primary-foreground);
		box-shadow: none;
		filter: none;
		font-family: inherit;
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.75);
		font-weight: 500;
		line-height: 1rem;
		letter-spacing: 0;
		text-shadow: none;
		text-transform: none;
		white-space: nowrap;
		transform: translateX(-50%);
		opacity: 1;
		pointer-events: none;
	}

	div :global(.download-code-btn[data-llampart-code-tooltip]:hover::before),
	div :global(.download-code-btn[data-llampart-code-tooltip]:focus-visible::before),
	div :global(.copy-code-btn[data-llampart-code-tooltip]:hover::before),
	div :global(.copy-code-btn[data-llampart-code-tooltip]:focus-visible::before),
	div :global(.preview-code-btn[data-llampart-code-tooltip]:hover::before),
	div :global(.preview-code-btn[data-llampart-code-tooltip]:focus-visible::before) {
		content: '';
		position: absolute;
		top: calc(100% + 0.375rem);
		left: 50%;
		z-index: 79;
		width: 0.625rem;
		height: 0.625rem;
		border-radius: 2px;
		background: var(--primary);
		box-shadow: none;
		filter: none;
		transform: translateX(-50%) rotate(45deg);
		opacity: 1;
		pointer-events: none;
	}

	/* llampart-markdown-inherit-typography-variant
	   Compact containers such as Reasoning can reuse Markdown parsing while keeping
	   their own font family, size and line height. MarkdownContent owns this because
	   it owns markdown presentation resets. */
	div.markdown-inherit-typography,
	div.markdown-inherit-typography :global(*:not(.katex, .katex *)) {
		font-size: inherit !important;
		line-height: inherit !important;
	}

	div.markdown-inherit-typography,
	div.markdown-inherit-typography :global(*:not(code, code *, pre, .katex, .katex *)) {
		font-family: inherit !important;
	}

	div.markdown-inherit-typography :global(:is(h1, h2, h3, h4, h5, h6)) {
		font-size: inherit !important;
		line-height: inherit !important;
		margin: 0.5em 0 0.25em !important;
	}

	div.markdown-inherit-typography :global(p) {
		font-size: inherit !important;
		line-height: inherit !important;
		margin: 0.5em 0 !important;
	}

	div.markdown-inherit-typography :global(ul),
	div.markdown-inherit-typography :global(ol) {
		font-size: inherit !important;
		line-height: inherit !important;
		margin: 0.5em 0 0.5em 1.35em !important;
		padding-inline-start: 0 !important;
	}

	div.markdown-inherit-typography :global(li) {
		font-size: inherit !important;
		line-height: inherit !important;
		margin-bottom: 0.25em !important;
		padding-inline-start: 0.25em !important;
	}

	div.markdown-inherit-typography :global(blockquote) {
		font-size: inherit !important;
		line-height: inherit !important;
		margin: 0.5em 0 !important;
		padding: 0.25em 0.75em !important;
	}

	div.markdown-inherit-typography :global(table) {
		font-size: inherit !important;
		line-height: inherit !important;
		margin: 0.75em 0 !important;
	}

	div.markdown-inherit-typography :global(th),
	div.markdown-inherit-typography :global(td) {
		font-size: inherit !important;
		line-height: inherit !important;
		padding: 0.35em 0.55em !important;
	}

	div.markdown-inherit-typography :global(code),
	div.markdown-inherit-typography :global(pre),
	div.markdown-inherit-typography :global(pre code),
	div.markdown-inherit-typography :global(.code-block-wrapper),
	div.markdown-inherit-typography :global(.code-block-wrapper *:not(.katex, .katex *)),
	div.markdown-inherit-typography :global(.markdown-rendered-code-block),
	div.markdown-inherit-typography :global(.markdown-rendered-code-block *:not(.katex, .katex *)) {
		font-size: inherit !important;
		line-height: inherit !important;
	}

	div.markdown-inherit-typography :global(.code-block-wrapper) {
		margin: 0.75em 0 !important;
		min-height: 0 !important;
	}

	div.markdown-inherit-typography :global(.code-block-header) {
		padding: 0.55em 0.65em 0.4em !important;
	}

	div.markdown-inherit-typography :global(.code-block-scroll-container),
	div.markdown-inherit-typography :global(.streaming-code-scroll-container) {
		min-height: 0 !important;
		padding: 0.65em !important;
	}

	div.markdown-inherit-typography :global(> :first-child),
	div.markdown-inherit-typography :global(.markdown-block:first-child > :first-child),
	div.markdown-inherit-typography :global(.markdown-block:first-child p:first-child),
	div.markdown-inherit-typography :global(.markdown-block:first-child ul:first-child),
	div.markdown-inherit-typography :global(.markdown-block:first-child ol:first-child),
	div.markdown-inherit-typography :global(.markdown-block:first-child blockquote:first-child),
	div.markdown-inherit-typography :global(.markdown-block:first-child pre:first-child),
	div.markdown-inherit-typography :global(.markdown-block:first-child table:first-child) {
		margin-top: 0 !important;
	}

	div.markdown-inherit-typography :global(> :last-child),
	div.markdown-inherit-typography :global(.markdown-block:last-child > :last-child),
	div.markdown-inherit-typography :global(.markdown-block:last-child p:last-child),
	div.markdown-inherit-typography :global(.markdown-block:last-child ul:last-child),
	div.markdown-inherit-typography :global(.markdown-block:last-child ol:last-child),
	div.markdown-inherit-typography :global(.markdown-block:last-child blockquote:last-child),
	div.markdown-inherit-typography :global(.markdown-block:last-child pre:last-child),
	div.markdown-inherit-typography :global(.markdown-block:last-child table:last-child) {
		margin-bottom: 0 !important;
	}

	div:is(.markdown-user-content, .markdown-system-content) :global(> :first-child),
	div:is(.markdown-user-content, .markdown-system-content)
		:global(.markdown-block:first-child > :first-child) {
		margin-top: 0 !important;
	}

	div:is(.markdown-user-content, .markdown-system-content) :global(> :last-child),
	div:is(.markdown-user-content, .markdown-system-content)
		:global(.markdown-block:last-child > :last-child) {
		margin-bottom: 0 !important;
	}
</style>
