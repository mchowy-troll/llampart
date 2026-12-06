<script lang="ts">
	import type { ChartResult } from '$lib/charts/chart-schema';
	import { t } from '$lib/i18n';
	import VisualizationFallback from './VisualizationFallback.svelte';
	import VisualizationLoading from './VisualizationLoading.svelte';
	import VisualizationHeader from './VisualizationHeader.svelte';
	import { chartSourceTitle } from '$lib/charts/chart-title';
	import { diagnostic, type VisualizationDiagnostic } from '$lib/visualizations/diagnostics';
	import { untrack } from 'svelte';
	let {
		result,
		source,
		motionIdentity = '',
		historical = false
	}: {
		result: ChartResult;
		source: string;
		historical?: boolean;
		motionIdentity?: string;
	} = $props();
	let title = $derived(
		(result.success ? result.spec.title : chartSourceTitle(source)) || t('charts.title')
	);
	let valid = $derived(result.success);
	let renderer = $state<typeof import('./ChartFrame.svelte')>();
	let moduleFailed = $state(false);
	const instanceId = $props.id();
	let failedRender = $state<{ source: string; reset: () => void }>();
	$effect(() => {
		if (failedRender && failedRender.source !== source) {
			untrack(failedRender.reset);
			failedRender = undefined;
		}
	});
	$effect(() => {
		if (!valid) return;
		let disposed = false;
		moduleFailed = false;
		void loadRenderer().then(
			(module) => {
				if (!disposed) renderer = module;
			},
			() => {
				if (!disposed) moduleFailed = true;
			}
		);
		return () => {
			disposed = true;
		};
	});

	async function loadRenderer() {
		try {
			return await import('./ChartFrame.svelte');
		} catch {
			// A stale/unavailable module is not a schema validation failure.
			console.error('Chart renderer import failed: chart.module');
			throw new Error('chart.module');
		}
	}
</script>

{#snippet fallback(problem: VisualizationDiagnostic)}
	<VisualizationFallback {source} {title} kind="chart" {problem} />
{/snippet}

{#if result.success}
	<svelte:boundary
		onerror={(_error, reset) => {
			console.error('Chart rendering failed: chart.render');
			failedRender = { source, reset };
		}}
	>
		{#if moduleFailed}
			{@render fallback(diagnostic('chart.module'))}
		{:else if renderer}
			<renderer.default
				spec={result.spec}
				motionIdentity={motionIdentity || instanceId}
				{historical}
			/>
		{:else}
			<figure class="llampart-visualization-frame llampart-chart-frame" aria-label={title}>
				<VisualizationHeader
					{title}
					kind="chart"
					formats={['png', 'svg', 'csv']}
					exporting={false}
					unavailable
					exportLabel={t('charts.export')}
					previewLabel={t('charts.preview')}
					onexport={() => {}}
					onpreview={() => {}}
				/>
				<VisualizationLoading kind="chart" spec={result.spec} />
			</figure>
		{/if}
		{#snippet failed()}{@render fallback(diagnostic('chart.render'))}{/snippet}
	</svelte:boundary>
{:else}
	{@render fallback(result.success ? diagnostic('chart.render') : result.diagnostic)}
{/if}
