export interface ScrollbarPresentation {
	readonly range: number;
	/** Physical track position: 0 = oldest/top, 1 = newest/bottom. */
	readonly progress: number;
	readonly active: boolean;
	readonly dragging: boolean;
}

/** Presenters request changes; the existing scrollport owner remains the only writer. */
export interface ScrollbarController {
	readonly scrollbar: ScrollbarPresentation;
	beginScrollbarDrag(): void;
	endScrollbarDrag(): void;
	scrollToProgress(progress: number): void;
	scrollByPixels(delta: number): void;
	scrollPage(direction: -1 | 1): void;
}
