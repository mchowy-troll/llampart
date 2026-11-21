import { API_PROVIDER_IDS, DEFAULT_API_PROVIDER_ID } from './api-providers';
import { DEFAULT_THEME_ID, THEME_CONFIG_DEFAULTS, THEME_CONFIG_INFO } from '$lib/themes/registry';
import { TITLE_GENERATION } from './title-generation';
import {
	ALWAYS_ALLOWED_TOOLS_LOCALSTORAGE_KEY,
	DISABLED_TOOL_KEYS_LOCALSTORAGE_KEY,
	DISABLED_TOOLS_LOCALSTORAGE_KEY,
	MCP_DEFAULT_ENABLED_LOCALSTORAGE_KEY
} from './localstorage-keys';

/** Global preferences historically stored outside the scalar settings document.
 * Full Reset restores this central registry too; null removes legacy fallback
 * keys. Conversation records, streams and resource bytes are deliberately absent.
 */
export const GLOBAL_CONFIG_STORAGE_DEFAULT = {
	[ALWAYS_ALLOWED_TOOLS_LOCALSTORAGE_KEY]: '[]',
	[DISABLED_TOOL_KEYS_LOCALSTORAGE_KEY]: '[]',
	[DISABLED_TOOLS_LOCALSTORAGE_KEY]: null,
	[MCP_DEFAULT_ENABLED_LOCALSTORAGE_KEY]: '[]'
} satisfies Record<string, string | null>;

export const SETTING_CONFIG_DEFAULT = {
	// Note: in order not to introduce breaking changes, please keep the same data type (number, string, etc) if you want to change the default value.
	// Do not use nested objects, keep it single level. Prefix the key if you need to group them.
	apiProvider: DEFAULT_API_PROVIDER_ID,
	serverBaseUrl: '',
	apiKey: '',
	llamaServerBaseUrl: '',
	llamaServerApiKey: '',
	openAiCompatibleBaseUrl: '',
	openAiCompatibleApiKey: '',
	vllmBaseUrl: '',
	vllmApiKey: '',
	systemMessage: '',
	minimalContextMode: false,
	chartsEnabled: true,
	diagramsEnabled: true,
	interactiveFormsEnabled: false,
	responsePrefNoHeadings: false,
	responsePrefTables: false,
	responsePrefCharts: false,
	responsePrefDiagrams: false,
	responsePrefForms: false,
	responsePrefNoDecorations: false,
	responsePrefConcise: false,
	responsePrefExamples: false,
	responsePrefSteps: false,
	responsePrefUserLanguage: false,
	showSystemMessage: false,
	theme: DEFAULT_THEME_ID,
	...THEME_CONFIG_DEFAULTS,
	interfaceLanguage: 'en',
	uiScale: '100',
	fontFamily: 'merriweather',
	fontVariant: '400',
	fontSize: '13',
	showThoughtInProgress: true,
	minimalAgenticIndicators: false,
	excludeReasoningFromContext: true,
	keepStatsVisible: false,
	showMessageStats: true,
	showComposerStats: true,
	askForTitleConfirmation: false,
	titleGenerationUseFirstLine: false,
	titleGenerationUseLLM: true,
	titleGenerationPrompt: TITLE_GENERATION.DEFAULT_PROMPT,
	pasteLongTextToFileLen: 5000,
	copyTextAttachmentsAsPlainText: false,
	pdfAsImage: true,
	disableAutoScroll: false,
	renderUserContentAsMarkdown: true,
	renderReasoningContentAsMarkdown: true,
	alwaysShowSidebarOnDesktop: false,
	autoShowSidebarOnNewChat: true,
	compactSidebar: true,
	sendOnEnter: true,
	autoMicOnEmpty: false,
	fullHeightCodeBlocks: false,
	showRawModelNames: false,
	showConversationTimestamps: true,
	conversationTimestampFormat: 'ddmmyyyy24',
	mcpServers: '[]',
	mcpServerUsageStats: '{}', // JSON object: { [serverId]: usageCount }
	agenticMaxTurns: 25,
	agenticMaxToolPreviewLines: 25,
	showToolCallInProgress: false,
	alwaysShowAgenticTurns: false,
	// sampling params: empty means "use server default"
	// the server / preset is the source of truth
	// empty values are shown as placeholders from /props in the UI
	// and are NOT sent in API requests, letting the server decide
	samplers: '',
	backend_sampling: false,
	temperature: undefined,
	dynatemp_range: undefined,
	dynatemp_exponent: undefined,
	top_k: undefined,
	top_p: undefined,
	min_p: undefined,
	xtc_probability: undefined,
	xtc_threshold: undefined,
	typ_p: undefined,
	repeat_last_n: undefined,
	repeat_penalty: undefined,
	presence_penalty: undefined,
	frequency_penalty: undefined,
	dry_multiplier: undefined,
	dry_base: undefined,
	dry_allowed_length: undefined,
	dry_penalty_last_n: undefined,
	max_tokens: undefined,
	custom: '', // custom json-stringified object
	preEncodeConversation: false,
	// experimental features
	pyInterpreterEnabled: false
} satisfies Record<string, string | number | boolean | undefined>;

/** Local appearance preview and explicit user preferences share one contract. */
export const APPEARANCE_SETTING_KEYS = [
	'theme',
	'uiScale',
	'fontFamily',
	'fontVariant',
	'fontSize',
	...Object.keys(THEME_CONFIG_DEFAULTS)
] as readonly string[];

export const PROVIDER_CONNECTION_SETTING_KEYS = {
	[API_PROVIDER_IDS.LLAMA_SERVER]: {
		serverBaseUrl: 'llamaServerBaseUrl',
		apiKey: 'llamaServerApiKey'
	},
	[API_PROVIDER_IDS.OPENAI_COMPATIBLE]: {
		serverBaseUrl: 'openAiCompatibleBaseUrl',
		apiKey: 'openAiCompatibleApiKey'
	},
	[API_PROVIDER_IDS.VLLM]: {
		serverBaseUrl: 'vllmBaseUrl',
		apiKey: 'vllmApiKey'
	}
} as const;

export const SETTING_CONFIG_INFO: Record<string, string> = {
	apiProvider: 'settings.info.apiProvider',
	serverBaseUrl: 'settings.info.serverBaseUrl',
	apiKey: 'settings.info.apiKey',
	llamaServerBaseUrl: 'settings.info.serverBaseUrl',
	llamaServerApiKey: 'settings.info.apiKey',
	openAiCompatibleBaseUrl: 'settings.info.serverBaseUrl',
	openAiCompatibleApiKey: 'settings.info.apiKey',
	vllmBaseUrl: 'settings.info.serverBaseUrl',
	vllmApiKey: 'settings.info.apiKey',
	systemMessage: 'settings.info.systemMessage',
	minimalContextMode: 'settings.minimalContextDescription',
	chartsEnabled: 'settings.info.chartsEnabled',
	diagramsEnabled: 'settings.info.diagramsEnabled',
	interactiveFormsEnabled: 'settings.info.interactiveFormsEnabled',
	showSystemMessage: 'settings.info.showSystemMessage',
	theme: 'settings.info.theme',
	...THEME_CONFIG_INFO,
	interfaceLanguage: 'settings.info.interfaceLanguage',
	uiScale: 'settings.info.uiScale',
	fontFamily: 'settings.info.fontFamily',
	fontVariant: 'settings.info.fontVariant',
	fontSize: 'settings.info.fontSize',
	pasteLongTextToFileLen: 'settings.info.pasteLongTextToFileLen',
	copyTextAttachmentsAsPlainText: 'settings.info.copyTextAttachmentsAsPlainText',
	samplers: 'settings.info.samplers',
	backend_sampling: 'settings.info.backendSampling',
	temperature: 'settings.info.temperature',
	dynatemp_range: 'settings.info.dynatempRange',
	dynatemp_exponent: 'settings.info.dynatempExponent',
	top_k: 'settings.info.topK',
	top_p: 'settings.info.topP',
	min_p: 'settings.info.minP',
	xtc_probability: 'settings.info.xtcProbability',
	xtc_threshold: 'settings.info.xtcThreshold',
	typ_p: 'settings.info.typicalP',
	repeat_last_n: 'settings.info.repeatLastN',
	repeat_penalty: 'settings.info.repeatPenalty',
	presence_penalty: 'settings.info.presencePenalty',
	frequency_penalty: 'settings.info.frequencyPenalty',
	dry_multiplier: 'settings.info.dryMultiplier',
	dry_base: 'settings.info.dryBase',
	dry_allowed_length: 'settings.info.dryAllowedLength',
	dry_penalty_last_n: 'settings.info.dryPenaltyLastN',
	max_tokens: 'settings.info.maxTokens',
	custom: 'settings.info.custom',
	showThoughtInProgress: 'settings.info.showThoughtInProgress',
	minimalAgenticIndicators: 'settings.info.minimalAgenticIndicators',
	excludeReasoningFromContext: 'settings.info.excludeReasoningFromContext',
	keepStatsVisible: 'settings.info.keepStatsVisible',
	showMessageStats: 'settings.info.showMessageStats',
	showComposerStats: 'settings.info.showComposerStats',
	askForTitleConfirmation: 'settings.info.askForTitleConfirmation',
	titleGenerationUseFirstLine: 'settings.info.titleGenerationUseFirstLine',
	titleGenerationUseLLM: 'settings.info.titleGenerationUseLLM',
	titleGenerationPrompt: 'settings.info.titleGenerationPrompt',
	pdfAsImage: 'settings.info.pdfAsImage',
	disableAutoScroll: 'settings.info.disableAutoScroll',
	renderUserContentAsMarkdown: 'settings.info.renderUserContentAsMarkdown',
	renderReasoningContentAsMarkdown: 'settings.info.renderReasoningContentAsMarkdown',
	alwaysShowSidebarOnDesktop: 'settings.info.alwaysShowSidebarOnDesktop',
	autoShowSidebarOnNewChat: 'settings.info.autoShowSidebarOnNewChat',
	compactSidebar: 'settings.info.compactSidebar',
	sendOnEnter: 'settings.info.sendOnEnter',
	autoMicOnEmpty: 'settings.info.autoMicOnEmpty',
	fullHeightCodeBlocks: 'settings.info.fullHeightCodeBlocks',
	showRawModelNames: 'settings.info.showRawModelNames',
	showConversationTimestamps: 'settings.info.showConversationTimestamps',
	conversationTimestampFormat: 'settings.info.conversationTimestampFormat',
	mcpServers: 'settings.info.mcpServers',
	mcpServerUsageStats: 'settings.info.mcpServerUsageStats',
	agenticMaxTurns: 'settings.info.agenticMaxTurns',
	agenticMaxToolPreviewLines: 'settings.info.agenticMaxToolPreviewLines',
	showToolCallInProgress: 'settings.info.showToolCallInProgress',
	alwaysShowAgenticTurns: 'settings.info.alwaysShowAgenticTurns',
	pyInterpreterEnabled: 'settings.info.pyInterpreterEnabled',
	preEncodeConversation: 'settings.info.preEncodeConversation'
};
