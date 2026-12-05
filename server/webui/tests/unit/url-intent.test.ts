import { describe, expect, it } from 'vitest';
import { readUrlIntent, stripUrlIntent } from '$lib/utils/url-intent';

const ORIGIN = 'http://localhost:5173';

describe('readUrlIntent', () => {
	it('reads parameters from location.search', () => {
		expect(readUrlIntent(`${ORIGIN}/?q=test&model=m1&new_chat=true`)).toEqual({
			q: 'test',
			model: 'm1',
			newChat: 'true'
		});
	});

	it('reads parameters from the hash query', () => {
		expect(readUrlIntent(`${ORIGIN}/#/?q=test`)).toEqual({ q: 'test', model: null, newChat: null });
		expect(readUrlIntent(`${ORIGIN}/#/chat/abc?q=test&model=m1`)).toEqual({
			q: 'test',
			model: 'm1',
			newChat: null
		});
	});

	it('prefers location.search over the hash query, per key', () => {
		expect(readUrlIntent(`${ORIGIN}/?q=search#/chat/abc?q=hash&model=m1`)).toEqual({
			q: 'search',
			model: 'm1',
			newChat: null
		});
	});

	it('decodes %26 and %20 in both places', () => {
		expect(readUrlIntent(`${ORIGIN}/?q=Q%26A%20test`).q).toBe('Q&A test');
		expect(readUrlIntent(`${ORIGIN}/#/?q=Q%26A%20test`).q).toBe('Q&A test');
		expect(readUrlIntent(`${ORIGIN}/#/chat/abc?q=Q%26A%20test&model=m1`)).toEqual({
			q: 'Q&A test',
			model: 'm1',
			newChat: null
		});
	});

	it('returns nulls without intent parameters', () => {
		expect(readUrlIntent(`${ORIGIN}/#/chat/abc`)).toEqual({ q: null, model: null, newChat: null });
	});
});

describe('stripUrlIntent', () => {
	it('removes intent keys from location.search and keeps the hash path', () => {
		expect(stripUrlIntent(`${ORIGIN}/?q=test&model=m1&new_chat=true#/chat/abc`)).toBe(
			`${ORIGIN}/#/chat/abc`
		);
	});

	it('removes intent keys from the hash query and keeps the hash path', () => {
		expect(stripUrlIntent(`${ORIGIN}/#/chat/abc?q=test&model=m1`)).toBe(`${ORIGIN}/#/chat/abc`);
		expect(stripUrlIntent(`${ORIGIN}/#/?q=Q%26A%20test`)).toBe(`${ORIGIN}/#/`);
	});

	it('removes intent keys from both places and keeps other parameters', () => {
		expect(stripUrlIntent(`${ORIGIN}/?q=a&keep=1#/chat/abc?model=m1&other=2`)).toBe(
			`${ORIGIN}/?keep=1#/chat/abc?other=2`
		);
	});

	it('returns the input unchanged when there is nothing to strip', () => {
		const href = `${ORIGIN}/?keep=1#/chat/abc?other=Q%26A`;
		expect(stripUrlIntent(href)).toBe(href);
		expect(stripUrlIntent(`${ORIGIN}/#/chat/abc`)).toBe(`${ORIGIN}/#/chat/abc`);
	});

	it('leaves nothing for readUrlIntent after stripping', () => {
		const stripped = stripUrlIntent(`${ORIGIN}/?q=a#/chat/abc?q=b&model=m1&new_chat=true`);
		expect(readUrlIntent(stripped)).toEqual({ q: null, model: null, newChat: null });
	});
});
