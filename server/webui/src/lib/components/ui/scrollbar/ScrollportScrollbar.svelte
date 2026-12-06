<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { SCROLLBAR_KEYBOARD_STEP_PX, SCROLLBAR_WHEEL_LINE_PX } from '$lib/constants/scrollbar';
	import type { ScrollbarController } from '$lib/types/scrollbar';
	import { pointerScrollProgress } from '$lib/utils/scrollbar';

	let {
		controller,
		controls,
		label,
		resetKey
	}: {
		controller: ScrollbarController;
		controls: string;
		label: string;
		resetKey?: unknown;
	} = $props();
	let track = $state<HTMLDivElement | undefined>();
	let thumb = $state<HTMLDivElement | undefined>();
	// Pointer capture metadata only; presentation/scroll state lives in the owner.
	let pointerId: number | null = null;
	let grabOffset = 0;

	function move(clientY: number) {
		const trackElement = track;
		const thumbElement = thumb;
		if (!trackElement?.isConnected || !thumbElement?.isConnected) return;
		const rail = trackElement.getBoundingClientRect();
		controller.scrollToProgress(
			pointerScrollProgress(
				clientY,
				rail.top,
				rail.height,
				thumbElement.getBoundingClientRect().height,
				grabOffset
			)
		);
	}

	function start(event: PointerEvent) {
		if (event.button !== 0 || !event.isPrimary) return;
		const trackElement = track;
		const thumbElement = thumb;
		if (!trackElement?.isConnected || !thumbElement?.isConnected) return;
		event.preventDefault();
		trackElement.focus({ preventScroll: true });
		const box = thumbElement.getBoundingClientRect();
		grabOffset = event.target === thumbElement ? event.clientY - box.top : box.height / 2;
		pointerId = event.pointerId;
		trackElement.setPointerCapture(event.pointerId);
		controller.beginScrollbarDrag();
		move(event.clientY);
	}

	function finish(event?: PointerEvent) {
		if (pointerId === null || (event && event.pointerId !== pointerId)) return;
		const captured = pointerId;
		const trackElement = track;
		pointerId = null;
		if (trackElement?.hasPointerCapture(captured)) trackElement.releasePointerCapture(captured);
		controller.endScrollbarDrag();
	}

	function key(event: KeyboardEvent) {
		switch (event.key) {
			case 'ArrowUp':
				controller.scrollByPixels(-SCROLLBAR_KEYBOARD_STEP_PX);
				break;
			case 'ArrowDown':
				controller.scrollByPixels(SCROLLBAR_KEYBOARD_STEP_PX);
				break;
			case 'PageUp':
				controller.scrollPage(-1);
				break;
			case 'PageDown':
				controller.scrollPage(1);
				break;
			case ' ':
				controller.scrollPage(event.shiftKey ? -1 : 1);
				break;
			case 'Home':
				controller.scrollToProgress(0);
				break;
			case 'End':
				controller.scrollToProgress(1);
				break;
			default:
				return;
		}
		event.preventDefault();
	}

	function wheel(event: WheelEvent) {
		if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
		event.preventDefault();
		if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
			controller.scrollPage(event.deltaY < 0 ? -1 : 1);
		} else {
			controller.scrollByPixels(
				event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? SCROLLBAR_WHEEL_LINE_PX : 1)
			);
		}
	}

	function wheelInteraction(node: HTMLDivElement) {
		node.addEventListener('wheel', wheel, { passive: false });
		return { destroy: () => node.removeEventListener('wheel', wheel) };
	}

	$effect(() => {
		void resetKey;
		untrack(() => finish());
	});

	$effect(() => {
		if (controller.scrollbar.range <= 1) untrack(() => finish());
	});

	onDestroy(() => finish());
</script>

{#if controller.scrollbar.range > 1}
	<div
		bind:this={track}
		use:wheelInteraction
		data-slot="scrollport-scrollbar"
		data-active={controller.scrollbar.active || controller.scrollbar.dragging}
		style:--llampart-scrollbar-progress={controller.scrollbar.progress}
		role="scrollbar"
		aria-label={label}
		aria-controls={controls}
		aria-orientation="vertical"
		aria-valuemin={0}
		aria-valuemax={100}
		aria-valuenow={Math.round(controller.scrollbar.progress * 100)}
		tabindex="0"
		onpointerdown={start}
		onpointermove={(event) => {
			if (event.pointerId === pointerId) move(event.clientY);
		}}
		onpointerup={finish}
		onpointercancel={finish}
		onlostpointercapture={finish}
		onkeydown={key}
	>
		<div bind:this={thumb} data-slot="scrollport-thumb" aria-hidden="true"></div>
	</div>
{/if}
