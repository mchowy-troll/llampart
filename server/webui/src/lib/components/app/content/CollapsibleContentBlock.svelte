<script lang="ts">
	import { t } from '$lib/i18n';
	import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';
	import * as Collapsible from '$lib/components/ui/collapsible/index.js';
	import { buttonVariants } from '$lib/components/ui/button/index.js';
	import { Card } from '$lib/components/ui/card';
	import { createAutoScrollController } from '$lib/hooks/use-auto-scroll.svelte';
	import type { Snippet } from 'svelte';
	import type { Component } from 'svelte';
	import { onDestroy } from 'svelte';

	interface Props {
		open?: boolean;
		class?: string;
		icon?: Component;
		iconClass?: string;
		title: string;
		subtitle?: string;
		isStreaming?: boolean;
		onToggle?: () => void;
		children: Snippet;
	}

	let {
		open = $bindable(false),
		class: className = '',
		icon: Icon,
		iconClass = 'h-4 w-4',
		title,
		subtitle,
		isStreaming = false,
		onToggle,
		children
	}: Props = $props();

	let contentContainer: HTMLDivElement | undefined = $state();
	const autoScroll = createAutoScrollController();
	onDestroy(() => autoScroll.destroy());

	$effect(() => {
		autoScroll.setContainer(contentContainer);
	});

	$effect(() => {
		// Only auto-scroll when open and streaming
		autoScroll.updateInterval(open && isStreaming);
	});

	function handleScroll() {
		autoScroll.handleScroll();
	}
</script>

<Collapsible.Root
	{open}
	onOpenChange={(value) => {
		open = value;
		onToggle?.();
	}}
	class={className}
>
	<Card class="llampart-agentic-panel gap-0 bg-muted/30 py-0 shadow-none">
		<Collapsible.Trigger
			class="flex min-h-10 w-full cursor-pointer items-center justify-between px-4 py-2.5"
		>
			<div class="flex items-center gap-2 text-muted-foreground">
				{#if Icon}
					<Icon class={iconClass} />
				{/if}

				<span class="text-sm leading-snug font-normal">{title}</span>

				{#if subtitle}
					<span class="llampart-agentic-panel-subtitle text-xs font-normal italic">{subtitle}</span>
				{/if}
			</div>

			<div
				class={buttonVariants({
					variant: 'ghost',
					size: 'sm',
					class: 'h-6 w-6 p-0 text-muted-foreground hover:text-foreground'
				})}
			>
				<ChevronsUpDownIcon class="h-4 w-4" />

				<span class="sr-only">{t('interfaceText.toggleContent')}</span>
			</div>
		</Collapsible.Trigger>

		<Collapsible.Content>
			<div
				bind:this={contentContainer}
				class="llampart-message-panel-scrollport overflow-y-auto overscroll-contain border-t border-border/70"
				onscroll={handleScroll}
				style="min-height: var(--min-message-height); max-height: var(--max-message-height);"
			>
				{@render children()}
			</div>
		</Collapsible.Content>
	</Card>
</Collapsible.Root>

<style>
	:global(.llampart-agentic-panel) {
		border: var(--llampart-message-panel-border-width) solid var(--llampart-message-panel-border);
		border-radius: var(--llampart-message-panel-radius);
		overflow: clip;
		box-shadow: none;
	}

	.llampart-message-panel-scrollport {
		padding-inline: var(--llampart-message-panel-inset);
		padding-bottom: var(--llampart-message-panel-inset);
		border-end-start-radius: var(--llampart-message-panel-radius);
		border-end-end-radius: var(--llampart-message-panel-radius);
	}
</style>
