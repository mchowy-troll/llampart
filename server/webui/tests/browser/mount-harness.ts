import { mount } from 'svelte';
import Harness from './adaptive-motion-harness.svelte';

/** Vite resolves one Svelte runtime for the harness and all its components. */
export function mountHarness() {
	const target = document.createElement('div');
	document.body.append(target);
	return mount(Harness, { target });
}
