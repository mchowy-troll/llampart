export function clampScrollProgress(progress: number): number {
	return Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
}

/** Normalize native normal/reverse offsets without changing the scroll layout. */
export function scrollProgress(top: number, range: number, reverse: boolean): number {
	return range > 0 ? clampScrollProgress((reverse ? range + top : top) / range) : 1;
}

export function scrollOffset(progress: number, range: number, reverse: boolean): number {
	return (clampScrollProgress(progress) - (reverse ? 1 : 0)) * range;
}

/** Use measured track/thumb boxes, so pointer geometry shares the rendered CSS owner. */
export function pointerScrollProgress(
	clientY: number,
	trackTop: number,
	trackHeight: number,
	thumbHeight: number,
	grabOffset: number
): number {
	const travel = trackHeight - thumbHeight;
	return travel > 0 ? clampScrollProgress((clientY - trackTop - grabOffset) / travel) : 1;
}
