<script lang="ts">
	import { Dialog as DialogPrimitive } from 'bits-ui';
	import { cn } from '$lib/components/ui/utils';
	import { bindPortalMotion } from '$lib/motion/portal.svelte';

	let {
		ref = $bindable(null),
		class: className,
		...restProps
	}: DialogPrimitive.OverlayProps = $props();
	bindPortalMotion(() => ref, 'dialog');
</script>

<DialogPrimitive.Overlay
	bind:ref
	data-slot="dialog-overlay"
	class={cn('llampart-dialog-overlay fixed inset-0 z-(--layer-dialog) bg-black/50 ', className)}
	{...restProps}
/>
