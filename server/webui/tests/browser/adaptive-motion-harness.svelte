<script lang="ts">
	import { onDestroy } from 'svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import ChatMessageAgenticContent from '$lib/components/app/chat/ChatMessages/ChatMessageAgenticContent.svelte';
	import { setMessagePresentation } from '$lib/contexts/message-presentation.context';
	import { createMotionPolicy, setMotionPolicy } from '$lib/motion/policy.svelte';
	import { frostedGlassTheme } from '$lib/themes/frosted-glass';
	import * as Dialog from '$lib/components/ui/dialog';
	import * as Tooltip from '$lib/components/ui/tooltip';
	import * as AlertDialog from '$lib/components/ui/alert-dialog';
	import ChatScreenProcessingInfo from '$lib/components/app/chat/ChatScreen/ChatScreenProcessingInfo.svelte';
	import ChatMessageStatistics from '$lib/components/app/chat/ChatMessages/ChatMessageStatistics.svelte';
	import CollapsibleContentBlock from '$lib/components/app/content/CollapsibleContentBlock.svelte';
	import DiagramBlock from '$lib/components/app/content/DiagramBlock.svelte';
	import ChartFrame from '$lib/components/app/content/ChartFrame.svelte';
	import { sidebarDrag } from '$lib/actions/sidebar-drag';
	import { settingsStore } from '$lib/stores/settings.svelte';
	import DialogChatSettings from '$lib/components/app/dialogs/DialogChatSettings.svelte';
	import DialogAboutLlampart from '$lib/components/app/dialogs/DialogAboutLlampart.svelte';
	import type { DatabaseMessage } from '$lib/types/database';
	import { MessageType } from '$lib/enums';
	let content = $state('');
	let reasoning = $state('');
	let streaming = $state(true);
	let enabled = $state(true);
	let identity = $state(0);
	let open = $state(false);
	let alertOpen = $state(false);
	let settingsOpen = $state(false);
	let aboutMounted = $state(false);
	let repair = $state(false);
	let diagram = $state(false);
	let chart = $state(false);
	let rate = $state(9.9);
	let tokens = $state(9);
	let milliseconds = $state(999);
	let panelOpen = $state(true);
	const ledgers = new SvelteMap<string, import('$lib/motion/rendered-text').RenderedTextLedger>();
	const receipts = new SvelteSet<string>();
	setMessagePresentation({
		historical: false,
		motionLedgers: ledgers,
		contentEntrances: receipts,
		initialSources: new Map()
	});
	const policy = createMotionPolicy(
		() => enabled,
		() => frostedGlassTheme.motion
	);
	setMotionPolicy(policy);
	$effect(() => policy.attach(window));
	const original = document.documentElement.dataset.llampartMotion;
	$effect(() => {
		document.documentElement.dataset.llampartMotion = policy.enabled ? 'on' : 'off';
	});
	onDestroy(() => {
		if (original === undefined) delete document.documentElement.dataset.llampartMotion;
		else document.documentElement.dataset.llampartMotion = original;
	});
	const message = $derived<DatabaseMessage>({
		id: `motion-${identity}`,
		convId: 'motion-harness',
		type: MessageType.TEXT,
		role: 'assistant',
		content,
		reasoningContent: reasoning || undefined,
		timestamp: 0,
		parent: null,
		children: []
	});
	export function reset(source = '', active = true, thought = '') {
		identity++;
		content = source;
		reasoning = thought;
		streaming = active;
		ledgers.clear();
		receipts.clear();
	}
	export function update(source: string, active = true, thought = reasoning) {
		content = source;
		streaming = active;
		reasoning = thought;
	}
	export function motion(value: boolean) {
		enabled = value;
	}
	export function dialog(value: boolean) {
		open = value;
	}
	export function alert(value: boolean) {
		alertOpen = value;
	}
	export function settings(value: boolean) {
		settingsOpen = value;
	}
	export function about(value: boolean) {
		if (value) localStorage.removeItem('Llampart.aboutDismissedVersion');
		aboutMounted = value;
	}
	export function repairs(value = true) {
		repair = value;
	}
	export function diagramReady(value = true) {
		diagram = value;
	}
	export function chartReady(value = true) {
		chart = value;
	}
	export function statistics(value: number, count: number, time: number) {
		rate = value;
		tokens = count;
		milliseconds = time;
	}
	export function locale(value: import('$lib/i18n').InterfaceLanguage) {
		settingsStore.config = { ...settingsStore.config, interfaceLanguage: value };
	}
	export function clocks() {
		return [...ledgers.values()].flatMap((ledger) => [...ledger.records.values()]);
	}
</script>

<Tooltip.Provider>
	<section id="adaptive-motion-harness" class="fixed inset-0 z-40 overflow-auto p-12">
		{#if repair}
			<div id="repair-stats"><ChatScreenProcessingInfo /></div>
			<div id="repair-footer" class="my-4">
				<ChatMessageStatistics
					timings={{
						prompt_n: tokens,
						predicted_n: tokens,
						predicted_ms: milliseconds,
						predicted_per_second: rate
					}}
					predictedTokens={tokens}
					predictedMs={milliseconds}
					promptTokens={tokens}
				/>
			</div>
			<div
				id="repair-drag"
				class="h-12 w-96 border"
				use:sidebarDrag={{ enabled: true, getMode: () => 'wide', onModeChange: () => {} }}
			>
				Blank drag surface
			</div>
			<p id="repair-selection">Text available for native selection after the gesture.</p>
			<CollapsibleContentBlock bind:open={panelOpen} title="Tools fixture">
				<pre>tool result line 1
tool result line 2</pre>
			</CollapsibleContentBlock>
			{#if diagram}<DiagramBlock
					source="flowchart LR\n A[Ready] --> B[Safe inset]"
					motionIdentity={`repair-diagram-${identity}`}
				/>{/if}
			{#if chart}<ChartFrame
					spec={{
						type: 'line',
						orientation: 'vertical',
						format: 'number',
						decimals: 2,
						title: 'Ready chart — safe inset',
						xKey: 'x',
						series: [{ key: 'y', label: 'Y' }],
						data: [
							{ x: 'A', y: 1 },
							{ x: 'B', y: 2 }
						]
					}}
					motionIdentity={`repair-chart-${identity}`}
				/>{/if}
		{/if}
		{#key identity}
			<ChatMessageAgenticContent {message} isStreaming={streaming}>
				{#snippet footer()}<div class="assistant-message-footer">
						Natural footer — 16:10 dialogs unchanged
					</div>{/snippet}
			</ChatMessageAgenticContent>
		{/key}
	</section>
	<Dialog.Root bind:open>
		<Dialog.Content>
			<Dialog.Title>Motion portal</Dialog.Title>
			<Dialog.Description>Focus and Escape remain owned by Bits UI.</Dialog.Description>
			<input aria-label="Motion portal input" />
			<button
				onclick={() => {
					open = false;
				}}>Close harness dialog</button
			>
		</Dialog.Content>
	</Dialog.Root>
	<AlertDialog.Root bind:open={alertOpen}>
		<AlertDialog.Content>
			<AlertDialog.Title>Repair alert</AlertDialog.Title>
			<AlertDialog.Description>Bits owns presence and focus.</AlertDialog.Description>
			<AlertDialog.Cancel>Cancel repair alert</AlertDialog.Cancel>
		</AlertDialog.Content>
	</AlertDialog.Root>
	<DialogChatSettings bind:open={settingsOpen} />
	{#if aboutMounted}<DialogAboutLlampart />{/if}
</Tooltip.Provider>
