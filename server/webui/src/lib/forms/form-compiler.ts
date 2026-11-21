import { FORM_FIELD_COMPONENTS, type FormDeclaration } from './form-schema';
import { formCatalog } from './form-catalog';
import { validateFormSpec } from '$lib/services/interactive-forms';
import type { InteractiveFormSpec } from '$lib/types/interactive-forms';

/** Pure local compilation. IDs never depend on language or user-supplied text. */
export function compileFormDeclaration(declaration: FormDeclaration): InteractiveFormSpec {
	const elements: InteractiveFormSpec['elements'] = {
		root: { type: 'Container', props: { columns: 2 }, children: [] }
	};
	let parent = elements.root;
	let section: string | undefined;
	declaration.fields.forEach((field, index) => {
		if (field.section === undefined) parent = elements.root;
		else if (field.section !== section) {
			const id = `group_${index}`;
			parent = elements[id] = {
				type: 'Group',
				props: { title: field.section, columns: 2 },
				children: []
			};
			elements.root.children.push(id);
		}
		section = field.section;
		const { type, section: _section, ...props } = field;
		void _section;
		const fullWidth =
			['textarea', 'multiple', 'radio', 'slider'].includes(type) ||
			field.label.length > 60 ||
			field.help.length > 120 ||
			('options' in field && field.options.some((option) => option.length > 40));
		const id = `field_${index}`;
		elements[id] = {
			type: FORM_FIELD_COMPONENTS[type],
			props: {
				...props,
				field: id,
				fullWidth,
				...('options' in field
					? { options: field.options.map((label, i) => ({ value: `o${index}_${i}`, label })) }
					: {}),
				...(['text', 'email'].includes(type) ? { format: type } : {})
			},
			children: []
		};
		parent.children.push(id);
	});
	elements.submit = {
		type: 'SubmitButton',
		props: { label: 'Send' },
		children: [],
		on: { press: { action: 'submit' } }
	};
	elements.root.children.push('submit');
	const spec = validateFormSpec({ root: 'root', elements });
	if (!formCatalog.validate(spec).success) throw new Error('Invalid compiled form catalog');
	return spec;
}
