<script lang="ts">
	import { AlertDialog as AlertDialogPrimitive } from 'bits-ui';
	import { cn } from '$lib/components/ui/utils.js';
	import { bindPortalMotion } from '$lib/motion/portal.svelte';

	let {
		ref = $bindable(null),
		class: className,
		...restProps
	}: AlertDialogPrimitive.OverlayProps = $props();
	bindPortalMotion(() => ref, 'dialog');
</script>

<AlertDialogPrimitive.Overlay
	bind:ref
	data-slot="alert-dialog-overlay"
	class={cn('fixed inset-0 z-(--layer-dialog) bg-black/50', className)}
	{...restProps}
/>
