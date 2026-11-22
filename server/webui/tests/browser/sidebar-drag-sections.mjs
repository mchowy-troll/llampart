/** Actual sidebar, settings and IndexedDB in disposable contexts; HTTP is mocked.
 * Use existing LLAMPART_PLAYWRIGHT_MODULE, optionally LLAMPART_TEST_URL / ARTIFACTS.
 * Runs installed Chromium and Playwright Firefox, never a user's browser profile. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';

const engines = await import(process.env.LLAMPART_PLAYWRIGHT_MODULE);
const base = process.env.LLAMPART_TEST_URL || 'http://127.0.0.1:40138';
const out = process.env.LLAMPART_TEST_ARTIFACTS || '/tmp/opencode/llampart-sidebar';
await mkdir(out, { recursive: true });
const results = [];

for (const engine of ['chromium', 'firefox']) {
	const browser = await engines[engine].launch(
		engine === 'chromium'
			? {
					executablePath: process.env.LLAMPART_CHROMIUM || '/usr/bin/chromium',
					args: ['--no-sandbox'],
					headless: true
				}
			: {
					headless: true,
					firefoxUserPrefs: { 'gfx.webrender.all': true, 'gfx.webrender.software': true }
				}
	);
	try {
		// Some installed Firefox screenshot renderers omit backdrop-filter even
		// on a minimal unrelated page. Distinguish that platform limitation from
		// a regression in the application's ancestor/compositing path.
		const probe = await browser.newPage();
		await probe.setContent(
			'<body style="margin:0;background:repeating-linear-gradient(#000 0 4px,#fff 4px 8px)"><div style="width:300px;height:300px;backdrop-filter:blur(18px)"></div>'
		);
		const probeBlur = await probe.screenshot();
		await probe.locator('div').evaluate((n) => (n.style.backdropFilter = 'none'));
		const paintsBlur = !probeBlur.equals(await probe.screenshot());
		await probe.close();
		results.push(
			`${engine}: primitive screenshot backdrop-filter renderer ${paintsBlur ? 'available' : 'UNAVAILABLE (CSS/ancestor/hidden-state checks still required)'}`
		);
		const context = await browser.newContext({
			viewport: { width: 1920, height: 1080 },
			screen: { width: 3840, height: 2160 },
			acceptDownloads: true
		});
		const page = await context.newPage();
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		await context.addInitScript(() => {
			if (localStorage.getItem('LlamaCppWebui.config')) return;
			localStorage.setItem('llama-webui-migration-v2-done', '1');
			localStorage.setItem('Llampart.aboutDismissedVersion', '2.1.0');
			localStorage.setItem(
				'LlamaCppWebui.config',
				JSON.stringify({
					apiProvider: 'openai-compatible',
					openAiCompatibleBaseUrl: 'http://synthetic.invalid',
					alwaysShowSidebarOnDesktop: true,
					compactSidebar: false,
					interfaceLanguage: 'en',
					preEncodeConversation: false,
					titleGenerationUseLLM: false,
					askForTitleConfirmation: false
				})
			);
		});
		await context.route('**/*', (route) => {
			const url = new URL(route.request().url());
			if (url.origin !== new URL(base).origin) return route.abort();
			if (!url.pathname.startsWith('/__llampart/api/')) return route.continue();
			return route.fulfill({
				json: url.pathname.endsWith('/models')
					? { object: 'list', data: [{ id: 'synthetic-model' }] }
					: {}
			});
		});
		await page.addLocatorHandler(page.locator('.llampart-about-dialog-content'), async (dialog) => {
			await dialog.locator('#about-llampart-do-not-show-again').check();
			await dialog.getByRole('button', { name: 'OK', exact: true }).click();
		});
		await page.goto(base);
		await page.locator('textarea').waitFor();
		const ids = await page.evaluate(async () => {
			const { DatabaseService: db } = await import('/src/lib/services/database.service.ts');
			const { conversationsStore: store } = await import('/src/lib/stores/conversations.svelte.ts');
			const records = [];
			for (let index = 0; index < 12; index++) {
				const item = await db.createConversation(`Sidebar synthetic ${index}`);
				const root = await db.createRootMessage(item.id);
				await db.createMessageBranch(
					{
						convId: item.id,
						type: 'text',
						role: 'user',
						content: 'Synthetic message',
						timestamp: 1,
						toolCalls: '',
						children: []
					},
					root
				);
				records.push(item);
			}
			await db.updateConversation(records[1].id, { forkedFromConversationId: records[0].id });
			await db.updateConversation(records[2].id, { forkedFromConversationId: records[1].id });
			await db.updateConversation(records[3].id, { forkedFromConversationId: 'missing-parent' });
			await store.loadConversations();
			globalThis.sidebarTestWrites = [];
			addEventListener('pointerdown', (event) => {
				globalThis.sidebarTestPointerId = event.pointerId;
			});
			const { settingsStore } = await import('/src/lib/stores/settings.svelte.ts');
			const update = settingsStore.updateConfig.bind(settingsStore);
			settingsStore.updateConfig = (key, value) => {
				sidebarTestWrites.push({ key, value });
				return update(key, value);
			};
			return records.map((item) => item.id);
		});
		const frame = page.locator('.llampart-sidebar-conversations-frame');
		const cards = page.locator('[data-conversation-selection-id]');
		const labels = page.locator('.llampart-conversation-section-label');
		const state = () =>
			page.evaluate(() => ({
				compact: JSON.parse(localStorage.getItem('LlamaCppWebui.config')).compactSidebar,
				open: document.querySelector('[data-slot="sidebar"]').dataset.state === 'expanded',
				columns: getComputedStyle(
					document.querySelector('.llampart-conversation-grid-menu')
				).gridTemplateColumns.split(' ').length,
				width: document
					.querySelector('.llampart-sidebar-conversations-frame')
					.getBoundingClientRect().width,
				overflow: document.documentElement.scrollWidth > innerWidth
			}));
		const settle = () => page.waitForTimeout(240);
		const set = async (patch) => {
			await page.evaluate(
				async (patch) =>
					(await import('/src/lib/stores/settings.svelte.ts')).settingsStore.updateMultipleConfig(
						patch
					),
				patch
			);
			await settle();
		};
		const pin = async (targets, pinned) => {
			await page.evaluate(
				async ({ targets, pinned }) =>
					(
						await import('/src/lib/stores/conversations.svelte.ts')
					).conversationsStore.setConversationsPinned(targets, pinned),
				{ targets, pinned }
			);
			await settle();
		};
		const drag = async (delta, ending = 'pointerup', sample = false) => {
			if (sample)
				await page.evaluate(() => {
					globalThis.sidebarGeometrySamples = [];
					globalThis.sidebarGeometrySampling = true;
					const record = () => {
						const root = document.querySelector('[data-sidebar-columns-animating]');
						if (root)
							sidebarGeometrySamples.push({
								frame: root
									.querySelector('.llampart-sidebar-conversations-frame')
									.getBoundingClientRect().width,
								timing: root
									.querySelector('.llampart-sidebar-conversations-frame')
									.getAnimations()
									.map((a) => a.effect.getTiming()),
								cards: [...root.querySelectorAll('[data-conversation-selection-id]')].map((n) => {
									const r = n.getBoundingClientRect(),
										css = getComputedStyle(n);
									return {
										id: n.dataset.conversationSelectionId,
										width: r.width,
										height: r.height,
										x: r.x,
										y: r.y,
										radius: css.borderRadius,
										transform: css.transform
									};
								})
							});
						if (sidebarGeometrySampling) requestAnimationFrame(record);
					};
					requestAnimationFrame(record);
				});
			const box = await frame.boundingBox();
			const x = box.x + box.width - 6,
				y = box.y + 8;
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x + delta, y, { steps: 8 });
			if (ending === 'pointerup') await page.mouse.up();
			else {
				await page.evaluate((ending) => {
					if (ending === 'blur') window.dispatchEvent(new Event('blur'));
					else
						document
							.querySelector('.llampart-sidebar-conversations-frame')
							.parentElement.dispatchEvent(
								new PointerEvent(ending, { pointerId: sidebarTestPointerId, bubbles: true })
							);
				}, ending);
				await page.mouse.move(x - 150, y);
				await page.mouse.up();
			}
			await settle();
			if (sample) {
				const samples = await page.evaluate(() => {
					sidebarGeometrySampling = false;
					return sidebarGeometrySamples;
				});
				assert.ok(
					samples.length >= 2,
					`${engine}: sample the column animation ${JSON.stringify(await state())}`
				);
				assert.ok(
					Math.max(...samples.map((s) => s.frame)) - Math.min(...samples.map((s) => s.frame)) > 10
				);
				for (let index = 0; index < samples[0].cards.length; index++) {
					const values = samples.map((s) => s.cards[index]);
					assert.ok(
						Math.max(...values.map((c) => c.width)) - Math.min(...values.map((c) => c.width)) < 0.1,
						`${engine}: no card width interpolation`
					);
					assert.equal(new Set(values.map((c) => c.height)).size, 1);
					assert.equal(new Set(values.map((c) => c.radius)).size, 1);
					assert.ok(values.every((c) => c.transform === 'none'));
				}
				assert.ok(samples[0].timing.some((t) => t.duration === 225 && t.easing === 'ease-out'));
				await writeFile(`${out}/${engine}-geometry-${delta}.json`, JSON.stringify(samples));
			}
		};
		const reopen = async () => {
			await page.locator('[data-sidebar="trigger"]').click();
			await settle();
		};
		const assertOrder = async () => {
			const actual = await cards.evaluateAll((nodes) =>
				nodes.map((n) => n.dataset.conversationSelectionId)
			);
			const expected = await page.evaluate(async () => {
				const { buildConversationTree, conversationsStore } =
					await import('/src/lib/stores/conversations.svelte.ts');
				const { projectConversationSections } =
					await import('/src/lib/utils/conversation-sections.ts');
				return projectConversationSections(
					buildConversationTree(conversationsStore.conversations)
				).flatMap((s) => s.items.map((i) => i.conversation.id));
			});
			assert.deepEqual(actual, expected);
			assert.equal(new Set(actual).size, ids.length);
			return actual;
		};
		const assertPaintedBlur = async (mode) => {
			// A known high-frequency backdrop distinguishes a painted blur from
			// merely having a non-'none' computed style, without image dependencies.
			await page.evaluate(() => {
				const backdrop = document.createElement('div');
				backdrop.id = 'sidebar-test-backdrop';
				backdrop.style.cssText =
					'position:fixed;inset:0;z-index:9;pointer-events:none;background:repeating-linear-gradient(#000 0 4px,#fff 4px 8px)';
				document.body.appendChild(backdrop);
			});
			const box = await frame.boundingBox();
			const clip = { x: box.x + 4, y: box.y + 100, width: 6, height: 240 };
			await settle();
			const blurred = await page.screenshot({ path: `${out}/${engine}-${mode}-blur.png`, clip });
			await frame.evaluate((n) => n.style.setProperty('backdrop-filter', 'none', 'important'));
			await settle();
			const sharp = await page.screenshot({ path: `${out}/${engine}-${mode}-no-blur.png`, clip });
			await frame.evaluate((n) => n.style.removeProperty('backdrop-filter'));
			await page.evaluate(() => document.querySelector('#sidebar-test-backdrop').remove());
			await settle();
			if (paintsBlur)
				assert.notDeepEqual(
					blurred,
					sharp,
					`${engine}/${mode}: backdrop-filter must actually affect pixels`
				);
		};

		assert.equal(await labels.count(), 0);
		await page.evaluate(async () => {
			const { DatabaseService: db } = await import('/src/lib/services/database.service.ts');
			const update = db.updateConversationPinned.bind(db);
			let release;
			const gate = new Promise((resolve) => {
				release = resolve;
			});
			globalThis.sidebarReleasePin = release;
			db.updateConversationPinned = async (id, pinned) => {
				await gate;
				db.updateConversationPinned = update;
				return update(id, pinned);
			};
		});
		await cards
			.filter({ hasText: 'Sidebar synthetic 0' })
			.locator('.conversation-pin-button')
			.click();
		assert.equal(
			await labels.count(),
			0,
			'publish sections only after successful store persistence'
		);
		await page.evaluate(() => sidebarReleasePin());
		await labels.first().waitFor();
		assert.deepEqual(await labels.allTextContents(), ['Pinned', 'Other']);
		await pin([ids[0]], false);
		assert.equal(await labels.count(), 0);
		await pin(ids, true);
		assert.deepEqual(await labels.allTextContents(), ['Pinned']);
		await pin(ids, false);
		await pin([ids[0], ids[2]], true);
		const order = await assertOrder();

		await page.getByRole('button', { name: 'Search', exact: true }).click();
		const search = page.getByPlaceholder('Search conversations...');
		await search.fill('no-such-synthetic');
		await page.getByText('No results found', { exact: true }).waitFor();
		assert.equal(await labels.count(), 0);
		await search.fill('Sidebar synthetic 2');
		await page.getByText('Search results', { exact: true }).waitFor();
		assert.equal(await cards.count(), 1);
		assert.deepEqual(await labels.allTextContents(), ['Pinned']);
		await search.press('Escape');
		await assertOrder();

		await page.locator('button[aria-label="Select conversations"]').click();
		await cards.nth(0).click();
		await cards.nth(2).click({ modifiers: ['Shift'] });
		assert.deepEqual(
			await page
				.locator('.conversation-item-selected')
				.evaluateAll((nodes) => nodes.map((n) => n.dataset.conversationSelectionId)),
			order.slice(0, 3)
		);
		const [download] = await Promise.all([
			page.waitForEvent('download'),
			page.locator('button[aria-label="Export selected"]').click()
		]);
		assert.ok(download.suggestedFilename().endsWith('.json'));
		const previous = await state();
		await drag(-150);
		assert.equal((await state()).compact, previous.compact);
		assert.equal((await state()).open, true);
		await page.locator('button[aria-label="Clear selection"]').click();
		await page.locator('button[aria-label="Select all visible"]').click();
		assert.equal(await page.locator('.conversation-item-selected').count(), ids.length);
		await page.locator('button[aria-label="Clear selection"]').click();
		const heading = await labels.first().boundingBox(),
			firstCard = await cards.first().boundingBox();
		await page.mouse.move(heading.x + 2, heading.y + 2);
		await page.mouse.down();
		await page.mouse.move(firstCard.x + firstCard.width - 2, firstCard.y + firstCard.height - 2, {
			steps: 8
		});
		await page.mouse.up();
		assert.ok((await page.locator('.conversation-item-selected').count()) > 0);
		await page.locator('.llampart-sidebar-selection-close').click();
		await cards.first().click();
		await page.waitForFunction((id) => location.hash.includes(id), order[0]);
		assert.equal((await state()).compact, false);
		const cardBox = await cards.first().boundingBox();
		await page.mouse.move(cardBox.x + cardBox.width - 8, cardBox.y + 40);
		await page.mouse.down();
		await page.mouse.move(cardBox.x + 30, cardBox.y + 40, { steps: 8 });
		await page.mouse.up();
		await page.keyboard.press('Escape');
		await page.evaluate(() => getSelection()?.removeAllRanges());
		assert.equal((await state()).compact, false);
		assert.equal((await state()).open, true);
		results.push(
			`${engine}: sections, mixed/orphan forks, pin commit gate, first/last/all pins, search, Shift/marquee/select-all, export, card click/drag PASS`
		);

		// This HEAD registers only Frosted Glass. Do not invent removed themes.
		for (const theme of ['frosted-glass']) {
			await set({ theme, compactSidebar: false });
			assert.equal((await state()).columns, 2);
			await assertPaintedBlur('wide');
			await page.screenshot({ path: `${out}/${engine}-${theme}-wide.png` });
			await drag(-71);
			assert.equal((await state()).compact, false);
			await page.evaluate(() => {
				sidebarTestWrites = [];
			});
			await drag(-72, 'pointerup', true);
			assert.equal((await state()).compact, true);
			assert.equal((await state()).columns, 1);
			await assertPaintedBlur('compact');
			await page.screenshot({ path: `${out}/${engine}-${theme}-compact.png` });
			const viewport = frame.locator('[data-slot="scroll-area-viewport"]');
			const scrollBox = await viewport.boundingBox();
			await page.mouse.move(scrollBox.x + scrollBox.width / 2, scrollBox.y + 100);
			await page.mouse.wheel(0, 300);
			await settle();
			assert.ok(await viewport.evaluate((n) => n.scrollTop > 0));
			assert.equal((await state()).compact, true);
			await viewport.evaluate((n) => {
				n.scrollTop = 0;
			});
			await settle();
			await drag(72, 'pointerup', true);
			assert.equal((await state()).compact, false);
			assert.equal((await state()).columns, 2);
			for (const ending of ['pointercancel', 'lostpointercapture', 'blur']) {
				await drag(-20, ending);
				assert.equal((await state()).compact, false, `${engine}/${ending}`);
			}
			await drag(-144);
			assert.equal((await state()).open, false);
			assert.equal((await state()).compact, true);
			assert.equal(await frame.evaluate((n) => getComputedStyle(n).visibility), 'hidden');
			if (theme === 'frosted-glass') {
				assert.equal(await frame.evaluate((n) => getComputedStyle(n).backdropFilter), 'none');
				assert.equal(await frame.evaluate((n) => getComputedStyle(n).pointerEvents), 'none');
			}
			await page.screenshot({ path: `${out}/${engine}-${theme}-hidden.png` });
			await reopen();
			assert.equal((await state()).columns, 1);
			await drag(-72);
			assert.equal((await state()).open, false);
			await page.keyboard.press('Control+b');
			await settle();
			assert.equal((await state()).open, true);
			if (theme === 'frosted-glass') {
				const css = await frame.evaluate((n) => {
					const ancestors = [];
					for (let p = n; p; p = p.parentElement) ancestors.push(getComputedStyle(p).opacity);
					return {
						blur: getComputedStyle(n).backdropFilter,
						ancestors,
						container: getComputedStyle(n.closest('[data-slot="sidebar-container"]'))
							.transitionDuration
					};
				});
				assert.match(css.blur, /blur\(18px\)/);
				assert.ok(css.ancestors.every((opacity) => opacity === '1'));
				assert.equal(css.container, '0s');
			}
			assert.deepEqual(await page.evaluate(() => sidebarTestWrites), [
				{ key: 'compactSidebar', value: true },
				{ key: 'compactSidebar', value: false },
				{ key: 'compactSidebar', value: true }
			]);
			assert.equal((await state()).overflow, false);
			results.push(
				`${engine}/${theme}: thresholds, 2↔1, 2→1→hidden, 1→hidden, reopen button/shortcut, cancel and final geometry PASS`
			);
		}

		const preferences = await page.evaluate(() => {
			const { alwaysShowSidebarOnDesktop, autoShowSidebarOnNewChat } = JSON.parse(
				localStorage.getItem('LlamaCppWebui.config')
			);
			return { alwaysShowSidebarOnDesktop, autoShowSidebarOnNewChat };
		});
		const settingsDialog = page.locator('.llampart-chat-settings-dialog-content');
		for (const expected of [true, false]) {
			await page.locator('button[aria-label="Settings"]').click();
			await settingsDialog.getByRole('button', { name: 'Appearance', exact: true }).click();
			const checkbox = page.locator('#compactSidebar');
			assert.equal(await checkbox.getAttribute('aria-checked'), String(expected));
			await checkbox.click();
			await settingsDialog.getByRole('button', { name: 'Save settings', exact: true }).click();
			await settingsDialog.waitFor({ state: 'hidden' });
			await settle();
			assert.equal((await state()).compact, !expected);
			assert.equal((await state()).columns, expected ? 2 : 1);
		}
		assert.deepEqual(
			await page.evaluate(() => {
				const { alwaysShowSidebarOnDesktop, autoShowSidebarOnNewChat } = JSON.parse(
					localStorage.getItem('LlamaCppWebui.config')
				);
				return { alwaysShowSidebarOnDesktop, autoShowSidebarOnNewChat };
			}),
			preferences
		);
		await page.reload();
		await page.locator('textarea').waitFor();
		assert.equal((await state()).compact, true);
		await set({ compactSidebar: false });
		for (const width of [1024, 1280, 1600, 1920, 2560]) {
			await page.setViewportSize({ width, height: 1080 });
			await settle();
			const snapshot = await state();
			assert.equal(snapshot.compact, false);
			assert.equal(snapshot.columns, width < 1600 ? 1 : 2);
			assert.equal(snapshot.overflow, false);
		}
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await set({ compactSidebar: true });
		assert.equal(
			await frame.evaluate((n) =>
				getComputedStyle(n).getPropertyValue('--llampart-sidebar-columns-duration').trim()
			),
			'0ms'
		);
		assert.equal(
			await frame.evaluate((n) => n.parentElement.hasAttribute('data-sidebar-columns-animating')),
			false
		);
		await drag(-72);
		assert.equal((await state()).open, false);
		assert.equal(await frame.evaluate((n) => getComputedStyle(n).backdropFilter), 'none');
		await reopen();
		assert.equal((await state()).columns, 1);
		assert.deepEqual(errors, []);
		results.push(
			`${engine}: checkbox sync both directions, persistence/reload, unchanged auto-open preferences, 5 viewport widths with 3840px screen, 225ms stable-card geometry, scrolling, reduced motion PASS`
		);
		await page.locator('button[aria-label="Select conversations"]').click();
		for (const id of [ids[0], ids[1]])
			await page.locator(`[data-conversation-selection-id="${id}"]`).click();
		await page.locator('button[aria-label="Delete selected conversations"]').click();
		await page
			.getByRole('alertdialog')
			.getByRole('button', { name: 'Delete selected conversations', exact: true })
			.click();
		await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
		await page.waitForFunction(
			(id) => !document.querySelector(`[data-conversation-selection-id="${id}"]`),
			ids[1]
		);
		assert.equal(await page.locator(`[data-conversation-selection-id="${ids[0]}"]`).count(), 1);
		assert.equal(await cards.count(), ids.length - 1);
		assert.deepEqual(errors, []);
		results.push(
			`${engine}: bulk deletion removes unpinned selection and protects pinned selection PASS`
		);
		await context.close();
	} finally {
		await browser.close();
	}
}
await writeFile(`${out}/results.json`, JSON.stringify(results, null, 2));
console.log(results.join('\n'));
