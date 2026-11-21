import { z } from 'zod';
import { FORM_LIMITS, formBytes } from './form-limits';
import {
	FORM_FIELD_COMPONENTS,
	formDeclarationSchema,
	inspectFormValue,
	type FormDeclaration
} from './form-schema';

/** Only an anchored, reserved first line is a format decision; never scan Markdown. */
export const FORM_PROPOSAL = '[[llampart-form]]\n';
const CRLF_PROPOSAL = '[[llampart-form]]\r\n';
const fieldDescriptions: Record<keyof typeof FORM_FIELD_COMPONENTS, string> = {
	text: 'short text',
	email: 'email address',
	textarea: 'long text',
	number: 'number; optional min, max, step',
	date: 'calendar date; optional min, max as YYYY-MM-DD',
	checkbox: 'one true/false answer',
	multiple: 'multiple choices',
	radio: 'one visible choice',
	select: 'one dropdown choice',
	slider: 'number with required min, max, step'
};
export const FORM_CAPABILITY_INSTRUCTIONS = `Interactive forms are available. Use a form when collecting several independent answers or choices is useful. Otherwise answer normally.

For a form, output the exact first line:
${FORM_PROPOSAL.trim()}
Then output only one complete JSON object:

{"intro":"Optional introduction","fields":[{"type":"select","label":"Language","options":["Python","Rust"]},{"type":"number","label":"Experience in years","min":0}]}

Each field requires type and label. Supported types:
${Object.entries(fieldDescriptions)
	.map(([type, description]) => `- ${type}: ${description}`)
	.join('\n')}

For multiple, radio and select, options must be an array of 2–${FORM_LIMITS.choices} unique non-empty strings.

Optional field properties: required (boolean, default false), help (brief useful guidance), section (topic name; adjacent fields with the same section are grouped).

Keep fields in logical order. Use the user's language for labels, options, sections, help and intro; keep JSON keys and type names in English.

Use valid numeric ranges and real calendar dates. Never invent constraints. Labels and section names: at most ${FORM_LIMITS.labelCharacters} characters; help: ${FORM_LIMITS.helpCharacters}; intro: ${FORM_LIMITS.introCharacters}. Include every necessary question.

Do not generate IDs, layout, components, buttons, actions, default answers, code or tools. The application builds the form.

No Markdown fences, text before the marker or text after the JSON. Never ask for secrets. Do not call tools when returning a form.`;

const proposalSchema = z
	.object({
		intro: z.string().max(FORM_LIMITS.introCharacters).default(''),
		questions: z.string().min(1).max(FORM_LIMITS.questionCharacters)
	})
	.strict();

export type FormProposal = z.infer<typeof proposalSchema> & { structured: boolean };

/** Only the reserved first line is trusted; never trim/scan the message prefix. */
export function hasFormProposal(content: string): boolean {
	return content.startsWith(FORM_PROPOSAL) || content.startsWith(CRLF_PROPOSAL);
}

function proposalBody(content: string): string {
	return content
		.slice(content.startsWith(CRLF_PROPOSAL) ? CRLF_PROPOSAL.length : FORM_PROPOSAL.length)
		.trim();
}

function unwrappedProposalBody(content: string): string {
	const body = proposalBody(content);
	return /^```(?:json)?\r?\n([\s\S]*)\r?\n```$/i.exec(body)?.[1] ?? body;
}

/** Remove only trailing commas outside strings; never complete truncated JSON. */
function withoutTrailingCommas(body: string): string {
	let result = '';
	let quoted = false;
	let escaped = false;
	for (let i = 0; i < body.length; i++) {
		const c = body[i];
		if (quoted) {
			if (escaped) escaped = false;
			else if (c === '\\') escaped = true;
			else if (c === '"') quoted = false;
		} else if (c === '"') quoted = true;
		else if (c === ',') {
			let next = i + 1;
			while (/\s/.test(body[next] ?? '') && next < body.length) next++;
			if (body[next] === '}' || body[next] === ']') continue;
		}
		result += c;
	}
	return result;
}

function readDeclarationValue(content: string): unknown {
	if (!hasFormProposal(content) || formBytes(content) > FORM_LIMITS.proposalBytes)
		throw new Error('Invalid declaration envelope');
	const value: unknown = JSON.parse(withoutTrailingCommas(unwrappedProposalBody(content)));
	inspectFormValue(value, FORM_LIMITS.proposalBytes);
	return value;
}

/** Terminal boundary only. Representation corrections never weaken the schema. */
export function readFormDeclaration(content: string): FormDeclaration | null {
	try {
		const value = readDeclarationValue(content);
		if (value && typeof value === 'object' && 'fields' in value && Array.isArray(value.fields)) {
			for (const field of value.fields) {
				if (
					field &&
					typeof field === 'object' &&
					typeof field.type === 'string' &&
					Object.hasOwn(FORM_FIELD_COMPONENTS, field.type.toLowerCase())
				)
					field.type = field.type.toLowerCase();
			}
		}
		return formDeclarationSchema.parse(value);
	} catch {
		return null;
	}
}

/** Recover display text only: never discard unknown/action properties to create a form. */
function declarationFallback(content: string): string | null {
	try {
		const value = readDeclarationValue(content);
		// Display recovery is bounded by the existing history/question limits, not
		// field acceptance limits: an overlong label or 25th option is still useful text.
		const recoveredText = z.string().max(FORM_LIMITS.questionCharacters);
		const field = z
			.object({
				type: z.string().min(1).max(FORM_LIMITS.labelCharacters).optional(),
				label: recoveredText.refine((s) => Boolean(s.trim())),
				help: recoveredText.optional(),
				section: recoveredText.optional(),
				required: z.boolean().optional(),
				min: z.union([z.string().max(10), z.number().finite()]).optional(),
				max: z.union([z.string().max(10), z.number().finite()]).optional(),
				step: z.number().finite().optional(),
				options: z.array(recoveredText.min(1)).max(FORM_LIMITS.recoveredQuestions).optional()
			})
			.strict();
		const recovered = z
			.object({
				intro: recoveredText.default(''),
				fields: z.array(field).min(1).max(FORM_LIMITS.recoveredQuestions)
			})
			.strict()
			.parse(value);
		let section: string | undefined;
		return [
			recovered.intro,
			...recovered.fields.map((field, i) => {
				const title = field.section !== section ? field.section : '';
				section = field.section;
				return [
					title,
					`${i + 1}. ${field.label}`,
					field.help,
					...(field.options ?? []).map((option) => `- ${option}`)
				]
					.filter(Boolean)
					.join('\n');
			})
		]
			.filter(Boolean)
			.join('\n\n');
	} catch {
		return null;
	}
}

function unwrapProposal(value: unknown): unknown {
	return value &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		Object.keys(value).length === 1 &&
		Object.hasOwn(value, 'proposal')
		? (value as { proposal: unknown }).proposal
		: value;
}

function structuredBody(body: string): boolean {
	return /^[{["`]/.test(body) || ['null', 'true', 'false'].includes(body);
}

/** Strict JSON-only boundary; the original schema remains authoritative. */
function readFormProposalJson(body: string): FormProposal | null {
	if (formBytes(body) > FORM_LIMITS.proposalBytes) return null;
	try {
		const value: unknown = JSON.parse(body);
		inspectFormValue(value, FORM_LIMITS.proposalBytes);
		return { ...proposalSchema.parse(value), structured: true };
	} catch {
		return null;
	}
}

/** Parse only at a terminal boundary, never on each streamed token. */
export function readFormProposal(content: string): FormProposal | null {
	if (!content.startsWith(FORM_PROPOSAL) || formBytes(content) > FORM_LIMITS.proposalBytes)
		return null;
	const body = content.slice(FORM_PROPOSAL.length).trim();
	if (!body) return null;
	// Earlier unstructured prose has no declared slots authorizing its removal.
	if (!structuredBody(body)) return { intro: body, questions: body, structured: false };
	return readFormProposalJson(body);
}

/** Bounded representation corrections only. Never stringify unknown objects or
 * parse incomplete JSON. Every corrected object passes the original schema.
 */
export function recoverFormProposal(content: string): FormProposal | null {
	const strict = readFormProposal(content);
	if (strict) return strict;
	if (!hasFormProposal(content) || formBytes(content) > FORM_LIMITS.proposalBytes) return null;
	try {
		// Exactly one explicit wrapper, not a search through arbitrary JSON.
		let value = unwrapProposal(JSON.parse(unwrappedProposalBody(content)));
		inspectFormValue(value, FORM_LIMITS.proposalBytes);
		if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
		const candidate = value as Record<string, unknown>;
		if (Array.isArray(candidate.questions)) {
			const questions = candidate.questions;
			if (
				!questions.length ||
				questions.length > FORM_LIMITS.recoveredQuestions ||
				!questions.every(
					(q) => typeof q === 'string' && q.trim() && q.length <= FORM_LIMITS.questionCharacters
				)
			)
				return null;
			value = { ...candidate, questions: questions.join('\n\n') };
		}
		return { ...proposalSchema.parse(value), structured: true };
	} catch {
		return null;
	}
}

export function formFallbackText(
	proposal: NonNullable<ReturnType<typeof readFormProposal>>
): string {
	return proposal.structured
		? [proposal.intro, proposal.questions].filter(Boolean).join('\n\n')
		: proposal.questions;
}

/** Constant-size prefix work. Ordinary text is returned unchanged, without buffering. */
export function formVisibleText(content: string, complete = false): string {
	if (hasFormProposal(content)) {
		if (complete) {
			const declaration = declarationFallback(content);
			if (declaration) return declaration;
			const proposal = recoverFormProposal(content);
			return proposal ? formFallbackText(proposal) : '';
		}
		const body = content.slice(
			content.startsWith(CRLF_PROPOSAL) ? CRLF_PROPOSAL.length : FORM_PROPOSAL.length
		);
		return structuredBody(body) || /^\s/.test(body) ? '' : body;
	}
	if (content && (FORM_PROPOSAL.startsWith(content) || CRLF_PROPOSAL.startsWith(content)))
		return '';
	return content;
}
