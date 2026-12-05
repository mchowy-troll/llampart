/**
 * No installs/builds. Uses an existing Vite server and Playwright module.
 * LLAMPART_PLAYWRIGHT_MODULE=/path/index.mjs LLAMPART_CHROMIUM=/usr/bin/chromium \
 * LLAMPART_BROWSER=chromium node tests/browser/repair-cycle.mjs
 * LLAMPART_BASELINE=1 runs the exit/OFF reproducer before the repair.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
const engines = await import(process.env.LLAMPART_PLAYWRIGHT_MODULE);
const artifacts = process.env.LLAMPART_ARTIFACTS ?? '/tmp/opencode/llampart-repair';
await mkdir(artifacts, { recursive: true });
for (const name of (process.env.LLAMPART_BROWSER ?? 'both') === 'both'
	? ['chromium', 'firefox']
	: [process.env.LLAMPART_BROWSER]) {
	const browser = await engines[name].launch({
		headless: true,
		...(process.env[name === 'chromium' ? 'LLAMPART_CHROMIUM' : 'LLAMPART_FIREFOX']
			? {
					executablePath:
						process.env[name === 'chromium' ? 'LLAMPART_CHROMIUM' : 'LLAMPART_FIREFOX']
				}
			: {}),
		...(name === 'chromium' ? { args: ['--no-sandbox'] } : {})
	});
	try {
		const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
		await context.addInitScript(() => {
			localStorage.setItem('llama-webui-migration-v2-done', '1');
			localStorage.setItem('Llampart.aboutDismissedVersion', '2.2.0');
			if (!localStorage.getItem('LlamaCppWebui.config'))
				localStorage.setItem(
					'LlamaCppWebui.config',
					JSON.stringify({
						apiProvider: 'openai-compatible',
						openAiCompatibleBaseUrl: 'http://synthetic.invalid',
						serverBaseUrl: 'http://synthetic.invalid',
						theme: 'frosted-glass',
						interfaceLanguage: 'en',
						keepStatsVisible: true,
						showComposerStats: true,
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
		page.on('pageerror', (error) => errors.push(error.stack));
		await page.goto(process.env.LLAMPART_TEST_URL ?? 'http://127.0.0.1:40138');
		await page.locator('textarea').first().waitFor();
		const exit = await page.evaluate(async () => {
			const { contentEntrance } = await import('/src/lib/motion/content-entrance.ts');
			const listeners = new Set();
			let enabled = true;
			const policy = {
				get enabled() {
					return enabled;
				},
				allows: () => enabled,
				subscribe(fn) {
					listeners.add(fn);
					return () => listeners.delete(fn);
				}
			};
			const node = document.createElement('div');
			node.textContent = 'Exit lifecycle probe';
			node.style.cssText = 'position:fixed;top:50px;left:50px';
			document.body.append(node);
			const action = contentEntrance(node, {
				policy,
				identity: 'out',
				ready: true,
				kind: 'dialog',
				direction: 'out',
				duration: 80
			});
			await Promise.all(node.getAnimations().map((animation) => animation.finished));
			const before = getComputedStyle(node).opacity;
			enabled = false;
			for (const fn of listeners) fn();
			await new Promise(requestAnimationFrame);
			const off = getComputedStyle(node).opacity;
			action.destroy();
			await new Promise(requestAnimationFrame);
			const destroyed = getComputedStyle(node).opacity;
			node.remove();
			return { before, off, destroyed };
		});
		await page.screenshot({
			path: `${artifacts}/${name}-${process.env.LLAMPART_BASELINE ? 'before' : 'after'}-composer.png`
		});
		await writeFile(
			`${artifacts}/${name}-exit-${process.env.LLAMPART_BASELINE ? 'before' : 'after'}.json`,
			JSON.stringify(exit, null, 2)
		);
		assert.equal(Number(exit.before), 0);
		assert.equal(Number(exit.off), 0, 'exit may not rebound on Motion OFF');
		assert.equal(Number(exit.destroyed), 0, 'exit must stay zero until DOM detach');
		await page.evaluate(async () => {
			const { mountHarness } = await import('/tests/browser/mount-harness.ts');
			globalThis.motionHarness = mountHarness();
			motionHarness.reset('hello');
		});
		const call = (method, ...args) =>
			page.evaluate(([method, args]) => motionHarness[method](...args), [method, args]);
		const fixture = (method, ...args) =>
			page.evaluate(
				async ([method, args]) =>
					(await import('/tests/browser/repair-fixture.ts'))[method](...args),
				[method, args]
			);
		await call('repairs');
		await fixture('seed');
		const contextValue = page.locator('#repair-stats .chat-processing-info-context-value');
		await contextValue.filter({ hasText: '130' }).waitFor();
		await fixture('next');
		assert.match(await contextValue.innerText(), /130/);
		await fixture('measure', { predicted_per_second: 10 });
		assert.match(await contextValue.innerText(), /130/);
		await fixture('measure', {
			context_total: 8192,
			prompt_n: 200,
			predicted_n: 30,
			prompt_per_second: 456
		});
		await page.waitForFunction(() =>
			document
				.querySelector('#repair-stats .chat-processing-info-context-value')
				?.textContent.includes('230')
		);
		await fixture('measure', { context_total: 0, prompt_n: 0, predicted_n: 0 });
		await fixture('stop');
		assert.match(await contextValue.innerText(), /230/);
		await fixture('model', 'Other-model');
		await page.waitForFunction(
			() =>
				document
					.querySelector('#repair-stats .chat-processing-info-context-value')
					?.textContent.trim() === '—'
		);
		await fixture('model', 'Synthetic');
		await fixture('branch', 'a');
		assert.match(await contextValue.innerText(), /130/);
		await fixture('branch', 'b');
		assert.match(await contextValue.innerText(), /230/);
		// Real navigation destroys JS memory; reload reads the same IndexedDB.
		await page.reload();
		await page.locator('textarea').first().waitFor();
		await page.evaluate(async () => {
			globalThis.motionHarness = (await import('/tests/browser/mount-harness.ts')).mountHarness();
			motionHarness.repairs();
			await (await import('/tests/browser/repair-fixture.ts')).load();
		});
		await contextValue.filter({ hasText: '230' }).waitFor();
		assert.match(await page.locator('#repair-stats').innerText(), /456\.0 t\/s/);
		await fixture('visibility', false);
		await fixture('next');
		assert.match(await contextValue.innerText(), /230/);
		await fixture('visibility', false, false);
		await page.waitForFunction(
			() => !document.querySelector('#repair-stats .chat-processing-info-frame')
		);
		await fixture('visibility', true, true);
		await fixture('stop');
		await contextValue.waitFor();
		console.log(
			`${name}: F01 mounted hook/2 responses/sparse terminal/Stop/branch/model/visibility/IndexedDB reload PASS`
		);

		// Natural values may grow across digit boundaries. Test group anchors,
		// not fixed positions of every glyph/icon inside center/right groups.
		const boxes = () =>
			page.evaluate(() => {
				const groups = [...document.querySelectorAll('#repair-stats .chat-processing-info-item')];
				const footer = document.querySelector('#repair-footer .llampart-chat-message-statistics');
				return [
					...groups.map((node, i) => {
						const r = node.getBoundingClientRect();
						return { x: i === 0 ? r.x : i === 1 ? r.x + r.width / 2 : r.right, y: r.y };
					}),
					{ x: footer.getBoundingClientRect().x, y: footer.getBoundingClientRect().y }
				];
			});
		const geometry = [];
		for (const width of [1440, 1100, 800]) {
			await page.setViewportSize({ width, height: 1000 });
			for (const locale of ['en', 'pl', 'de']) {
				await call('locale', locale);
				await page.waitForTimeout(50);
				let initial;
				for (const [rate, count, time] of [
					[49.9, 9, 999],
					[50, 1000, 1000],
					[100, 10000, 100000]
				]) {
					await call('statistics', rate, count, time);
					await fixture('measure', {
						prompt_per_second: rate,
						predicted_per_second: rate,
						prompt_n: 100,
						predicted_n: Math.round(rate),
						context_total: 8192
					});
					await page.waitForTimeout(40);
					const current = await boxes();
					if (initial)
						current.forEach((box, i) =>
							assert(Math.abs(box.x - initial[i].x) <= 1, `${locale}/${width} metric ${i} moved`)
						);
					else initial = current;
					geometry.push({ width, locale, rate, boxes: current });
					const rows = await page
						.locator('#repair-stats .chat-processing-info-item')
						.evaluateAll((nodes) =>
							nodes.map((node) =>
								[...node.children].map((child) => {
									const rect = child.getBoundingClientRect();
									return rect.y + rect.height / 2;
								})
							)
						);
					for (const centers of rows)
						assert(
							Math.max(...centers) - Math.min(...centers) <= 1,
							'icon/name/separator/value must stay on one row'
						);
				}
			}
		}
		await writeFile(`${artifacts}/${name}-statistics.json`, JSON.stringify(geometry, null, 2));
		await page.setViewportSize({ width: 1440, height: 1000 });
		await call('locale', 'pl');
		const compact = await page
			.locator('#repair-footer .llampart-chat-message-statistics')
			.boundingBox();
		assert(
			compact.width < 500,
			'footer statistics stay a compact left group, not stretched tracks'
		);
		await page.screenshot({ path: `${artifacts}/${name}-F02-F03-statistics-panels.png` });
		await page
			.locator('#repair-stats .chat-processing-info-frame')
			.screenshot({ path: `${artifacts}/${name}-F02-compact-bar.png` });
		await page
			.locator('#repair-footer .llampart-chat-message-statistics')
			.screenshot({ path: `${artifacts}/${name}-F02-compact-footer.png` });
		console.log(
			`${name}: F02/F06 left/center/right anchors and natural compact footer EN/PL/DE, 800/1100/1440 PASS`
		);
		const materials = [];
		for (const tone of ['light', 'dark']) {
			await page.evaluate((tone) => {
				document.querySelector('#adaptive-motion-harness').style.visibility = 'hidden';
				document.documentElement.style.setProperty(
					'--llampart-theme-wallpaper',
					`repeating-linear-gradient(45deg, ${tone === 'dark' ? '#000 0 30px,#333' : '#fff 0 30px,#e6a000'} 30px 60px)`
				);
			}, tone);
			// Controlled BEFORE comparison uses the previous runtime-resolved glass;
			// no production setting or message material is changed.
			for (const phase of ['before', 'after']) {
				await page.evaluate((phase) => {
					if (phase === 'before')
						document.documentElement.style.setProperty(
							'--llampart-frosted-composer-background',
							'var(--llampart-glass-white-340, rgb(255 255 255 / 0.34))'
						);
					else
						document.documentElement.style.removeProperty('--llampart-frosted-composer-background');
				}, phase);
				const material = await page
					.locator('.llampart-chat-input-frame')
					.first()
					.evaluate((node) => {
						const css = getComputedStyle(node);
						return {
							background: css.backgroundColor,
							filter: css.backdropFilter,
							color: css.color,
							opacity: css.opacity,
							transform: css.transform
						};
					});
				assert.equal(material.opacity, '1');
				assert.equal(material.transform, 'none');
				assert.notEqual(material.filter, 'none');
				materials.push({ tone, phase, ...material });
				await page.screenshot({ path: `${artifacts}/${name}-F04-${tone}-${phase}.png` });
			}
		}
		await page.evaluate(() => {
			document.querySelector('#adaptive-motion-harness').style.visibility = '';
			document.documentElement.style.removeProperty('--llampart-theme-wallpaper');
		});
		await writeFile(
			`${artifacts}/${name}-composer-materials.json`,
			JSON.stringify(materials, null, 2)
		);
		for (const tone of ['light', 'dark']) {
			const [before, after] = materials.filter((item) => item.tone === tone);
			assert.notEqual(
				before.background,
				after.background,
				'real material must consume the composer-specific token'
			);
			assert.equal(before.filter, after.filter);
		}
		console.log(
			`${name}: F04 real composer material changes, backdrop/opacity/transform and light/dark wallpaper comparison PASS (owner visual approval pending)`
		);

		const drag = await page.locator('#repair-drag').boundingBox();
		await page.mouse.move(drag.x + 200, drag.y + 20);
		await page.mouse.down();
		await page.mouse.move(drag.x + 180, drag.y + 20);
		assert.equal(
			await page.locator('#repair-selection').evaluate((node) => getComputedStyle(node).userSelect),
			'none'
		);
		await page.mouse.move(1100, drag.y + 30);
		await page.mouse.up();
		assert.notEqual(
			await page.locator('#repair-selection').evaluate((node) => getComputedStyle(node).userSelect),
			'none'
		);
		await page.locator('#repair-selection').evaluate((node) => {
			const range = document.createRange();
			range.selectNodeContents(node);
			getSelection().removeAllRanges();
			getSelection().addRange(range);
		});
		assert.match(await page.evaluate(() => getSelection().toString()), /native selection/);
		console.log(`${name}: F05 drag across main view/cleanup/native selection PASS`);

		const dialogFrames = [];
		for (const [kind, close] of [
			['dialog', 'escape'],
			['dialog', 'button'],
			['dialog', 'overlay'],
			['dialog', 'rapid'],
			['alert', 'escape'],
			['alert', 'button'],
			['settings', 'escape'],
			['settings', 'close'],
			['about', 'escape'],
			['about', 'close'],
			['dialog', 'off'],
			['dialog', 'reduced']
		]) {
			await call('motion', true);
			await call(kind, true);
			const selector =
				kind === 'alert' ? '[data-slot="alert-dialog-content"]' : '[data-slot="dialog-content"]';
			await page.locator(selector).waitFor();
			if (close !== 'rapid') await page.waitForTimeout(220);
			await page.evaluate((selector) => {
				const root = document.querySelector(selector);
				const nodes = [...new Set([root, ...root.querySelectorAll('[data-motion-surface]')])];
				globalThis.exitFrames = [];
				let running = true;
				const sample = (source) => {
					exitFrames.push({
						source,
						time: performance.now(),
						state: root.dataset.state,
						connected: root.isConnected,
						values: nodes.map((node) => ({
							opacity: Number(getComputedStyle(node).opacity),
							parents: (() => {
								const p = [];
								for (
									let parent = node.parentElement;
									parent && parent !== root.parentElement;
									parent = parent.parentElement
								)
									p.push(Number(getComputedStyle(parent).opacity));
								return p;
							})()
						}))
					});
				};
				const frame = () => {
					sample('raf');
					if (running && root.isConnected) requestAnimationFrame(frame);
				};
				root.addEventListener('animationend', () => {
					sample('animationend');
					queueMicrotask(() => sample('after-animationend'));
				});
				const observer = new MutationObserver(() => sample('state'));
				observer.observe(root, { attributes: true, attributeFilter: ['data-state'] });
				globalThis.endExitSampling = () => {
					running = false;
					observer.disconnect();
				};
				requestAnimationFrame(frame);
			}, selector);
			if (['escape', 'rapid', 'off', 'reduced'].includes(close))
				await page.keyboard.press('Escape');
			else if (close === 'button')
				await page
					.getByRole('button', {
						name: kind === 'alert' ? 'Cancel repair alert' : 'Close harness dialog'
					})
					.click();
			else if (close === 'overlay')
				await page.locator('[data-slot="dialog-overlay"]').click({ position: { x: 8, y: 8 } });
			else await page.locator(selector).getByRole('button').last().click();
			if (close === 'off') await call('motion', false);
			if (close === 'reduced') await page.emulateMedia({ reducedMotion: 'reduce' });
			if (kind === 'dialog' && close === 'button') {
				await page.waitForTimeout(50);
				await page.screenshot({ path: `${artifacts}/${name}-F07-exit-frame.png` });
			}
			await page.locator(selector).waitFor({ state: 'detached' });
			const frames = await page.evaluate(() => {
				endExitSampling();
				return exitFrames;
			});
			const closed = frames.filter((frame) => frame.state === 'closed' && frame.connected);
			assert(
				closed.length > 0 || ['off', 'reduced'].includes(close),
				`${kind}/${close}: must sample closed frames`
			);
			for (let i = 1; i < closed.length; i++)
				closed[i].values.forEach((value, j) =>
					assert(
						value.opacity <= closed[i - 1].values[j].opacity + 0.005,
						`${kind}/${close}: exit opacity rebounded`
					)
				);
			dialogFrames.push({ kind, close, frames });
			if (kind === 'about') await call('about', false);
			await page.emulateMedia({ reducedMotion: 'no-preference' });
		}
		await writeFile(
			`${artifacts}/${name}-dialog-frames.json`,
			JSON.stringify(dialogFrames, null, 2)
		);
		console.log(`${name}: F07 dialog/alert/settings/about per-frame exits PASS`);
		await call('motion', true);
		await page.evaluate(() => {
			globalThis.entranceKeyframes = [];
			globalThis.originalAnimate = Element.prototype.animate;
			Element.prototype.animate = function (frames, timing) {
				if (this.closest('#adaptive-motion-harness'))
					entranceKeyframes.push({
						kind: this.dataset.motionSurface,
						className: this.getAttribute('class'),
						frames,
						timing
					});
				return originalAnimate.call(this, frames, timing);
			};
		});
		await call('chartReady');
		try {
			await page.locator('#adaptive-motion-harness .chart-plot svg').first().waitFor();
		} catch (error) {
			await page.screenshot({ path: `${artifacts}/${name}-chart-failure.png` });
			console.log(
				'CHART DIAGNOSTICS',
				await page.locator('#adaptive-motion-harness').innerText(),
				errors
			);
			throw error;
		}
		const chartMotion = await page
			.locator('#adaptive-motion-harness .chart-plot')
			.evaluate((node) => ({
				projection: node.dataset.motionProjection,
				margin: getComputedStyle(node).margin,
				// Filled motion may already have settled; opt-in is also regression-tested
				// at the action's keyframe boundary in motion-actions.test.ts.
				surface: node.dataset.motionSurface
			}));
		assert.equal(chartMotion.projection, 'surface');
		assert.equal(chartMotion.surface, 'chart');
		assert(parseFloat(chartMotion.margin) >= 4);
		const entrances = await page.evaluate(() => entranceKeyframes);
		const moved = entrances.find((item) => item.kind === 'chart');
		assert(
			moved?.frames.some((frame) => frame.transform === 'translateY(4px)'),
			'actual ready chart must opt into move'
		);
		await page.locator('#adaptive-motion-harness .chart-plot').scrollIntoViewIfNeeded();
		await page.screenshot({ path: `${artifacts}/${name}-F08-chart.png` });
		await call('chartReady', false);
		await call('chartReady', true);
		await page.locator('#adaptive-motion-harness .chart-plot svg').first().waitFor();
		assert.equal(
			await page.evaluate(() => entranceKeyframes.filter((item) => item.kind === 'chart').length),
			1,
			'same receipt cannot replay on remount'
		);
		await call('reset', '| head | cells |\n|---|---|\n| alpha | beta |', false);
		await page.locator('#adaptive-motion-harness table').waitFor();
		const allEntrances = await page.evaluate(() => {
			Element.prototype.animate = originalAnimate;
			return entranceKeyframes;
		});
		const table = allEntrances.find((item) => item.kind === 'table');
		assert(
			table && table.frames.every((frame) => !frame.transform),
			'tight table must remain fade-only'
		);
		await writeFile(
			`${artifacts}/${name}-content-motion.json`,
			JSON.stringify({ chartMotion, allEntrances }, null, 2)
		);
		assert.deepEqual(errors, []);
		console.log(
			`${name}: F08 safe ready chart fade+move/table fade-only/no duplicate entrance PASS`
		);
		await context.close();
	} finally {
		await browser.close();
	}
}
