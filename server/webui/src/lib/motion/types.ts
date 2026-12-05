import type { ThemeMotionProfile } from '$lib/themes/types';

export type MotionKind = keyof ThemeMotionProfile;
export interface MotionIdentity {
	conversationId: string;
	messageId: string;
	sectionId: string;
}
/** All offsets are UTF-16 offsets in the renderer's normalized source.
 * Boundaries of displayed ranges are extended grapheme boundaries (Intl.Segmenter). */
export interface VisibleTextSpan {
	semanticId: string;
	sourceStart: number;
	sourceEnd: number;
	displayedText: string;
	kind: 'text' | 'code' | 'reasoning';
}
export interface RevealRecord {
	key: string;
	startedAt: number;
	durationMs: number;
}
export interface RenderCommit<Block> {
	identity: MotionIdentity;
	revision: number;
	active: boolean;
	blocks: readonly Block[];
	visibleSpans: readonly VisibleTextSpan[];
}
export interface MotionPolicy {
	readonly enabled: boolean;
	allows(kind: MotionKind): boolean;
	subscribe(listener: () => void): () => void;
}

export function motionIdentityKey(identity: MotionIdentity): string {
	return JSON.stringify([identity.conversationId, identity.messageId, identity.sectionId]);
}
