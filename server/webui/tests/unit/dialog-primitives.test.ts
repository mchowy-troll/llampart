import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('shared modal close controls', () => {
	it.each(['dialog', 'sheet'])('%s keeps the focus ring keyboard-visible only', (primitive) => {
		const source = readFileSync(
			`src/lib/components/ui/${primitive}/${primitive}-content.svelte`,
			'utf8'
		);
		const close = source.match(/<\w+Primitive\.Close\b[\s\S]*?<\/\w+Primitive\.Close>/)?.[0];
		expect(close).toBeDefined();
		expect(close).toContain('opacity-70');
		expect(close).toContain('hover:opacity-100');
		for (const utility of ['ring-2', 'ring-ring', 'ring-offset-2', 'outline-hidden']) {
			expect(close).toContain(`focus-visible:${utility}`);
			expect(close).not.toContain(` focus:${utility}`);
		}
		expect(close).toContain("t('common.close')");
	});
});

describe('shared modal layers', () => {
	it.each(['dialog', 'alert-dialog', 'sheet'])('%s pairs its overlay and content', (primitive) => {
		for (const part of ['overlay', 'content']) {
			const source = readFileSync(
				`src/lib/components/ui/${primitive}/${primitive}-${part}.svelte`,
				'utf8'
			);
			expect(source).toContain('z-(--layer-dialog)');
			expect(source).not.toMatch(/\bz-(?:50|9999|\[\d+\])/);
		}
	});

	it('keeps one overlay per conversation selection, owned by the shared content', () => {
		const source = readFileSync(
			'src/lib/components/app/dialogs/DialogConversationSelection.svelte',
			'utf8'
		);
		expect(source).not.toContain('<Dialog.Portal');
		expect(source).not.toContain('<Dialog.Overlay');
		expect(source).toContain('<Dialog.Content');
	});
});
