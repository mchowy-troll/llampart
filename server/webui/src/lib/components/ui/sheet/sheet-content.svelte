<script lang="ts" module>
	import { t } from '$lib/i18n';
	import { tv, type VariantProps } from 'tailwind-variants';
	export const sheetVariants = tv({
		base: `border-border/30 fixed z-(--layer-dialog) flex flex-col gap-4 shadow-sm ${PANEL_CLASSES}`,
		variants: {
			side: {
				top: 'inset-x-0 top-0 h-auto border-b',
				bottom: 'inset-x-0 bottom-0 h-auto border-t',
				left: 'inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm',
				right: 'inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm'
			}
		},
		defaultVariants: {
			side: 'right'
		}
	});

	export type Side = VariantProps<typeof sheetVariants>['side'];
</script>

<script lang="ts">
	import { Dialog as SheetPrimitive } from 'bits-ui';
	import XIcon from '@lucide/svelte/icons/x';
	import type { Snippet } from 'svelte';
	import SheetOverlay from './sheet-overlay.svelte';
	import { bindPortalMotion } from '$lib/motion/portal.svelte';
	import { cn, type WithoutChildrenOrChild } from '$lib/components/ui/utils.js';
	import { PANEL_CLASSES } from '$lib/constants';

	let {
		ref = $bindable(null),
		class: className,
		side = 'right',
		portalProps,
		children,
		...restProps
	}: WithoutChildrenOrChild<SheetPrimitive.ContentProps> & {
		portalProps?: SheetPrimitive.PortalProps;
		side?: Side;
		children: Snippet;
	} = $props();
	bindPortalMotion(() => ref, 'dialog');
</script>

<SheetPrimitive.Portal {...portalProps}>
	<SheetOverlay />
	<SheetPrimitive.Content
		bind:ref
		data-slot="sheet-content"
		class={cn(sheetVariants({ side }), className)}
		{...restProps}
	>
		{@render children?.()}
		<SheetPrimitive.Close
			class="absolute top-4 right-4 rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:pointer-events-none"
		>
			<XIcon class="size-4" />
			<span class="sr-only">{t('common.close')}</span>
		</SheetPrimitive.Close>
	</SheetPrimitive.Content>
</SheetPrimitive.Portal>
