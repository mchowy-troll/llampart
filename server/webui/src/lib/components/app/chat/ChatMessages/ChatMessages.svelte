<script lang="ts">
	import { t } from '$lib/i18n';
	import { untrack } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import { setFormPresentation } from '$lib/contexts/message-presentation.context';
	import { hiddenFormResultIds } from '$lib/utils/form-result-presentation';
	import { fadeInView } from '$lib/actions/fade-in-view.svelte';
	import { getMotionPolicy } from '$lib/motion/policy.svelte';
	const motionPolicy = getMotionPolicy();
	import ChatMessage from '$lib/components/app/chat/ChatMessages/ChatMessage.svelte';
	import { setChatActionsContext } from '$lib/contexts';
	import { MessageRole, MimeTypeText } from '$lib/enums';
	import { chatStore } from '$lib/stores/chat.svelte';
	import { conversationsStore, activeConversation } from '$lib/stores/conversations.svelte';
	import { config } from '$lib/stores/settings.svelte';
	import { getThemeDefinition } from '$lib/themes/registry';
	import {
		copyToClipboard,
		downloadTextFile,
		formatMessageForClipboard,
		generateAssistantResponseFilename,
		getMessageResponseContent,
		getMessageSiblings,
		hasAgenticContent
	} from '$lib/utils';

	interface Props {
		class?: string;
		messages?: DatabaseMessage[];
		onUserAction?: () => void;
	}

	let { class: className, messages = [], onUserAction }: Props = $props();

	let activeTheme = $derived(getThemeDefinition(config().theme));
	let conversationId = $derived(activeConversation()?.id);
	// loadConversation publishes identity and restored messages together. Snapshot
	// once per conversation, never traverse history in response to SSE tokens.
	let historicalIds = $derived.by(() => {
		const restoredConversationId = conversationId;
		return untrack(() => {
			const streamingId = restoredConversationId
				? chatStore.chatStreamingStates.get(restoredConversationId)?.messageId
				: undefined;
			return new Set(
				messages
					.filter(
						(message) => message.convId === restoredConversationId && message.id !== streamingId
					)
					.map((message) => message.id)
			);
		});
	});

	let allConversationMessages = $state<DatabaseMessage[]>([]);
	const renderedForms = new SvelteMap<string, string>();
	setFormPresentation({
		register(messageId, formId) {
			renderedForms.set(messageId, formId);
			return () => {
				if (renderedForms.get(messageId) === formId) renderedForms.delete(messageId);
			};
		}
	});
	const currentConfig = config();

	function getMessageResponseLabels() {
		return {
			reasoning: t('messages.agenticReasoning'),
			toolCall: t('messages.agenticToolCall'),
			arguments: t('messages.agenticArguments'),
			result: t('messages.agenticResult')
		};
	}

	setChatActionsContext({
		copy: async (message: DatabaseMessage, toolMessages: DatabaseMessage[] = []) => {
			const asPlainText = Boolean(currentConfig.copyTextAttachmentsAsPlainText);
			const clipboardContent = formatMessageForClipboard(
				getMessageResponseContent(message, toolMessages, getMessageResponseLabels()),
				message.extra,
				asPlainText
			);
			await copyToClipboard(clipboardContent, t('messages.messageCopiedToClipboard'));
		},

		download: (message: DatabaseMessage, toolMessages: DatabaseMessage[] = []) => {
			downloadTextFile(
				getMessageResponseContent(message, toolMessages, getMessageResponseLabels()),
				MimeTypeText.MARKDOWN,
				generateAssistantResponseFilename(message.timestamp)
			);
		},

		delete: async (message: DatabaseMessage) => {
			await chatStore.deleteMessage(message.id);
			refreshAllMessages();
		},

		navigateToSibling: async (siblingId: string) => {
			await conversationsStore.navigateToSibling(siblingId);
		},

		editWithBranching: async (
			message: DatabaseMessage,
			newContent: string,
			newExtras?: DatabaseMessageExtra[]
		) => {
			onUserAction?.();
			await chatStore.editMessageWithBranching(message.id, newContent, newExtras);
			refreshAllMessages();
		},

		editWithReplacement: async (
			message: DatabaseMessage,
			newContent: string,
			shouldBranch: boolean
		) => {
			onUserAction?.();
			await chatStore.editAssistantMessage(message.id, newContent, shouldBranch);
			refreshAllMessages();
		},

		editUserMessagePreserveResponses: async (
			message: DatabaseMessage,
			newContent: string,
			newExtras?: DatabaseMessageExtra[]
		) => {
			onUserAction?.();
			await chatStore.editUserMessagePreserveResponses(message.id, newContent, newExtras);
			refreshAllMessages();
		},

		regenerateWithBranching: async (message: DatabaseMessage, modelOverride?: string) => {
			onUserAction?.();
			await chatStore.regenerateMessageWithBranching(message.id, modelOverride);
			refreshAllMessages();
		},

		forkConversation: async (
			message: DatabaseMessage,
			options: { name: string; includeAttachments: boolean }
		) => {
			await conversationsStore.forkConversation(message.id, options);
		}
	});

	function refreshAllMessages() {
		const conversation = activeConversation();

		if (conversation) {
			conversationsStore.getConversationMessages(conversation.id).then((messages) => {
				allConversationMessages = messages;
			});
		} else {
			allConversationMessages = [];
		}
	}

	// Single effect that tracks both conversation and message changes
	$effect(() => {
		const conversation = activeConversation();

		if (conversation) {
			refreshAllMessages();
		}
	});

	let displayMessages = $derived.by(() => {
		if (!messages.length) {
			return [];
		}

		const showSystemMessage = Boolean(currentConfig.showSystemMessage ?? true);
		const filteredMessages = showSystemMessage
			? messages
			: messages.filter(
					(msg) => msg.role !== MessageRole.SYSTEM && msg.type !== MessageRole.SYSTEM
				);

		// Build display entries, grouping agentic sessions into single entries.
		// An agentic session = assistant(with tool_calls) → tool → assistant → tool → ... → assistant(final)
		const result: Array<{
			message: DatabaseMessage;
			toolMessages: DatabaseMessage[];
			isLastAssistantMessage: boolean;
			siblingInfo: ChatMessageSiblingInfo;
		}> = [];

		for (let i = 0; i < filteredMessages.length; i++) {
			const msg = filteredMessages[i];

			// Skip tool messages - they're grouped with preceding assistant
			if (msg.role === MessageRole.TOOL) continue;

			const toolMessages: DatabaseMessage[] = [];
			if (msg.role === MessageRole.ASSISTANT && hasAgenticContent(msg)) {
				let j = i + 1;

				while (j < filteredMessages.length) {
					const next = filteredMessages[j];

					if (next.role === MessageRole.TOOL) {
						toolMessages.push(next);

						j++;
					} else if (next.role === MessageRole.ASSISTANT) {
						toolMessages.push(next);

						j++;
					} else {
						break;
					}
				}

				i = j - 1;
			} else if (msg.role === MessageRole.ASSISTANT) {
				let j = i + 1;

				while (j < filteredMessages.length && filteredMessages[j].role === MessageRole.TOOL) {
					toolMessages.push(filteredMessages[j]);
					j++;
				}
			}

			const siblingInfo = getMessageSiblings(allConversationMessages, msg.id);

			result.push({
				message: msg,
				toolMessages,
				isLastAssistantMessage: false,
				siblingInfo: siblingInfo || {
					message: msg,
					siblingIds: [msg.id],
					currentIndex: 0,
					totalSiblings: 1
				}
			});
		}

		// Mark the last assistant message
		for (let i = result.length - 1; i >= 0; i--) {
			if (result[i].message.role === MessageRole.ASSISTANT) {
				result[i].isLastAssistantMessage = true;
				break;
			}
		}

		// Keep result users as grouping barriers, then filter entries BEFORE wrappers.
		// Otherwise hiding one could merge separate agentic sessions/assistant replies.
		const hiddenResults = hiddenFormResultIds(filteredMessages, renderedForms);
		return result.filter((entry) => !hiddenResults.has(entry.message.id));
	});
</script>

<div
	class="llampart-chat-messages-flow flex h-full flex-col space-y-10 {className}"
	style="height: auto;"
>
	{#each displayMessages as { message, toolMessages, isLastAssistantMessage, siblingInfo } (message.id)}
		<div
			use:fadeInView={{
				policy: motionPolicy,
				disabled: historicalIds.has(message.id) || !activeTheme.motion.messageEntry
			}}
		>
			<ChatMessage
				class="llampart-chat-message-width mx-auto w-full"
				{message}
				historical={historicalIds.has(message.id)}
				{toolMessages}
				{isLastAssistantMessage}
				{siblingInfo}
			/>
		</div>
	{/each}
</div>
