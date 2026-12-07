<script lang="ts">
	import { Arc } from 'layerchart/svg';
	import type { ArcProps } from 'layerchart';
	import { Tween } from 'svelte/motion';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	import { onMount } from 'svelte';
	import { MOTION_DURATION, readMotionDuration } from '$lib/motion/timing';
	const motionPolicy = getMotionPolicy();
	let duration = $state<number>(MOTION_DURATION['chart-slice']);
	onMount(() => {
		duration = readMotionDuration(document.documentElement, 'chart-slice');
	});
	let {
		arcProps,
		radius,
		active,
		seriesKey,
		exporting
	}: {
		arcProps: ArcProps;
		radius: number;
		active: boolean;
		seriesKey: string;
		exporting: boolean;
	} = $props();
	const expansion = new Tween(0, {
		duration: () => (motionPolicy.allows('navigation') ? duration : 0)
	});
	$effect(() => {
		void expansion.set(active && !exporting ? 4 : 0, {
			duration: motionPolicy.allows('navigation') ? duration : 0
		});
	});
</script>

<g data-visual-series={seriesKey}>
	<g data-visual-entry>
		<Arc
			{...arcProps}
			class="chart-slice"
			stroke="none"
			outerRadius={radius + (exporting ? 0 : expansion.current)}
			innerRadius={radius * 0.59}
			motion="none"
			opacity={1}
		/>
		<g pointer-events="none">
			<Arc
				{...arcProps}
				fill="none"
				outerRadius={radius + (exporting ? 0 : expansion.current)}
				innerRadius={radius * 0.59}
				motion="none"
				opacity={1}
			/>
		</g>
	</g>
</g>
