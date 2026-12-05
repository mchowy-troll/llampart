/**
 * URL intent parameters (`?q=`, `?model=`, `?new_chat=`) shared by the home and chat routes.
 *
 * With the hash router a query can live in `location.search` (`/?q=…#/chat/<id>`) or inside
 * the hash (`/#/?q=…`, `#/chat/<id>?q=…`). Both readers work on the raw href: SvelteKit's
 * `page.url.hash` is `decodeURIComponent`-ed as a whole, which turns `%26` into a separator.
 */

export type UrlIntent = { q: string | null; model: string | null; newChat: string | null };

const URL_INTENT_KEYS = ['q', 'model', 'new_chat'] as const;

function hashQueryIndex(url: URL): number {
	return url.hash.indexOf('?');
}

/** Reads the intent; a key in `location.search` wins over the same key in the hash query. */
export function readUrlIntent(href: string): UrlIntent {
	const url = new URL(href);
	const hashQueryStart = hashQueryIndex(url);
	const hashParams = new URLSearchParams(
		hashQueryStart < 0 ? '' : url.hash.slice(hashQueryStart + 1)
	);
	const get = (key: string) => url.searchParams.get(key) ?? hashParams.get(key);

	return { q: get('q'), model: get('model'), newChat: get('new_chat') };
}

/**
 * Returns the href without intent keys in both the search and the hash query,
 * keeping other parameters and the hash path. Unchanged input is returned as is.
 */
export function stripUrlIntent(href: string): string {
	const url = new URL(href);
	let changed = false;

	for (const key of URL_INTENT_KEYS) {
		if (url.searchParams.has(key)) {
			url.searchParams.delete(key);
			changed = true;
		}
	}

	const hashQueryStart = hashQueryIndex(url);
	if (hashQueryStart >= 0) {
		const hashParams = new URLSearchParams(url.hash.slice(hashQueryStart + 1));
		const hashHadIntent = URL_INTENT_KEYS.some((key) => hashParams.has(key));
		if (hashHadIntent) {
			for (const key of URL_INTENT_KEYS) hashParams.delete(key);
			const rest = hashParams.toString();
			url.hash = url.hash.slice(0, hashQueryStart) + (rest ? `?${rest}` : '');
			changed = true;
		}
	}

	return changed ? url.href : href;
}
