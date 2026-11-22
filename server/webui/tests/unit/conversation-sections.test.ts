import { describe, expect, it } from 'vitest';
import { buildConversationTree } from '$lib/stores/conversations.svelte';
import { projectConversationSections } from '$lib/utils/conversation-sections';
import { updateConversationSelection } from '$lib/utils/conversation-selection';
import { readdirSync, readFileSync } from 'node:fs';

const conversation = (id: string, pinned = false, parent?: string): DatabaseConversation => ({
	id,
	name: id,
	pinned,
	forkedFromConversationId: parent,
	lastModified: 1,
	currNode: null
});

describe('sidebar sections project the existing conversation tree', () => {
	it('keeps the original plain list without either heading, including an empty result', () => {
		for (const items of [[], [conversation('a'), conversation('b')]]) {
			const tree = buildConversationTree(items);
			expect(projectConversationSections(tree)).toEqual([{ key: 'all', items: tree }]);
		}
	});
	it('adds the first pinned section, removes the last and omits an empty Other section', () => {
		const a = conversation('a');
		const b = conversation('b');
		const project = () => projectConversationSections(buildConversationTree([a, b]));
		expect(project().map((s) => s.key)).toEqual(['all']);
		a.pinned = true;
		expect(project().map((s) => s.key)).toEqual(['pinned', 'other']);
		b.pinned = true;
		expect(project().map((s) => s.key)).toEqual(['pinned']);
		a.pinned = b.pinned = false;
		expect(project().map((s) => s.key)).toEqual(['all']);
	});
	it('partitions mixed forks exactly once without altering order, depth or parent links', () => {
		const input = [
			conversation('root', true),
			conversation('child', false, 'root'),
			conversation('grandchild', true, 'child'),
			conversation('plain'),
			conversation('pinned-fork', true, 'plain'),
			conversation('orphan', false, 'missing')
		];
		const before = structuredClone(input);
		const tree = buildConversationTree(input);
		const sections = projectConversationSections(tree);
		expect(sections[0].items).toEqual(tree.filter((i) => i.conversation.pinned));
		expect(sections[1].items).toEqual(tree.filter((i) => !i.conversation.pinned));
		const flattened = sections.flatMap((s) => s.items);
		expect(new Set(flattened.map((i) => i.conversation.id)).size).toBe(input.length);
		expect(flattened).toHaveLength(input.length);
		for (const item of flattened) expect(tree).toContain(item);
		expect(input).toEqual(before);
		const visibleIds = flattened.map((i) => i.conversation.id);
		expect(
			updateConversationSelection([], visibleIds, visibleIds.at(-1)!, visibleIds[0], true, true)
				.selectedIds
		).toEqual(visibleIds);
	});
	it('handles filtered lists with missing parents and pinned matches only', () => {
		const fork = conversation('fork', true, 'filtered-out');
		const [section] = projectConversationSections(buildConversationTree([fork]));
		expect(section.key).toBe('pinned');
		expect(section.items).toEqual([{ conversation: fork, depth: 1 }]);
	});
	it('has dedicated heading translations in all 25 locales', () => {
		const dir = new URL('../../src/lib/i18n/locales/', import.meta.url);
		const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
		expect(files).toHaveLength(25);
		for (const file of files) {
			const source = readFileSync(new URL(file, dir), 'utf8');
			for (const key of ['pinnedSection', 'otherSection']) {
				expect(source.match(new RegExp(`${key}: '[^']+'`, 'g')), `${file}/${key}`).toHaveLength(1);
			}
		}
	});
});
