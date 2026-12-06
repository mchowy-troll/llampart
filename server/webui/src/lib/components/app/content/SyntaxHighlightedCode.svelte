<script lang="ts">
	import { browser } from '$app/env';
	import { onDestroy } from 'svelte';
	import { contentEntrance } from '$lib/motion/content-entrance';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	import {
		getMessagePresentation,
		isHistoricalPresentation
	} from '$lib/contexts/message-presentation.context';

	import {
		escapeCodeHtml,
		highlightCodeAsync,
		loadHighlightThemeCss
	} from '$lib/utils/syntax-highlighting';

	interface Props {
		code: string;
		language?: string;
		class?: string;
		maxHeight?: string;
		maxWidth?: string;
		motionIdentity?: string;
		isStreaming?: boolean;
		animateEntrance?: boolean;
	}

	let {
		code,
		language = 'text',
		class: className = '',
		maxHeight = '60vh',
		maxWidth = '',
		motionIdentity,
		isStreaming = false,
		animateEntrance = true
	}: Props = $props();

	let highlightedHtml = $state('');
	let highlightRequestId = 0;
	let ready = $state(false);
	let destroyed = false;
	let themeRevision = 0;
	let themeStyle: HTMLStyleElement | undefined;
	const motionPolicy = getMotionPolicy();
	const presentation = getMessagePresentation();
	const entranceReceipts = presentation?.contentEntrances ?? new Set<string>();
	const instanceId = $props.id();

	async function loadHighlightTheme() {
		if (!browser) return;

		const revision = ++themeRevision;
		const style = document.createElement('style');
		style.setAttribute('data-highlight-theme-preview', 'true');
		style.textContent = await loadHighlightThemeCss();
		if (destroyed || revision !== themeRevision) return;
		themeStyle?.remove();
		themeStyle = style;
		document.head.appendChild(style);
	}

	async function updateHighlightedHtml(codeToHighlight: string, languageToHighlight: string) {
		const requestId = ++highlightRequestId;

		if (!codeToHighlight) {
			highlightedHtml = '';
			ready = false;
			return;
		}

		highlightedHtml = escapeCodeHtml(codeToHighlight);
		ready = true; // committed readable code; highlighting is an optional enhancement

		try {
			const html = await highlightCodeAsync(codeToHighlight, languageToHighlight);
			if (
				!destroyed &&
				requestId === highlightRequestId &&
				code === codeToHighlight &&
				language === languageToHighlight
			)
				highlightedHtml = html;
		} catch {
			/* The already committed escaped code remains readable. */
		}
	}

	$effect(() => {
		void loadHighlightTheme();
	});

	$effect(() => {
		void updateHighlightedHtml(code, language);
	});
	onDestroy(() => {
		destroyed = true;
		highlightRequestId++;
		themeRevision++;
		themeStyle?.remove();
	});
</script>

<div
	class="code-preview-wrapper rounded-lg border border-border bg-muted {className}"
	style="max-height: {maxHeight}; max-width: {maxWidth};"
>
	<!-- Needs to be formatted as single line for proper rendering -->
	<pre
		class="m-0"
		use:contentEntrance={{
			policy: motionPolicy,
			identity: `code:${motionIdentity ?? instanceId}`,
			ready,
			visible: animateEntrance,
			kind: 'code',
			seen: entranceReceipts,
			historical: isHistoricalPresentation(presentation, { streamingCode: isStreaming })
		}}><code class="hljs text-sm leading-relaxed">{@html highlightedHtml}</code></pre>
</div>

<style>
	.code-preview-wrapper {
		font-family:
			ui-monospace, SFMono-Regular, 'SF Mono', Monaco, 'Cascadia Code', 'Roboto Mono', Consolas,
			'Liberation Mono', Menlo, monospace;
	}

	.code-preview-wrapper pre {
		background: transparent;
	}

	.code-preview-wrapper code {
		background: transparent;
	}
</style>
