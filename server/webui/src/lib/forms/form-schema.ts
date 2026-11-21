import { z } from 'zod';
import { FORM_LIMITS, formBytes } from './form-limits';

export const forbiddenFormKeys = new Set(['__proto__', 'prototype', 'constructor']);
const id = z
	.string()
	.regex(/^[a-z][a-z0-9_]{0,39}$/)
	.refine((s) => !forbiddenFormKeys.has(s));
const label = z.string().min(1).max(FORM_LIMITS.labelCharacters);
const text = z.string().max(FORM_LIMITS.helpCharacters);
const base = {
	field: id,
	label,
	required: z.boolean(),
	help: text,
	fullWidth: z.boolean().optional()
};
const columns = z.union([z.literal(1), z.literal(2), z.literal(3)]).optional();
const numericBound = z.number().finite().min(-1e12).max(1e12);
export const formDateSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/)
	.refine((value) => {
		const [year, month, day] = value.split('-').map(Number);
		if (year < 1 || month < 1 || month > 12 || day < 1) return false;
		const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
		return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
	});
const option = z.object({ value: z.string().min(1).max(60), label }).strict();
const options = z
	.array(option)
	.min(2)
	.max(FORM_LIMITS.choices)
	.refine((a) => new Set(a.map((o) => o.value)).size === a.length);
export const formPropSchemas = {
	Container: z.object({ columns }).strict(),
	Group: z.object({ title: label, columns }).strict(),
	Heading: z.object({ text: label }).strict(),
	Description: z.object({ text }).strict(),
	TextInput: z.object({ ...base, format: z.enum(['text', 'email']) }).strict(),
	Number: z
		.object({
			...base,
			min: numericBound.optional(),
			max: numericBound.optional(),
			step: z.number().finite().positive().max(1e12).optional()
		})
		.strict()
		.refine((p) => p.min === undefined || p.max === undefined || p.max >= p.min),
	Date: z
		.object({ ...base, min: formDateSchema.optional(), max: formDateSchema.optional() })
		.strict()
		.refine((p) => !p.min || !p.max || p.max >= p.min),
	Textarea: z.object(base).strict(),
	Checkbox: z.object(base).strict(),
	CheckboxGroup: z.object({ ...base, options }).strict(),
	RadioGroup: z.object({ ...base, options }).strict(),
	Select: z.object({ ...base, options }).strict(),
	Slider: z
		.object({
			...base,
			min: z.number().finite().min(-10000).max(10000),
			max: z.number().finite().min(-10000).max(10000),
			step: z.number().finite().min(0.01).max(1000)
		})
		.strict()
		.refine((p) => p.max > p.min && p.step <= p.max - p.min),
	SubmitButton: z.object({ label }).strict()
};
export type FormComponentName = keyof typeof formPropSchemas;

/** Wire types belong to the declaration contract, not the renderer or prompt. */
export const FORM_FIELD_COMPONENTS = {
	text: 'TextInput',
	email: 'TextInput',
	textarea: 'Textarea',
	number: 'Number',
	date: 'Date',
	checkbox: 'Checkbox',
	multiple: 'CheckboxGroup',
	radio: 'RadioGroup',
	select: 'Select',
	slider: 'Slider'
} as const;
const declarationBase = {
	label: label.refine((s) => Boolean(s.trim())),
	required: base.required.default(false),
	help: text.default(''),
	section: label.refine((s) => Boolean(s.trim())).optional()
};
const declarationOptions = z
	.array(declarationBase.label)
	.min(2)
	.max(FORM_LIMITS.choices)
	.refine((a) => new Set(a).size === a.length);
const declarationField = z.discriminatedUnion('type', [
	z.object({ ...declarationBase, type: z.literal('text') }).strict(),
	z.object({ ...declarationBase, type: z.literal('email') }).strict(),
	z.object({ ...declarationBase, type: z.literal('textarea') }).strict(),
	z.object({ ...declarationBase, type: z.literal('checkbox') }).strict(),
	z
		.object({
			...declarationBase,
			type: z.literal('number'),
			min: formPropSchemas.Number.shape.min,
			max: formPropSchemas.Number.shape.max,
			step: formPropSchemas.Number.shape.step
		})
		.strict(),
	z
		.object({
			...declarationBase,
			type: z.literal('date'),
			min: formPropSchemas.Date.shape.min,
			max: formPropSchemas.Date.shape.max
		})
		.strict(),
	z
		.object({
			...declarationBase,
			type: z.literal('slider'),
			min: formPropSchemas.Slider.shape.min,
			max: formPropSchemas.Slider.shape.max,
			step: formPropSchemas.Slider.shape.step
		})
		.strict(),
	z
		.object({ ...declarationBase, type: z.literal('multiple'), options: declarationOptions })
		.strict(),
	z.object({ ...declarationBase, type: z.literal('radio'), options: declarationOptions }).strict(),
	z.object({ ...declarationBase, type: z.literal('select'), options: declarationOptions }).strict()
]);
export const formDeclarationSchema = z
	.object({
		intro: z.string().max(FORM_LIMITS.introCharacters).default(''),
		fields: z
			.array(declarationField)
			.min(1)
			.max(FORM_LIMITS.nodes - 2)
	})
	.strict()
	.superRefine((declaration, ctx) => {
		let nodes = declaration.fields.length + 2;
		let rootChildren = 1;
		let section: string | undefined;
		let groupChildren = 0;
		for (const field of declaration.fields) {
			if (field.section === undefined || field.section !== section) {
				rootChildren++;
				if (field.section !== undefined) nodes++;
				groupChildren = 0;
			}
			section = field.section;
			if (section !== undefined && ++groupChildren > FORM_LIMITS.children)
				ctx.addIssue({ code: 'custom', message: 'Form children limit exceeded' });
			// Use the component's complete contract, including cross-property refinements.
			const { type, section: _section, ...props } = field;
			void _section;
			const checked = formPropSchemas[FORM_FIELD_COMPONENTS[type]].safeParse({
				...props,
				field: 'field',
				...('options' in field
					? { options: field.options.map((label, i) => ({ value: `o${i}`, label })) }
					: {}),
				...(['text', 'email'].includes(type) ? { format: type } : {})
			});
			if (!checked.success) ctx.addIssue({ code: 'custom', message: 'Invalid field constraints' });
		}
		if (nodes > FORM_LIMITS.nodes || rootChildren > FORM_LIMITS.children)
			ctx.addIssue({ code: 'custom', message: 'Compiled form capacity exceeded' });
	});
export type FormDeclaration = z.infer<typeof formDeclarationSchema>;

/** Shared untrusted JSON inspection for protocol, specs, values and persisted records. */
export function inspectFormValue(value: unknown, limit: number): void {
	if (formBytes(value) > limit) throw new Error('Form size limit exceeded');
	const pending = [{ value, depth: 0 }];
	while (pending.length) {
		const entry = pending.pop()!;
		if (entry.depth > 16) throw new Error('Form nesting limit exceeded');
		if (entry.value && typeof entry.value === 'object') {
			for (const [key, child] of Object.entries(entry.value)) {
				if (forbiddenFormKeys.has(key) || key.startsWith('$'))
					throw new Error('Forbidden form key');
				pending.push({ value: child, depth: entry.depth + 1 });
			}
		}
	}
}
export const formSpecSchema = z
	.object({
		root: id,
		elements: z.record(
			id,
			z
				.object({
					type: z.enum(Object.keys(formPropSchemas) as [FormComponentName, ...FormComponentName[]]),
					props: z.record(z.string(), z.unknown()),
					children: z.array(id).max(FORM_LIMITS.children),
					on: z
						.object({ press: z.object({ action: z.literal('submit') }).strict() })
						.strict()
						.optional()
				})
				.strict()
		)
	})
	.strict();
const values = z.record(
	id,
	z.union([
		z.string().max(2000),
		z.number().finite(),
		z.boolean(),
		z.array(z.string().min(1).max(60)).max(FORM_LIMITS.choices)
	])
);
export const interactiveFormSchema = z
	.object({
		id: z.string().min(1).max(100),
		messageId: z.string().min(1).max(100),
		conversationId: z.string().min(1).max(100),
		sourceContent: z.string().refine((s) => formBytes(s) <= FORM_LIMITS.sourceBytes),
		spec: formSpecSchema,
		values,
		revision: z.number().int().nonnegative(),
		status: z.enum(['draft', 'submitted']),
		result: z
			.object({
				values,
				content: z.string().refine((s) => formBytes(s) <= FORM_LIMITS.answerBytes),
				messageId: z.string().min(1).max(100)
			})
			.strict()
			.optional()
	})
	.strict();
