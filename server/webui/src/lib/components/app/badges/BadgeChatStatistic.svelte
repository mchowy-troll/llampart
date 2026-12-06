<script lang="ts">
	import BadgeInfo from '$lib/components/app/badges/BadgeInfo.svelte';
	import * as Tooltip from '$lib/components/ui/tooltip';
	import { copyToClipboard } from '$lib/utils';
	import type { Component, Snippet } from 'svelte';
	import { mergeProps } from 'bits-ui';
	import { cn } from '$lib/components/ui/utils';
	import { numberSlot } from '$lib/actions/number-slot';

	interface Props {
		class?: string;
		icon: Component;
		value: string | number;
		tooltipLabel?: string;
		tooltipContent?: Snippet;
	}

	let { class: className = '', icon: Icon, value, tooltipLabel, tooltipContent }: Props = $props();

	function handleClick() {
		void copyToClipboard(String(value));
	}
</script>

{#snippet statisticValue()}
	<span use:numberSlot={value}></span>
{/snippet}

{#if tooltipLabel || tooltipContent}
	<Tooltip.Root>
		<Tooltip.Trigger>
			{#snippet child({ props })}
				<BadgeInfo
					{...mergeProps(props, { onclick: handleClick })}
					class={cn('tabular-nums', className)}
					aria-label={tooltipLabel ? `${tooltipLabel}: ${value}` : undefined}
				>
					{#snippet icon()}
						<Icon class="h-3 w-3" />
					{/snippet}

					{@render statisticValue()}
				</BadgeInfo>
			{/snippet}
		</Tooltip.Trigger>
		<Tooltip.Content>
			{#if tooltipContent}
				{@render tooltipContent()}
			{:else}
				<p>{tooltipLabel}</p>
			{/if}
		</Tooltip.Content>
	</Tooltip.Root>
{:else}
	<BadgeInfo class={cn('tabular-nums', className)} onclick={handleClick}>
		{#snippet icon()}
			<Icon class="h-3 w-3" />
		{/snippet}

		{@render statisticValue()}
	</BadgeInfo>
{/if}
