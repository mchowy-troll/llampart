import { describe, expect, it } from 'vitest';
import { compileFormDeclaration } from '$lib/forms/form-compiler';
import { FORM_LIMITS, formBytes } from '$lib/forms/form-limits';
import { FORM_FIELD_COMPONENTS } from '$lib/forms/form-schema';
import {
	FORM_CAPABILITY_INSTRUCTIONS,
	FORM_PROPOSAL,
	readFormDeclaration,
	formVisibleText
} from '$lib/forms/form-protocol';
import {
	formAnswerText,
	formDefaults,
	formFields,
	validateFormValues,
	validateInteractiveForm
} from '$lib/services/interactive-forms';

const wire = (fields: unknown, intro?: string) => FORM_PROPOSAL + JSON.stringify({ intro, fields });
const allFields = Object.keys(FORM_FIELD_COMPONENTS).map((type, i) => ({
	type,
	label: `Pytanie ${i}`,
	required: i % 2 === 0,
	...(['select', 'radio', 'multiple'].includes(type)
		? { options: ['界'.repeat(100), 'Druga opcja'] }
		: {}),
	...(type === 'slider' ? { min: 0, max: 10, step: 1 } : {}),
	...(type === 'number' ? { min: -10, max: 10, step: 0.5 } : {}),
	...(type === 'date' ? { min: '2024-02-29', max: '2028-02-29' } : {})
}));

describe('single-pass form declaration', () => {
	it('compiles all ten types deterministically without altering labels or options', () => {
		const declaration = readFormDeclaration(wire(allFields, 'Wstęp'))!;
		expect(declaration).not.toBeNull();
		const spec = compileFormDeclaration(declaration);
		expect(compileFormDeclaration(declaration)).toEqual(spec);
		const fields = formFields(spec);
		expect(fields.map((f) => f.type)).toEqual(Object.values(FORM_FIELD_COMPONENTS));
		expect(fields.map((f) => f.props.label)).toEqual(allFields.map((f) => f.label));
		expect(fields.map((f) => f.props.required)).toEqual(allFields.map((f) => f.required));
		expect(fields.every((f) => f.props.help === '')).toBe(true);
		const ids = fields.map((f) => f.props.field);
		expect(new Set(ids).size).toBe(10);
		expect(new Set(Object.keys(spec.elements)).size).toBe(12);
		const optionValues = fields.flatMap(
			(f) => (f.props.options as { value: string }[] | undefined)?.map((o) => o.value) ?? []
		);
		expect(new Set(optionValues).size).toBe(optionValues.length);
		expect(fields[0].props.format).toBe('text');
		expect(fields[1].props.format).toBe('email');
		const values = formDefaults(spec);
		values.field_6 = ['o6_1', 'o6_0'];
		expect(formAnswerText(spec, values)).toContain('界'.repeat(100) + ', Druga opcja');
		expect(spec.elements.root.children.at(-1)).toBe('submit');
		expect(Object.values(spec.elements).filter((n) => n.on)).toEqual([spec.elements.submit]);
		expect(
			validateInteractiveForm(
				{
					id: 'form',
					messageId: 'm',
					conversationId: 'c',
					sourceContent: declaration.intro,
					spec,
					values: formDefaults(spec),
					revision: 0,
					status: 'draft'
				},
				{ id: 'm', convId: 'c', role: 'assistant' }
			).spec
		).toEqual(spec);
	});
	it('groups only adjacent equal sections, preserving reading order and responsive widths', () => {
		const declaration = readFormDeclaration(
			wire([
				{ type: 'number', label: 'Budżet', section: 'Sprzęt' },
				{ type: 'date', label: 'Termin', section: 'Sprzęt' },
				{ type: 'textarea', label: 'Uwagi' },
				{
					type: 'select',
					label: 'System',
					options: ['Długa opcja '.repeat(5), 'Linux'],
					section: 'Sprzęt'
				},
				{ type: 'text', label: 'Długa etykieta '.repeat(6), section: 'Inne' }
			])
		)!;
		const spec = compileFormDeclaration(declaration);
		expect(spec.elements.root.children).toEqual([
			'group_0',
			'field_2',
			'group_3',
			'group_4',
			'submit'
		]);
		expect(spec.elements.group_0.children).toEqual(['field_0', 'field_1']);
		expect(spec.elements.group_0.props.columns).toBe(2);
		expect(formFields(spec).map((f) => f.props.label)).toEqual(
			declaration.fields.map((f) => f.label)
		);
		expect(formFields(spec).map((f) => f.props.fullWidth)).toEqual([
			false,
			false,
			true,
			true,
			true
		]);
	});
	it('distinguishes optional, required, boolean, single and multiple answers', () => {
		const spec = compileFormDeclaration(
			readFormDeclaration(
				wire([
					{ type: 'text', label: 'Optional' },
					{ type: 'text', label: 'Required', required: true },
					{ type: 'checkbox', label: 'Boolean' },
					{ type: 'multiple', label: 'Many', options: ['A', 'B'] },
					{ type: 'radio', label: 'One', options: ['A', 'B'] }
				])
			)!
		);
		const defaults = formDefaults(spec);
		expect(defaults).toMatchObject({ field_0: '', field_2: false, field_3: [], field_4: '' });
		expect(validateFormValues(spec, defaults).errors).toEqual({ field_1: 'required' });
		expect(() => validateFormValues(spec, { ...defaults, field_4: ['o4_0'] })).toThrow();
	});
	it('accepts only bounded representation corrections, preserving commas and escapes in strings', () => {
		const source =
			'[[llampart-form]]\r\n```json\r\n{"fields":[{"type":"TeXT","label":"A,} B,] \\" C\\\\",},],}\r\n```';
		expect(readFormDeclaration(source)?.fields[0]).toEqual({
			type: 'text',
			label: 'A,} B,] " C\\',
			required: false,
			help: ''
		});
		expect(readFormDeclaration(wire([{ type: 'text', label: 'A' }]))?.intro).toBe('');
	});
	it.each([
		{ fields: [] },
		{ fields: [{ type: 'unknown', label: 'A' }] },
		{ fields: [{ type: 'text', label: '   ' }] },
		{ fields: [{ type: 'text', label: 'A', options: ['A', 'B'] }] },
		{ fields: [{ type: 'number', label: 'A', min: 5, max: 4 }] },
		{ fields: [{ type: 'number', label: 'A', step: 0 }] },
		{ fields: [{ type: 'number', label: 'A', max: 1e13 }] },
		{ fields: [{ type: 'date', label: 'A', min: '2025-02-29' }] },
		{ fields: [{ type: 'date', label: 'A', min: '2025-03-01', max: '2025-01-01' }] },
		{ fields: [{ type: 'slider', label: 'A', min: 0, max: 10 }] },
		{ fields: [{ type: 'slider', label: 'A', min: 0, max: 10, step: 11 }] },
		{ fields: [{ type: 'select', label: 'A', options: ['A', 'A'] }] },
		{ fields: [{ type: 'multiple', label: 'A', options: ['A', ' '] }] },
		{ fields: [{ type: 'radio', label: 'A', options: ['A'] }] },
		{
			fields: [
				{ type: 'radio', label: 'A', options: Array.from({ length: 25 }, (_, i) => String(i)) }
			]
		},
		{ fields: [{ type: 'text', label: 'A', on: { press: { action: 'submit' } } }] },
		{ fields: [{ type: 'text', label: 'A', required: 'true' }] },
		{ fields: [{ type: 'text', label: 'a'.repeat(121) }] },
		{ fields: [{ type: 'text', label: 'A', help: 'a'.repeat(601) }] },
		{ fields: [{ type: 'text', label: 'A' }], intro: 'a'.repeat(1001) }
	])('rejects invalid or executable contracts: %j', (value) => {
		expect(readFormDeclaration(FORM_PROPOSAL + JSON.stringify(value))).toBeNull();
	});
	it('rejects dangerous keys, deep nesting, incomplete JSON, extra objects and misplaced markers', () => {
		const valid = wire([{ type: 'text', label: 'A' }]);
		for (const source of [
			valid.slice(0, -1),
			valid + '{}',
			valid + '\ntext',
			' ' + valid,
			'Text\n' + valid,
			FORM_PROPOSAL + '{"fields":[{"type":"text","label":"A","__proto__":{}}]}',
			FORM_PROPOSAL + '{"fields":[{"type":"text","label":"A","constructor":{}}]}',
			FORM_PROPOSAL + '{"fields":[{"type":"text","label":"A","$state":{}}]}',
			FORM_PROPOSAL +
				JSON.stringify({
					fields: [{ type: 'text', label: 'A' }],
					nested: Array(20)
						.fill(0)
						.reduce((v) => [v], [] as unknown[])
				}),
			FORM_PROPOSAL + '```json\n' + valid.slice(FORM_PROPOSAL.length)
		])
			expect(readFormDeclaration(source)).toBeNull();
	});
	it('enforces exact envelope bytes and compiled node/child capacity', () => {
		const valid = wire([{ type: 'text', label: '界' }]);
		const atLimit = valid + ' '.repeat(FORM_LIMITS.proposalBytes - formBytes(valid));
		expect(readFormDeclaration(atLimit)).not.toBeNull();
		expect(readFormDeclaration(atLimit + ' ')).toBeNull();
		const fields = Array.from({ length: 123 }, (_, i) => ({
			type: 'text',
			label: `F${i}`,
			section: `G${Math.floor(i / 41)}`
		}));
		expect(
			Object.keys(compileFormDeclaration(readFormDeclaration(wire(fields))!).elements)
		).toHaveLength(128);
		expect(
			readFormDeclaration(wire([...fields, { type: 'text', label: 'Extra', section: 'G2' }]))
		).toBeNull();
		expect(readFormDeclaration(wire(Array(64).fill({ type: 'text', label: 'A' })))).toBeNull();
		expect(
			readFormDeclaration(wire(Array(65).fill({ type: 'text', label: 'A', section: 'S' })))
		).toBeNull();
	});
	it('still enforces the output spec byte limit after declaration expansion', () => {
		const fields = Array.from({ length: 123 }, (_, i) => ({
			type: 'select',
			label: `F${i}`,
			section: `G${Math.floor(i / 41)}`,
			options: Array.from({ length: 24 }, (_, j) => `Option ${j}`)
		}));
		const declaration = readFormDeclaration(wire(fields));
		expect(declaration).not.toBeNull();
		expect(() => compileFormDeclaration(declaration!)).toThrow('Form size limit exceeded');
		expect(formVisibleText(wire(fields), true)).toContain('123. F122\n- Option 0');
	});
	it('falls back to ordered labels and every option, but not unsafe or ambiguous structures', () => {
		const invalid = wire(
			[
				{ type: 'slider', label: 'Range' },
				{ type: 'select', label: 'Choice', options: ['A', 'B', 'C'] }
			],
			'Intro'
		);
		expect(formVisibleText(invalid, true)).toBe('Intro\n\n1. Range\n\n2. Choice\n- A\n- B\n- C');
		expect(formVisibleText(FORM_PROPOSAL + '{"questions":"Old questions"}', true)).toBe(
			'Old questions'
		);
		expect(readFormDeclaration(FORM_PROPOSAL + '{"questions":"Old questions"}')).toBeNull();
		expect(formVisibleText(wire([{ type: 'text', label: 'A', action: 'execute' }]), true)).toBe('');
		expect(formVisibleText(invalid.slice(0, -2), true)).toBe('');
	});
	it('preserves recoverable text even when field limits or a missing type prevent compilation', () => {
		const options = Array.from({ length: 25 }, (_, i) => `Option ${i}`);
		const intro = 'i'.repeat(1001);
		const label = 'l'.repeat(121);
		const source = wire([{ label, options }], intro);
		expect(readFormDeclaration(source)).toBeNull();
		expect(formVisibleText(source, true)).toBe(
			[intro, `1. ${label}\n${options.map((s) => `- ${s}`).join('\n')}`].join('\n\n')
		);
	});
	it('never parses ordinary streaming text or exposes streaming technical JSON', () => {
		for (const text of ['Hello', 'Hello\n' + FORM_PROPOSAL, '```json\n{}\n```'])
			expect(formVisibleText(text)).toBe(text);
		const source = wire(allFields);
		for (let i = 1; i <= source.length; i++) expect(formVisibleText(source.slice(0, i))).toBe('');
	});
	it('keeps the approved behind-the-scenes instruction tied to the contract', () => {
		for (const type of Object.keys(FORM_FIELD_COMPONENTS))
			expect(FORM_CAPABILITY_INSTRUCTIONS).toContain(`- ${type}:`);
		expect(FORM_CAPABILITY_INSTRUCTIONS).toContain("Use the user's language");
		expect(FORM_CAPABILITY_INSTRUCTIONS).not.toMatch(
			/FIRST-PHASE|SECOND-PHASE|elements|root|questions/
		);
	});
});
