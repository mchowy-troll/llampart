import { SCROLLBAR_IDLE_DELAY_MS } from '$lib/constants/scrollbar';
import type { ScrollbarPresentation } from '$lib/types/scrollbar';

/** Per-scrollport presentation state. No DOM access and no scroll writes. */
export class ScrollbarStore implements ScrollbarPresentation {
	range = $state(0);
	progress = $state(1);
	active = $state(false);
	dragging = $state(false);
	private idle: ReturnType<typeof setTimeout> | undefined;

	update(range: number, progress: number) {
		this.range = range;
		this.progress = progress;
	}

	activate() {
		this.active = true;
		clearTimeout(this.idle);
		this.idle = setTimeout(() => {
			this.active = false;
			this.idle = undefined;
		}, SCROLLBAR_IDLE_DELAY_MS);
	}

	reset() {
		clearTimeout(this.idle);
		this.idle = undefined;
		this.range = 0;
		this.progress = 1;
		this.active = false;
		this.dragging = false;
	}
}
