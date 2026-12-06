<script lang="ts">
	import { Tooltip as TooltipPrimitive } from 'bits-ui';
	import { cn } from '$lib/components/ui/utils.js';
	import { bindPortalMotion } from '$lib/motion/portal.svelte';

	let {
		ref = $bindable(null),
		class: className,
		sideOffset = 0,
		side = 'top',
		children,
		arrowClasses,
		noPortal = false,
		...restProps
	}: TooltipPrimitive.ContentProps & {
		arrowClasses?: string;
		noPortal?: boolean;
	} = $props();
	bindPortalMotion(() => ref);

	const contentClass = $derived(
		cn(
			'z-50 w-fit origin-(--bits-tooltip-content-transform-origin) rounded-md bg-primary px-3 py-1.5 text-xs text-balance text-primary-foreground',
			className
		)
	);
</script>

{#snippet tooltipContent()}
	<TooltipPrimitive.Content
		bind:ref
		data-slot="tooltip-content"
		{sideOffset}
		{side}
		class={contentClass}
		{...restProps}
	>
		{@render children?.()}
		<TooltipPrimitive.Arrow>
			{#snippet child({ props })}
				<div
					class={cn(
						'z-50 size-2.5 rotate-45 rounded-[2px] bg-primary',
						'data-[side=top]:translate-x-1/2 data-[side=top]:translate-y-[calc(-50%_+_2px)]',
						'data-[side=bottom]:-translate-x-1/2 data-[side=bottom]:-translate-y-[calc(-50%_+_1px)]',
						'data-[side=right]:translate-x-[calc(50%_+_2px)] data-[side=right]:translate-y-1/2',
						'data-[side=left]:-translate-y-[calc(50%_-_3px)]',
						arrowClasses
					)}
					{...props}
				></div>
			{/snippet}
		</TooltipPrimitive.Arrow>
	</TooltipPrimitive.Content>
{/snippet}

{#if noPortal}
	{@render tooltipContent()}
{:else}
	<TooltipPrimitive.Portal>
		{@render tooltipContent()}
	</TooltipPrimitive.Portal>
{/if}
