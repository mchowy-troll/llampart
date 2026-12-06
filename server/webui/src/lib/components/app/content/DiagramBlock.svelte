<script lang="ts">
	import { tick } from 'svelte';
	import { contentEntrance } from '$lib/motion/content-entrance';
	import { entryReady, getConversationEntry } from '$lib/motion/conversation-entry.svelte';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	import { getMessagePresentation } from '$lib/contexts/message-presentation.context';
	import VisualizationLoading from './VisualizationLoading.svelte';
	import VisualizationHeader from './VisualizationHeader.svelte';
	import VisualizationPreview from './VisualizationPreview.svelte';
	import { settingsStore } from '$lib/stores/settings.svelte';
	import { t } from '$lib/i18n';
	import { diagramType } from '$lib/diagrams/mermaid-policy';
	import { diagramTypography } from '$lib/diagrams/mermaid-presentation';
	import { mountDiagram } from '$lib/diagrams/diagram-svg';
	import { diagramTitle } from '$lib/diagrams/diagram-title';
	import VisualizationFallback from './VisualizationFallback.svelte';
	import {
		diagnostic,
		visualizationFailure,
		VisualizationError,
		type VisualizationDiagnostic
	} from '$lib/visualizations/diagnostics';

	let {
		source,
		motionIdentity = '',
		allowed = true,
		historical = false,
		contextTitle
	}: {
		source: string;
		allowed?: boolean;
		historical?: boolean;
		contextTitle?: string;
		motionIdentity?: string;
	} = $props();
	let title = $derived(diagramTitle(source) || contextTitle || t('diagrams.title'));
	const motionPolicy = getMotionPolicy();
	const conversationEntry = getConversationEntry();
	const entranceReceipts = getMessagePresentation()?.contentEntrances ?? new Set<string>();
	let contentReady = $state(false);
	let frame: HTMLDivElement;
	let svg = $state('');
	let installedSource = $state('');
	let installedTitle = $state('');
	let displayedTitle = $derived(svg ? installedTitle : title);
	let problem = $state<VisualizationDiagnostic | undefined>();
	let open = $state(false);
	let exporting = $state(false);
	let exportError = $state(false);
	let viewportRevision = $state(0);
	let viewportWidth = $state(0);
	function observeWidth(node: HTMLDivElement) {
		const observer = new ResizeObserver(([entry]) => (viewportWidth = entry.contentRect.width));
		observer.observe(node);
		return { destroy: () => observer.disconnect() };
	}
	let lastTypography = '';
	let active: AbortController | undefined;
	let request = 0;
	let appearance = $derived.by(() => {
		// Presentation reads the transactional overlay; requests still use only
		// committed config through withChatInstructions()/the provider snapshot.
		const settings = settingsStore.appearanceConfig;
		return JSON.stringify([
			settings.fontFamily,
			settings.fontVariant,
			settings.fontSize,
			settings.uiScale,
			settings.theme,
			settings.frostedGlassWallpaper,
			settings.interfaceLanguage
		]);
	});

	$effect(() => {
		void appearance;
		const input = source;
		const inputTitle = title;
		const enabled = allowed;
		void viewportRevision;
		const width = /^\s*(?:%%[^\n]*\n\s*)*gantt\b/.test(input) ? viewportWidth : undefined;
		const revision = ++request;
		let disposed = false;
		async function update() {
			await tick();
			if (disposed) return;
			const font = diagramTypography(frame);
			lastTypography = JSON.stringify(font);
			active?.abort();
			const controller = new AbortController();
			active = controller;
			contentReady = false;
			problem = undefined;
			exportError = false;
			let stage: 'policy' | 'module' | 'render' = 'policy';
			try {
				if (!enabled) throw new VisualizationError(diagnostic('diagram.countLimit'));
				diagramType(input);
				stage = 'module';
				const { renderDiagram } = await import('$lib/diagrams/mermaid-runtime');
				if (disposed || revision !== request || controller.signal.aborted) return;
				stage = 'render';
				const result = await renderDiagram(input, font, controller.signal, 'rounded', width);
				if (!disposed && revision === request && !controller.signal.aborted) {
					svg = result;
					installedSource = input;
					installedTitle = inputTitle;
				}
			} catch (error) {
				if (!disposed && revision === request && !controller.signal.aborted) {
					const failure = visualizationFailure(
						error,
						stage === 'module' ? 'diagram.module' : 'diagram.render'
					);
					if (failure.code !== 'diagram.cancelled') {
						console.error(`Mermaid ${stage} failed: ${failure.code}`);
						problem = failure;
					}
				}
			}
		}
		void update();
		return () => {
			disposed = true;
			active?.abort();
		};
	});

	async function download(format: 'png' | 'svg') {
		if (!svg || exporting) return;
		const snapshot = svg;
		const signal = active?.signal;
		exporting = true;
		exportError = false;
		try {
			const { exportDiagram } = await import('$lib/diagrams/diagram-export');
			await exportDiagram(snapshot, frame, format, displayedTitle, signal);
		} catch {
			if (!signal?.aborted) exportError = true;
		} finally {
			exporting = false;
		}
	}
</script>

<svelte:window
	onresize={() => {
		if (frame && JSON.stringify(diagramTypography(frame)) !== lastTypography) viewportRevision++;
	}}
/>

<div
	bind:this={frame}
	use:observeWidth
	use:entryReady={{ entry: conversationEntry, ready: contentReady || !!problem }}
	class="diagram-typography"
>
	{#if problem}
		<VisualizationFallback {source} {title} kind="diagram" {problem} />
	{:else if svg || (historical && allowed)}
		<figure class="llampart-visualization-frame llampart-diagram-frame" aria-label={displayedTitle}>
			<VisualizationHeader
				title={displayedTitle}
				kind="diagram"
				formats={['png', 'svg']}
				{exporting}
				unavailable={!svg}
				exportLabel={t('diagrams.export')}
				previewLabel={t('diagrams.preview')}
				onexport={(format) => download(format as 'png' | 'svg')}
				onpreview={() => (open = true)}
			/>
			{#if svg}
				<div
					class="diagram-surface"
					use:mountDiagram={{
						svg,
						label: displayedTitle,
						policy: motionPolicy,
						onready: () => {
							contentReady = true;
						}
					}}
					use:contentEntrance={{
						policy: motionPolicy,
						identity: `diagram:${motionIdentity}:${installedSource}`,
						ready: contentReady,
						kind: 'diagram',
						seen: entranceReceipts,
						historical: conversationEntry?.suppress(historical) ?? historical
					}}
				></div>
			{:else}
				<VisualizationLoading kind="diagram" />
			{/if}
			{#if exportError}<div class="diagram-error" role="alert">
					{t('diagrams.exportError')}
				</div>{/if}
		</figure>
	{:else}
		<div class="llampart-inline-processing-status" role="status">{t('diagrams.preparing')}</div>
	{/if}
</div>

<VisualizationPreview bind:open title={displayedTitle} kind="diagram">
	{#if svg}<div
			use:mountDiagram={{ svg, preview: true, label: displayedTitle, policy: motionPolicy }}
		></div>{/if}
</VisualizationPreview>

<style>
	.diagram-typography {
		min-width: 0;
		max-width: 100%;
		font: inherit;
	}
	.diagram-surface {
		min-width: 0;
		overflow: hidden;
		/* The SVG is isolated in ShadowRoot; no translation is delegated across
		   that boundary. Its host deliberately remains fade-only. */
		padding: var(--llampart-visualization-body-space);
	}
	.diagram-error {
		padding: 0 1rem 1rem;
		font-size: 0.875em;
	}
</style>
