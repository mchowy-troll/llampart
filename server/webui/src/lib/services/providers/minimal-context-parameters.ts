import { z } from 'zod';
import { standardParameters } from './openai-chat.protocol';
import { vllmParameters } from './vllm.provider';
import { reasoningControls } from './custom-reasoning';
import type { SettingsChatServiceOptions } from '$lib/types/settings';
import type { ApiProviderId } from '$lib/constants/api-providers';

// Positive recognition only. Backend extensions, templates, structured-output
// schemas and continuation handles must never become an alternate context channel.
const sampling = Object.fromEntries(
	Object.entries(standardParameters).filter(
		([key]) => !['tool_choice', 'parallel_tool_calls', 'response_format'].includes(key)
	)
);
const vllmSampling = Object.fromEntries(
	Object.entries(vllmParameters).filter(
		([key]) => !['structured_outputs', 'chat_template_kwargs'].includes(key)
	)
);
const nativeSampling = {
	...vllmSampling,
	temperature: z.number().finite().nonnegative(),
	stop: z.union([z.string(), z.array(z.string())]),
	top_k: z.number().int().nonnegative(),
	dynatemp_range: z.number().finite().nonnegative(),
	dynatemp_exponent: z.number().finite().nonnegative(),
	xtc_probability: z.number().finite().min(0).max(1),
	xtc_threshold: z.number().finite().min(0).max(1),
	typical_p: z.number().finite().min(0).max(1),
	repeat_last_n: z.number().int().min(-1),
	repeat_penalty: z.number().finite().nonnegative(),
	dry_multiplier: z.number().finite().nonnegative(),
	dry_base: z.number().finite().nonnegative(),
	dry_allowed_length: z.number().int().nonnegative(),
	dry_penalty_last_n: z.number().int().min(-1),
	dry_sequence_breakers: z.array(z.string()),
	samplers: z.array(z.string()),
	backend_sampling: z.boolean(),
	mirostat: z.number().int().min(0).max(2),
	mirostat_tau: z.number().finite().nonnegative(),
	mirostat_eta: z.number().finite().nonnegative(),
	n_keep: z.number().int().min(-1),
	n_ctx: z.number().int().positive(),
	cache_prompt: z.boolean(),
	timings_per_token: z.boolean(),
	reasoning_format: z.enum(['none', 'auto', 'deepseek']),
	reasoning_control: z.boolean(),
	n_cmpl: z.unknown()
};

/** Does not modify saved JSON. Provider validators still own compatibility,
 * capabilities, conflicting parameters and the single-choice contract. */
export function minimalContextOptions(
	options: SettingsChatServiceOptions,
	provider: ApiProviderId
): { options: SettingsChatServiceOptions; omitted: string[] } {
	const omitted: string[] = [];
	const recognized: Record<string, z.ZodType> = {
		...sampling,
		...(provider === 'vllm' ? vllmSampling : provider === 'llama-server' ? nativeSampling : {}),
		...reasoningControls,
		include_reasoning: z.boolean(),
		n: z.unknown(),
		max_output_tokens: z.number().int().positive(),
		reasoning: z
			.object({
				effort: z.string().trim().min(1).optional(),
				summary: z.enum(['auto', 'concise', 'detailed']).nullable().optional()
			})
			.strict()
	};
	const filter = (
		source: Record<string, unknown>,
		schemas: Record<string, z.ZodType>,
		prefix = ''
	) =>
		Object.fromEntries(
			Object.entries(source).flatMap(([key, value]) => {
				if (!Object.hasOwn(schemas, key)) {
					omitted.push(prefix + key);
					return [];
				}
				return [[key, schemas[key].parse(value)]];
			})
		);
	const raw = options.custom;
	const parsed: unknown = typeof raw === 'string' ? (raw ? JSON.parse(raw) : {}) : (raw ?? {});
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
		throw new Error('Custom parameters must be a JSON object');
	const source = parsed as Record<string, unknown>;
	const { chat_template_kwargs, ...flat } = source;
	const custom = filter(flat, recognized);
	if (chat_template_kwargs !== undefined) {
		const kwargs = filter(
			z.record(z.string(), z.unknown()).parse(chat_template_kwargs),
			reasoningControls,
			'chat_template_kwargs.'
		);
		if (Object.keys(kwargs).length) custom.chat_template_kwargs = kwargs;
	}
	const result = { ...options, custom, excludeReasoningFromContext: true };
	for (const key of [
		'tools',
		'tool_choice',
		'parallel_tool_calls',
		'instructions',
		'systemMessage',
		'response_format',
		'structured_outputs',
		'chat_template_kwargs'
	] as const) {
		if (result[key] !== undefined) omitted.push(key);
		delete result[key];
	}
	return { options: result, omitted };
}
