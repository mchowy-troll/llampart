import type { ChatMessageTimings, ChatRole, ChatMessageType } from '$lib/types/chat';
import type { AgenticTurnState } from '$lib/types/agentic';
import { AttachmentSource, AttachmentType } from '$lib/enums';

export interface McpServerOverride {
	serverId: string;
	enabled: boolean;
}

export interface DatabaseConversation {
	currNode: string | null;
	id: string;
	lastModified: number;
	name: string;
	pinned?: boolean;
	mcpServerOverrides?: McpServerOverride[];
	forkedFromConversationId?: string;
}

/** A store-owned selection lease, not a serialized part of conversation history. */
export interface ConversationBranchSelection {
	conversationId: string;
	expectedCurrentNode: string | null;
	isCurrent: () => boolean;
}

/** The message commits even when selection CAS fails. Only selection is conditional. */
export interface CommittedMessageBranch {
	message: DatabaseMessage;
	parentIsRoot: boolean;
	selected: boolean;
	lastModified: number;
}

export interface DatabaseMessageExtraAudioFile {
	type: AttachmentType.AUDIO;
	name: string;
	base64Data: string;
	mimeType: string;
}

export interface DatabaseMessageExtraVideoFile {
	type: AttachmentType.VIDEO;
	name: string;
	base64Data: string;
	mimeType: string;
}

export interface DatabaseMessageExtraImageFile {
	type: AttachmentType.IMAGE;
	name: string;
	base64Url: string;
}

/**
 * Legacy format from old webui - pasted content was stored as "context" type
 * @deprecated Use DatabaseMessageExtraTextFile instead
 */
export interface DatabaseMessageExtraLegacyContext {
	type: AttachmentType.LEGACY_CONTEXT;
	name: string;
	content: string;
}

export interface DatabaseMessageExtraPdfFile {
	type: AttachmentType.PDF;
	base64Data: string;
	name: string;
	content: string;
	images?: string[];
	processedAsImages: boolean;
}

export interface DatabaseMessageExtraTextFile {
	type: AttachmentType.TEXT;
	name: string;
	content: string;
	source?: AttachmentSource;
}

export interface DatabaseMessageExtraMcpPrompt {
	type: AttachmentType.MCP_PROMPT;
	name: string;
	serverName: string;
	promptName: string;
	content: string;
	arguments?: Record<string, string>;
}

export interface DatabaseMessageExtraMcpResource {
	type: AttachmentType.MCP_RESOURCE;
	name: string;
	uri: string;
	serverName: string;
	content: string;
	mimeType?: string;
}

export type DatabaseMessageExtra =
	| DatabaseMessageExtraImageFile
	| DatabaseMessageExtraTextFile
	| DatabaseMessageExtraAudioFile
	| DatabaseMessageExtraVideoFile
	| DatabaseMessageExtraPdfFile
	| DatabaseMessageExtraMcpPrompt
	| DatabaseMessageExtraMcpResource
	| DatabaseMessageExtraLegacyContext;

export interface DatabaseMessage {
	/** Durable cursor committed atomically with the accepted response prefix.
	 * Optional unindexed metadata; no schema migration. */
	streamCheckpoint?: { streamIdentity: string; bytesReceived: number };
	interactiveForm?: import('./interactive-forms').InteractiveForm;
	agentic?: AgenticTurnState;
	providerContinuation?: import('./provider').ProviderContinuation;
	id: string;
	convId: string;
	type: ChatMessageType;
	timestamp: number;
	role: ChatRole;
	content: string;
	parent: string | null;
	/**
	 * @deprecated - left for backward compatibility
	 */
	thinking?: string;
	/** Reasoning content produced by the model (separate from visible content) */
	reasoningContent?: string;
	/** Chat completion id streamed by the server, used by realtime controls such as Skip reasoning. */
	completionId?: string;
	/** Serialized JSON array of tool calls made by assistant messages */
	toolCalls?: string;
	/** Tool call ID for tool result messages (role: 'tool') */
	toolCallId?: string;
	children: string[];
	extra?: DatabaseMessageExtra[];
	timings?: ChatMessageTimings;
	model?: string | null;
	modelInfo?: import('./message-model-info').MessageModelInfoSnapshot;
}

export type ExportedConversation = {
	conv: DatabaseConversation;
	messages: DatabaseMessage[];
};

export type ExportedConversations = ExportedConversation | ExportedConversation[];

export interface ConversationExportEnvelope {
	type: 'llampart-conversations';
	formatVersion: 1 | 2 | 3;
	appVersion: string;
	exportedAt: string;
	conversations: ExportedConversation[];
}
