import { SvelteMap } from 'svelte/reactivity';
import type { SettingsChatServiceOptions } from '$lib/types/settings';
import type { ChatMessageTimings } from '$lib/types/chat';
import { getMessageStatistics } from '$lib/utils/provider-statistics';
export { mergeGenerationTimings } from '$lib/utils/provider-statistics';

/** Preserve metric provenance: no browser-estimated throughput or invented tokens. */
export function backendGenerationRate(timings?: ChatMessageTimings): number | undefined {
	return getMessageStatistics(timings, 'generation').tokensPerSecond;
}

/** Sparse/terminal events must not erase the last genuine measurement of this request. */

/** Request-local throughput only. Never context occupancy or persisted response statistics. */
class LiveInferenceStore {
	private requests = new SvelteMap<
		string,
		{
			owner: symbol;
			isCurrent: () => boolean;
			messageId: string;
			tokensPerSecond: number | null;
			promptPerSecond: number | null;
		}
	>();

	getRate(
		conversationId: string | undefined
	): { messageId: string; tokensPerSecond: number | null; promptPerSecond: number | null } | null {
		const request = conversationId ? this.requests.get(conversationId) : undefined;
		return request?.isCurrent()
			? {
					messageId: request.messageId,
					tokensPerSecond: request.tokensPerSecond,
					promptPerSecond: request.promptPerSecond
				}
			: null;
	}

	beginRequest(
		conversationId: string,
		signal: AbortSignal,
		isCurrent: () => boolean,
		messageId: () => string = () => ''
	) {
		const owner = Symbol();
		const promptOwner = messageId();
		const current = () => !signal.aborted && isCurrent();
		const clear = () => {
			if (this.requests.get(conversationId)?.owner === owner) this.requests.delete(conversationId);
		};
		if (current())
			this.requests.set(conversationId, {
				owner,
				isCurrent: current,
				messageId: promptOwner,
				tokensPerSecond: null,
				promptPerSecond: null
			});
		signal.addEventListener('abort', clear, { once: true });
		return {
			onTimings: (timings?: ChatMessageTimings) => {
				if (this.requests.get(conversationId)?.owner !== owner || !current()) return;
				const prior = this.requests.get(conversationId)!;
				this.requests.set(conversationId, {
					...prior,
					messageId: messageId(),
					tokensPerSecond: backendGenerationRate(timings) ?? prior.tokensPerSecond,
					promptPerSecond:
						(messageId() === promptOwner
							? getMessageStatistics(timings, 'reading').tokensPerSecond
							: undefined) ?? prior.promptPerSecond
				});
			},
			dispose: () => {
				clear();
				signal.removeEventListener('abort', clear);
			}
		};
	}

	async withRequest<T>(
		conversationId: string,
		signal: AbortSignal,
		isCurrent: () => boolean,
		run: (
			callbacks: Pick<SettingsChatServiceOptions, 'onTimings' | 'onProviderResult'>
		) => Promise<T>
	): Promise<T> {
		const request = this.beginRequest(conversationId, signal, isCurrent);
		try {
			return await run({
				onTimings: request.onTimings,
				onProviderResult: () => {}
			});
		} finally {
			request.dispose();
		}
	}
}

export const liveInferenceStore = new LiveInferenceStore();
