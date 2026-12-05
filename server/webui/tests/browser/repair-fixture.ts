import { DatabaseService } from '$lib/services/database.service';
import { conversationsStore } from '$lib/stores/conversations.svelte';
import { settingsStore } from '$lib/stores/settings.svelte';
import { modelsStore } from '$lib/stores/models.svelte';
import { liveInferenceStore } from '$lib/stores/live-inference.svelte';
import { mergeGenerationTimings } from '$lib/utils/provider-statistics';
import { chatStore } from '$lib/stores/chat.svelte';
import { MessageType } from '$lib/enums';
import type { ChatMessageTimings } from '$lib/types/chat';

let request: ReturnType<typeof liveInferenceStore.beginRequest> | undefined;
let controller: AbortController | undefined;

export async function seed() {
	const conversation = await DatabaseService.createConversation(
		'Repair regression — isolated browser context'
	);
	const root = await DatabaseService.createRootMessage(conversation.id);
	const user = await DatabaseService.createMessageBranch(
		{
			convId: conversation.id,
			type: MessageType.TEXT,
			role: 'user',
			content: 'A',
			timestamp: 1,
			children: [],
			parent: root
		},
		root
	);
	const a = await DatabaseService.createMessageBranch(
		{
			convId: conversation.id,
			type: MessageType.TEXT,
			role: 'assistant',
			content: 'Answer A',
			model: 'Synthetic',
			timestamp: 2,
			children: [],
			parent: user.id,
			timings: {
				context_total: 8192,
				prompt_n: 100,
				cache_n: 10,
				predicted_n: 20,
				prompt_per_second: 123,
				predicted_per_second: 9.9
			}
		},
		user.id
	);
	sessionStorage.setItem(
		'repair-fixture',
		JSON.stringify({ conversation: conversation.id, root, user: user.id, a: a.id })
	);
	await load();
	return JSON.parse(sessionStorage.getItem('repair-fixture')!);
}
export async function load() {
	modelsStore.selectedModelName = 'Synthetic';
	settingsStore.config = {
		...settingsStore.config,
		showComposerStats: true,
		keepStatsVisible: true
	};
	const fixture = JSON.parse(sessionStorage.getItem('repair-fixture')!);
	await conversationsStore.loadConversation(fixture.conversation);
	return fixture;
}
export async function next() {
	const fixture = JSON.parse(sessionStorage.getItem('repair-fixture')!);
	const parent = fixture.b ?? fixture.a;
	const user = await DatabaseService.createMessageBranch(
		{
			convId: fixture.conversation,
			type: MessageType.TEXT,
			role: 'user',
			content: 'B',
			timestamp: 3,
			children: [],
			parent
		},
		parent
	);
	const b = await DatabaseService.createMessageBranch(
		{
			convId: fixture.conversation,
			type: MessageType.TEXT,
			role: 'assistant',
			content: 'Answer B',
			model: 'Synthetic',
			timestamp: 4,
			children: [],
			parent: user.id
		},
		user.id
	);
	fixture.b = b.id;
	sessionStorage.setItem('repair-fixture', JSON.stringify(fixture));
	await conversationsStore.loadConversation(fixture.conversation);
	controller = new AbortController();
	request = liveInferenceStore.beginRequest(
		fixture.conversation,
		controller.signal,
		() => true,
		() => b.id
	);
	chatStore.chatLoadingStates.set(fixture.conversation, true);
	return fixture;
}
export async function measure(timings: ChatMessageTimings) {
	const fixture = JSON.parse(sessionStorage.getItem('repair-fixture')!);
	const message = conversationsStore.activeMessages.find((message) => message.id === fixture.b)!;
	const merged = mergeGenerationTimings(message.timings, timings);
	await DatabaseService.updateMessage(fixture.b, { timings: merged });
	conversationsStore.updateMessageAtIndex(
		conversationsStore.activeMessages.findIndex((message) => message.id === fixture.b),
		{ timings: merged }
	);
	request?.onTimings(timings);
}
export function stop() {
	const fixture = JSON.parse(sessionStorage.getItem('repair-fixture')!);
	controller?.abort();
	request?.dispose();
	request = undefined;
	chatStore.chatLoadingStates.set(fixture.conversation, false);
	chatStore.clearProcessingState(fixture.conversation);
}
export async function branch(which: 'a' | 'b') {
	const fixture = JSON.parse(sessionStorage.getItem('repair-fixture')!);
	await DatabaseService.updateCurrentNode(fixture.conversation, fixture[which]);
	await conversationsStore.loadConversation(fixture.conversation);
}
export function model(name: string) {
	modelsStore.selectedModelName = name;
}
export function visibility(keep: boolean, show = true) {
	settingsStore.config = {
		...settingsStore.config,
		keepStatsVisible: keep,
		showComposerStats: show
	};
}
export function empty() {
	conversationsStore.clearActiveConversation();
}
