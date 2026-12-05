/**
 * OWNER-ONLY: use an already running dev app and an existing Playwright module.
 * Never starts a server, installs dependencies or writes artifacts in the repo.
 * LLAMPART_PLAYWRIGHT_MODULE=/absolute/path/index.mjs LLAMPART_TEST_URL=http://... \
 * LLAMPART_BROWSER=both node tests/browser/adaptive-motion.mjs
 * Firefox requires a Playwright-compatible Firefox executable/installation.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
const artifacts = process.env.LLAMPART_ARTIFACTS ?? '/tmp/opencode/llampart-repair';
await mkdir(artifacts, { recursive: true });
const engines = await import(process.env.LLAMPART_PLAYWRIGHT_MODULE);
const selected = process.env.LLAMPART_BROWSER ?? 'both';
for (const name of selected === 'both' ? ['chromium', 'firefox'] : [selected]) {
	assert(['chromium', 'firefox'].includes(name));
	const executablePath =
		process.env[name === 'chromium' ? 'LLAMPART_CHROMIUM' : 'LLAMPART_FIREFOX'];
	const browser = await engines[name].launch({
		headless: true,
		...(executablePath ? { executablePath } : {}),
		...(name === 'chromium' ? { args: ['--no-sandbox'] } : {})
	});
	try {
		const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
		await context.addInitScript(() => {
			localStorage.setItem('llama-webui-migration-v2-done', '1');
			localStorage.setItem('Llampart.aboutDismissedVersion', '2.2.0');
			localStorage.setItem(
				'LlamaCppWebui.config',
				JSON.stringify({
					apiProvider: 'openai-compatible',
					openAiCompatibleBaseUrl: 'http://synthetic.invalid',
					serverBaseUrl: 'http://synthetic.invalid',
					theme: 'frosted-glass',
					interfaceLanguage: 'en',
					showThoughtInProgress: true,
					renderReasoningContentAsMarkdown: true
				})
			);
		});
		await context.route('**/__llampart/api/**', (route) =>
			route.fulfill({ json: { object: 'list', data: [{ id: 'Synthetic' }] } })
		);
		const page = await context.newPage();
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		await page.goto(process.env.LLAMPART_TEST_URL ?? 'http://127.0.0.1:40138');
		await page.locator('textarea').first().waitFor();
		await page.evaluate(async () => {
			const { mountHarness } = await import('/tests/browser/mount-harness.ts');
			globalThis.motionHarness = mountHarness();
			// Frame sampler, not merely a settled-state screenshot/assertion.
			globalThis.motionFrames = [];
			globalThis.sampleMotion = true;
			function frame(now) {
				if (!globalThis.sampleMotion) return;
				const root = document.querySelector('#adaptive-motion-harness');
				if (root) {
					const spans = [...root.querySelectorAll('[data-motion-reveal]')].map((span) => ({
						key: `${span.dataset.motionSourceStart}:${span.dataset.motionSourceEnd}:${span.textContent}`,
						opacity: Number(getComputedStyle(span).opacity)
					}));
					const geometry = [
						...root.querySelectorAll(
							'.agentic-content, .streaming-code-scroll-container, .llampart-agentic-panel .overflow-y-auto'
						)
					].map((port) => {
						const bounds = port.getBoundingClientRect();
						const css = getComputedStyle(port);
						const children = [...port.children].filter(
							(child) => getComputedStyle(child).position !== 'absolute'
						);
						const bottom = Math.max(
							bounds.top,
							...children.map((child) => child.getBoundingClientRect().bottom)
						);
						return {
							bottom,
							frame: bounds.bottom - parseFloat(css.borderBottomWidth || 0),
							scroll: port.scrollHeight > port.clientHeight && /(auto|scroll)/.test(css.overflowY)
						};
					});
					const codeFrames = [
						...root.querySelectorAll('.llampart-agentic-panel .code-block-wrapper')
					].map((code) => {
						const port = code.closest('.llampart-message-panel-scrollport');
						const codeBottom = code.getBoundingClientRect().bottom;
						const portBottom = port.getBoundingClientRect().bottom;
						return {
							codeBottom,
							portBottom,
							// A scrolled child's raw rect is not its painted border.
							// Clip ONLY at the actual reasoning scroll owner, not the
							// outer shell (which would make the assertion tautological).
							paintedBottom: Math.min(codeBottom, portBottom),
							panelBottom: code.closest('.llampart-agentic-panel').getBoundingClientRect().bottom
						};
					});
					globalThis.motionFrames.push({
						now,
						text: root.textContent,
						spans,
						geometry,
						codeFrames
					});
				}
				requestAnimationFrame(frame);
			}
			requestAnimationFrame(frame);
		});
		const call = (method, ...args) =>
			page.evaluate(([method, args]) => motionHarness[method](...args), [method, args]);
		await call('reset', 'hello');
		await page.waitForFunction(() => motionFrames.some((frame) => frame.spans.length));
		await page.waitForTimeout(70);
		await call('update', 'hello\n===\nnew');
		await page.locator('#adaptive-motion-harness h1').waitFor();
		assert(
			(await page.evaluate(() => motionHarness.clocks())).some((clock) => clock.durationMs === 550)
		);
		// Selection through real {@html} replacement, including terminal replacement.
		await page.evaluate(() => {
			const heading = document.querySelector('#adaptive-motion-harness h1');
			const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
			const text = walker.nextNode();
			getSelection().setBaseAndExtent(text, 0, text, 5);
		});
		await call('update', 'hello\n===\nnew **tail**');
		await page.waitForFunction(() =>
			document.querySelector('#adaptive-motion-harness')?.textContent.includes('tail')
		);
		assert.equal(await page.evaluate(() => getSelection().toString()), 'hello');
		await call('update', 'hello\n===\nnew **tail**', false);
		await page.waitForTimeout(40);
		assert.equal(await page.evaluate(() => getSelection().toString()), 'hello');
		assert.equal(await page.locator('#adaptive-motion-harness [data-motion-reveal]').count(), 0);
		const frames = await page.evaluate(() => motionFrames.splice(0));
		const last = new Map();
		let started = false;
		for (const frame of frames) {
			if (frame.text.includes('hello')) started = true;
			if (!started) continue;
			assert(frame.text.includes('hello'), 'no promotion/terminal empty frame');
			for (const span of frame.spans) {
				assert(
					span.opacity + 0.002 >= (last.get(span.key) ?? 0),
					'old text opacity must not rewind'
				);
				last.set(span.key, span.opacity);
			}
			for (const bounds of frame.geometry)
				if (!bounds.scroll)
					assert(bounds.bottom <= bounds.frame + 1, 'natural content must fit every frame');
		}
		for (const size of [10000, 50000, 100000]) {
			const prefix = 'x'.repeat(size);
			await call('reset', prefix, false);
			await page.waitForFunction(
				(n) =>
					document.querySelector('#adaptive-motion-harness')?.textContent.includes('x'.repeat(n)),
				size
			);
			await call('update', prefix + ' new');
			await page.locator('#adaptive-motion-harness [data-motion-reveal]').first().waitFor();
			assert(
				(await page.evaluate(() => motionHarness.clocks())).some(
					(clock) => clock.durationMs === 550
				)
			);
			await call('motion', false);
			await page.waitForTimeout(30);
			assert.equal(await page.locator('#adaptive-motion-harness [data-motion-reveal]').count(), 0);
			await call('motion', true);
		}
		const burst = Array.from({ length: 320 }, (_, i) => `**leaf${i}**`).join(' ');
		await call('reset', burst);
		await page.waitForFunction(() =>
			document.querySelector('#adaptive-motion-harness')?.textContent.includes('leaf319')
		);
		assert((await page.locator('#adaptive-motion-harness [data-motion-reveal]').count()) <= 256);
		await page.waitForTimeout(600);
		await call('update', burst + '\n\n👩‍👩‍👧‍👦 🇵🇱 é new');
		await page.locator('#adaptive-motion-harness [data-motion-reveal]').first().waitFor();
		assert(
			(await page.evaluate(() => motionHarness.clocks())).some((clock) => clock.durationMs === 550)
		);
		await call('reset', '', true, '```js\nline 0\n');
		const local = page.locator('#adaptive-motion-harness .streaming-code-scroll-container');
		await local.waitFor();
		for (let line = 1; line <= 100; line++) {
			await call(
				'update',
				'',
				true,
				'```js\n' + Array.from({ length: line + 1 }, (_, i) => `line ${i}`).join('\n') + '\n'
			);
			await page.waitForTimeout(60);
			const distances = await page
				.locator(
					'#adaptive-motion-harness .streaming-code-scroll-container, #adaptive-motion-harness .llampart-agentic-panel .overflow-y-auto'
				)
				.evaluateAll((nodes) =>
					nodes.map((node) => node.scrollHeight - node.clientHeight - node.scrollTop)
				);
			assert(
				distances.every((distance) => distance <= 1),
				'reasoning/code follow cannot lag behind a visible line'
			);
		}
		const reasoningFrames = await page.evaluate(() => motionFrames.splice(0));
		await writeFile(
			`${artifacts}/${name}-reasoning-code-frames.json`,
			JSON.stringify(
				reasoningFrames.map(({ now, geometry, codeFrames }) => ({ now, geometry, codeFrames })),
				null,
				2
			)
		);
		for (const frame of reasoningFrames)
			for (const bounds of frame.codeFrames)
				assert(
					bounds.paintedBottom <= bounds.panelBottom + 1 &&
						bounds.portBottom <= bounds.panelBottom + 1,
					'painted code border/owned scrollport may not cross reasoning frame during follow'
				);
		await page.screenshot({ path: `${artifacts}/${name}-F03-streaming-reasoning-code.png` });
		await local.scrollIntoViewIfNeeded();
		const rect = await local.boundingBox();
		await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
		await page.mouse.wheel(0, -180);
		await page.waitForTimeout(100);
		const scrolledUp = await local.evaluate((node) => node.scrollTop);
		await call(
			'update',
			'',
			true,
			'```js\n' + Array.from({ length: 110 }, (_, i) => `line ${i}`).join('\n') + '\n'
		);
		await page.waitForTimeout(100);
		assert(
			(await local.evaluate((node) => node.scrollTop)) <= scrolledUp + 1,
			'manual scroll-up must suspend local follow'
		);
		await local.evaluate((node) => {
			node.scrollTop = node.scrollHeight;
			node.dispatchEvent(new Event('scroll'));
		});
		await call(
			'update',
			'',
			true,
			'```js\n' + Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n') + '\n'
		);
		await page.waitForTimeout(100);
		assert(
			(await local.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop)) <= 1,
			'follow resumes only at bottom'
		);
		await page
			.locator('#adaptive-motion-harness .llampart-agentic-panel [data-collapsible-trigger]')
			.first()
			.count()
			.then(async (count) => {
				if (count) {
					await page
						.locator('#adaptive-motion-harness .llampart-agentic-panel [data-collapsible-trigger]')
						.first()
						.click();
					await page.screenshot({ path: `${artifacts}/${name}-F03-reasoning-closed.png` });
				}
			});
		await call('dialog', true);
		await page.getByRole('dialog').waitFor();
		await page.getByLabel('Motion portal input').focus();
		await call('motion', false);
		assert.equal(await page.getByRole('dialog').count(), 1);
		assert.equal(
			await page
				.getByLabel('Motion portal input')
				.evaluate((node) => node === document.activeElement),
			true
		);
		await page.keyboard.press('Escape');
		await page.getByRole('dialog').waitFor({ state: 'detached' });
		await call('motion', true);
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await page.waitForFunction(() => document.documentElement.dataset.llampartMotion === 'off');
		await page.emulateMedia({ reducedMotion: 'no-preference' });
		await page.waitForFunction(() => document.documentElement.dataset.llampartMotion === 'on');
		await page.evaluate(() => {
			globalThis.sampleMotion = false;
		});
		assert.deepEqual(errors, []);
		console.log(
			`${name}: adaptive renderer/frames/selection/geometry/local follow/portal/reduced-motion assertions passed`
		);
		await context.close();
	} finally {
		await browser.close();
	}
}
