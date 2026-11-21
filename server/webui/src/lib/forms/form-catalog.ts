import { defineCatalog } from '@json-render/core';
import { schema } from '@json-render/svelte/schema';
import { formPropSchemas } from './form-schema';

export const formCatalog = defineCatalog(schema, {
	components: Object.fromEntries(
		Object.entries(formPropSchemas).map(([name, props]) => [
			name,
			{
				props,
				description: name,
				...(['Container', 'Group'].includes(name) ? { slots: ['default'] } : {})
			}
		])
	),
	actions: { submit: { description: 'Only after deliberate user confirmation. No tools.' } }
});
