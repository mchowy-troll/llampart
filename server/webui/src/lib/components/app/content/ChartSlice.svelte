<script lang="ts">
	import { Arc } from 'layerchart/svg';
	import type { ArcProps } from 'layerchart';
	import { Tween } from 'svelte/motion';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	const motionPolicy = getMotionPolicy();
	let {
		arcProps,
		radius,
		active,
		exporting
	}: {
		arcProps: ArcProps;
		radius: number;
		active: boolean;
		exporting: boolean;
	} = $props();
	const expansion = new Tween(0, { duration: () => (motionPolicy.allows('navigation') ? 140 : 0) });
	$effect(() => {
		void expansion.set(active && !exporting ? 4 : 0, {
			duration: motionPolicy.allows('navigation') ? 140 : 0
		});
	});
</script>

<Arc
	{...arcProps}
	class="chart-slice"
	outerRadius={radius + (exporting ? 0 : expansion.current)}
	innerRadius={radius * 0.59}
	motion="none"
	opacity={1}
/>
