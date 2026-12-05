<script lang="ts">
	import { ChatScreen, DialogModelNotAvailable } from '$lib/components/app';
	import { chatStore } from '$lib/stores/chat.svelte';
	import { conversationsStore, isConversationsInitialized } from '$lib/stores/conversations.svelte';
	import { modelsStore, modelOptions } from '$lib/stores/models.svelte';
	import { isRouterMode } from '$lib/stores/backend.svelte';
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { readUrlIntent, stripUrlIntent, type UrlIntent } from '$lib/utils/url-intent';

	let mounted = false;

	// Dialog state for model not available error
	let showModelNotAvailable = $state(false);
	let requestedModelName = $state('');
	let availableModelNames = $derived(modelOptions().map((m) => m.model));

	async function handleUrlIntent({ q, model: modelParam }: UrlIntent) {
		await modelsStore.fetch();

		if (modelParam) {
			const resolution = modelsStore.resolveModelReference(modelParam);

			if (resolution.status === 'resolved') {
				try {
					await modelsStore.selectModelById(resolution.model.id);
				} catch (error) {
					console.error('Failed to select model:', error);
					requestedModelName = modelParam;
					showModelNotAvailable = true;

					return;
				}
			} else {
				requestedModelName = modelParam;
				showModelNotAvailable = true;

				return;
			}
		}

		// Handle ?q= parameter - a send without an active conversation creates it
		// and navigates to it, so no separate createConversation() here.
		if (q !== null) {
			if (!mounted || conversationsStore.activeConversation) return;
			// The address is already clean; rejection leaves nothing to retry.
			await chatStore.beginSendMessage(q).admission;
		}
	}

	async function initializeHomeRoute(): Promise<void> {
		// Consume the URL intent before any navigation: hash navigations resolve against the
		// full address, so a `?q=`/`?model=` left in `location.search` would reach the chat
		// route (second send attempt, repeated model dialog). Deliberate cost: a reload in the
		// moment before the user message is persisted loses the `?q=` text.
		const intent = readUrlIntent(location.href);
		const strippedHref = stripUrlIntent(location.href);
		if (strippedHref !== location.href) {
			await goto(strippedHref, { shallow: true, replace: true, state: {} });
		}

		if (!isConversationsInitialized()) {
			await conversationsStore.initialize();
		}

		conversationsStore.clearActiveConversation();
		chatStore.clearUIState();
		void modelsStore.refreshBackend().catch(() => undefined);

		if (
			isRouterMode() &&
			modelsStore.selectedModelName &&
			!modelsStore.isModelLoaded(modelsStore.selectedModelName)
		) {
			modelsStore.clearSelection();

			const first = modelOptions().find((m) => modelsStore.loadedModelIds.includes(m.model));
			if (first) {
				await modelsStore.selectModelById(first.id);
			}
		}

		// Handle the URL intent only if we had ?q= or ?model= or ?new_chat=true
		if (intent.q !== null || intent.model !== null || intent.newChat === 'true') {
			await handleUrlIntent(intent);
		}
	}

	onMount(() => {
		mounted = true;
		void initializeHomeRoute().catch((error) => {
			console.error('Failed to initialize home route:', error);
		});

		return () => {
			mounted = false;
		};
	});
</script>

<svelte:head>
	<title>llampart</title>
</svelte:head>

<ChatScreen showCenteredEmpty />

<DialogModelNotAvailable
	bind:open={showModelNotAvailable}
	modelName={requestedModelName}
	availableModels={availableModelNames}
/>
