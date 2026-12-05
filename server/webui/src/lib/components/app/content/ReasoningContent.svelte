<script lang="ts">
	import MarkdownContent from './MarkdownContent.svelte';
	import type { MotionIdentity } from '$lib/motion/types';
	import type { DatabaseMessageExtra } from '$lib/types/database';
	let {
		content,
		identity,
		visible,
		isStreaming = false,
		markdown = true,
		attachments
	}: {
		content: string;
		identity?: MotionIdentity;
		visible: boolean;
		isStreaming?: boolean;
		markdown?: boolean;
		attachments?: DatabaseMessageExtra[];
	} = $props();
</script>

<div class="llampart-reasoning-content text-xs leading-relaxed break-words">
	<div class="llampart-reasoning-markdown">
		<MarkdownContent
			{content}
			{attachments}
			{isStreaming}
			inheritTypography
			motionIdentity={identity}
			motionVisible={visible}
			baselineOnMount
			plainText={!markdown}
		/>
	</div>
</div>

<style>
	.llampart-reasoning-content {
		font-family: inherit;
		font-size: calc(var(--llampart-text-unit, 1rem) * 0.75);
		line-height: 1.625;
	}

	.llampart-reasoning-markdown {
		font-family: inherit;
		font-size: inherit;
		line-height: inherit;
	}
</style>
