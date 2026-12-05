import { z } from 'zod';
import { API_PROVIDER_LABELS } from '$lib/constants/api-providers';
import type { ApiModelListResponse } from '$lib/types/api';
import type {
	ProviderCapabilities,
	ProviderChatCompletionInput,
	ProviderChatCompletionStreamEvent,
	ProviderUsage
} from '$lib/types/provider';
import type { ApiProviderAdapter } from './provider.types';
import { buildGatewayRequest, fetchProviderEndpoint } from './provider-transport';
import { buildChatBody, parseChatResponse, parseChatStream } from './openai-chat.protocol';
import {
	buildResponsesBody,
	createResponsesStreamParser,
	parseResponsesResponse
} from './openai-responses.protocol';

const modelsSchema = z
	.object({
		object: z.literal('list'),
		data: z.array(z.object({ id: z.string().min(1) }).passthrough())
	})
	.passthrough();

/** Optional backend extension, not a reconstruction from standard OpenAI usage. */
function reportedMetrics(data: unknown, usage?: ProviderUsage): ProviderUsage | undefined {
	if (!data || typeof data !== 'object') return usage;
	const outer = data as Record<string, unknown>;
	const root =
		outer.response && typeof outer.response === 'object'
			? (outer.response as Record<string, unknown>)
			: outer;
	const rawUsage =
		root.usage && typeof root.usage === 'object'
			? (root.usage as Record<string, unknown>)
			: undefined;
	const candidates = Array.isArray(root.metrics)
		? root.metrics
		: Array.isArray(rawUsage?.metrics)
			? rawUsage.metrics
			: [];
	const metrics = candidates.filter(
		(metric): metric is NonNullable<ProviderUsage['metrics']>[number] =>
			metric &&
			typeof metric === 'object' &&
			['promptTokensPerSecond', 'tokensPerSecond'].includes(metric.name) &&
			metric.unit === 'tokens/s' &&
			metric.source === 'backend' &&
			metric.available === true &&
			typeof metric.value === 'number' &&
			Number.isFinite(metric.value) &&
			metric.value >= 0
	);
	return metrics.length ? { ...usage, metrics: [...(usage?.metrics ?? []), ...metrics] } : usage;
}

export function createOpenAiProvider(
	id: 'openai-compatible' | 'vllm',
	capabilities: ProviderCapabilities,
	extension?: {
		mapRequest(
			input: ProviderChatCompletionInput,
			body: Record<string, unknown>
		): Record<string, unknown>;
		mapUsage(data: unknown, usage?: ProviderUsage): ProviderUsage | undefined;
	}
): ApiProviderAdapter {
	const parseStream = (data: string): ProviderChatCompletionStreamEvent => {
		const raw = data === '[DONE]' ? undefined : JSON.parse(data);
		const rateUsage = reportedMetrics(raw, extension?.mapUsage(raw));
		const hasBackendRate =
			rateUsage?.metrics?.some(
				(metric) =>
					(metric.name === 'promptTokensPerSecond' || metric.name === 'tokensPerSecond') &&
					metric.source === 'backend' &&
					metric.unit === 'tokens/s' &&
					metric.available === true &&
					typeof metric.value === 'number' &&
					Number.isFinite(metric.value) &&
					metric.value >= 0
			) ?? false;
		const parsed = parseChatStream(data, hasBackendRate);
		if (extension && raw) parsed.usage = extension.mapUsage(raw, parsed.usage);
		if (raw) parsed.usage = reportedMetrics(raw, parsed.usage);
		return parsed;
	};
	const parseResponse = (
		data: unknown,
		protocol: 'chat-completions' | 'responses' = 'chat-completions'
	) => {
		const parsed =
			protocol === 'responses' ? parseResponsesResponse(data) : parseChatResponse(data);
		if (extension) parsed.usage = extension.mapUsage(data, parsed.usage);
		parsed.usage = reportedMetrics(data, parsed.usage);
		return parsed;
	};
	const listModels: ApiProviderAdapter['listModels'] = async (input, fetchImpl) => {
		const response = await fetchProviderEndpoint(
			{ ...input, providerId: id },
			'/v1/models',
			{ cache: 'no-store', headers: { Accept: 'application/json' } },
			fetchImpl
		);
		if (!response.ok) throw new Error(`Model discovery failed (${response.status})`);
		if (!response.headers.get('content-type')?.toLowerCase().includes('application/json'))
			throw new Error('Invalid model discovery response: expected JSON');
		const parsed = modelsSchema.safeParse(await response.json());
		if (!parsed.success) throw new Error('Invalid /v1/models response');
		return parsed.data as unknown as ApiModelListResponse;
	};
	return {
		id,
		label: API_PROVIDER_LABELS[id],
		description: `${API_PROVIDER_LABELS[id]} conversation provider`,
		capabilities,
		listModels,
		async validateConnection(input, fetchImpl) {
			try {
				await listModels(input, fetchImpl);
				return { ok: true, provider: id, status: 200 };
			} catch (error) {
				return {
					ok: false,
					provider: id,
					errorMessage:
						error instanceof Error
							? error.message.split(input.apiKey || '\u0000').join('[redacted]')
							: 'Connection failed'
				};
			}
		},
		buildChatCompletionRequest(input) {
			const protocol = input.capabilities?.protocol ?? 'chat-completions';
			let body =
				protocol === 'responses' ? buildResponsesBody(input, id) : buildChatBody(input, id);
			if (extension) body = extension.mapRequest(input, body);
			return buildGatewayRequest(
				id,
				input.serverBaseUrl,
				protocol === 'responses' ? '/v1/responses' : '/v1/chat/completions',
				input.apiKey,
				{
					method: 'POST',
					headers: {
						'Content-Type': 'application/json',
						Accept: input.options.stream ? 'text/event-stream' : 'application/json'
					},
					body: JSON.stringify(body)
				}
			);
		},
		parseChatCompletionStreamData: parseStream,
		createStreamParser(protocol) {
			if (protocol !== 'responses') return parseStream;
			const parser = createResponsesStreamParser();
			return (data, eventType) => {
				const event = parser(data, eventType);
				if (event && extension) event.usage = extension.mapUsage(JSON.parse(data), event.usage);
				if (event && data !== '[DONE]')
					event.usage = reportedMetrics(JSON.parse(data), event.usage);
				return event;
			};
		},
		parseChatCompletionResponse: (data) => parseResponse(data),
		parseResponse
	};
}
