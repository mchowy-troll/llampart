<script lang="ts">
	import { Popover as PopoverPrimitive } from 'bits-ui';
	import PopoverPortal from './popover-portal.svelte';
	import { bindPortalMotion } from '$lib/motion/portal.svelte';
	import { cn, type WithoutChildrenOrChild } from '$lib/components/ui/utils.js';
	import type { ComponentProps } from 'svelte';

	let {
		ref = $bindable(null),
		class: className,
		sideOffset = 4,
		side,
		align = 'center',
		collisionPadding = 8,
		avoidCollisions = true,
		portalProps,
		...restProps
	}: PopoverPrimitive.ContentProps & {
		portalProps?: WithoutChildrenOrChild<ComponentProps<typeof PopoverPortal>>;
	} = $props();
	bindPortalMotion(() => ref);
</script>

<PopoverPortal {...portalProps}>
	<PopoverPrimitive.Content
		bind:ref
		data-slot="popover-content"
		{sideOffset}
		{side}
		{align}
		{collisionPadding}
		{avoidCollisions}
		class={cn(
			'z-50 w-72 origin-(--bits-popover-content-transform-origin) rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-hidden',
			className
		)}
		{...restProps}
	/>
</PopoverPortal>
