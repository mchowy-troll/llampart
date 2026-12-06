import { afterEach, describe, expect, it } from 'vitest';
import { getDictionary, INTERFACE_LANGUAGES, t } from '$lib/i18n';
import { formatPluralizedTranslation } from '$lib/i18n/plural';
import { settingsStore } from '$lib/stores/settings.svelte';
import type { TranslationTree } from '$lib/i18n/types';

afterEach(() => {
	settingsStore.updateConfig('interfaceLanguage', 'en');
});

describe('visible interface text and errors in every interface language', () => {
	it.each(INTERFACE_LANGUAGES)(
		'%s supplies every key without relying on English fallback',
		(language) => {
			const reference = getDictionary('en').interfaceText as TranslationTree;
			const localized = getDictionary(language).interfaceText as TranslationTree;
			expect(Object.keys(localized).sort()).toEqual(Object.keys(reference).sort());
			for (const [key, value] of Object.entries(reference)) {
				const translation = localized[key];
				const variants =
					typeof translation === 'string' ? [translation] : Object.values(translation);
				const referenceText = typeof value === 'string' ? value : value.other;
				const placeholders = String(referenceText).match(/\{[a-zA-Z]+\}/g) ?? [];
				for (const variant of variants) {
					expect(typeof variant).toBe('string');
					expect(String(variant).length).toBeGreaterThan(0);
					expect(String(variant).match(/\{[a-zA-Z]+\}/g) ?? []).toEqual(placeholders);
				}
			}
			for (const count of [0, 1, 2, 5, 11, 21, 101, 1.5]) {
				for (const key of ['tokenCount', 'connectionLog']) {
					const text = formatPluralizedTranslation(`interfaceText.${key}`, count, {}, language);
					expect(text).toContain(String(count));
					expect(text).not.toContain('{count}');
					expect(text).not.toContain('interfaceText.');
				}
			}
			expect(
				formatPluralizedTranslation(
					'interfaceText.toolUnavailable',
					0,
					{
						toolName: 'sample_tool'
					},
					language
				)
			).toContain('sample_tool');
			expect(
				formatPluralizedTranslation(
					'interfaceText.errorStatus',
					0,
					{
						status: 404
					},
					language
				)
			).toContain('404');
		}
	);

	it('resolves errors in the current language without a reload', () => {
		settingsStore.updateConfig('interfaceLanguage', 'pl');
		expect(t('interfaceText.noResponse')).toBe(
			'Nie otrzymano odpowiedzi serwera. Spróbuj ponownie.'
		);
		settingsStore.updateConfig('interfaceLanguage', 'de');
		expect(t('interfaceText.noResponse')).toBe(
			'Keine Antwort vom Server erhalten. Bitte versuche es erneut.'
		);
	});

	it.each(INTERFACE_LANGUAGES)('%s keeps the agreed PP/TG names unchanged', (language) => {
		expect(t('messages.composerStatsPromptProcessing', language)).toBe('Prompt Processing');
		expect(t('messages.composerStatsTokenGeneration', language)).toBe('Token Generation');
	});
});
