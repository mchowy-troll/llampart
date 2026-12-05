/**
 * Existing Vite server + existing Playwright, no installs/builds.
 * A: natural text geometry and original footer dimensions.
 * B: same-digit stability; digit boundaries may grow naturally.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
const engines = await import(process.env.LLAMPART_PLAYWRIGHT_MODULE);
const artifacts = process.env.LLAMPART_ARTIFACTS ?? '/tmp/opencode/llampart-natural-statistics';
await mkdir(artifacts, { recursive: true });

for (const name of (process.env.LLAMPART_BROWSER ?? 'both') === 'both'
	? ['chromium', 'firefox']
	: [process.env.LLAMPART_BROWSER]) {
	const executablePath =
		process.env[name === 'chromium' ? 'LLAMPART_CHROMIUM' : 'LLAMPART_FIREFOX'];
	const browser = await engines[name].launch({
		headless: true,
		...(executablePath ? { executablePath } : {}),
		...(name === 'chromium' ? { args: ['--no-sandbox'] } : {})
	});
	try {
		const context = await browser.newContext({ viewport: { width: 1440, height: 1080 } });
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
					interfaceLanguage: 'pl',
					showComposerStats: true,
					showMessageStats: true,
					keepStatsVisible: true
				})
			);
		});
		await context.route('**/__llampart/api/**', (route) =>
			route.fulfill({ json: { object: 'list', data: [{ id: 'Synthetic' }] } })
		);
		const page = await context.newPage(),
			errors = [];
		page.on('pageerror', (error) => errors.push(error.stack));
		await page.goto(process.env.LLAMPART_TEST_URL ?? 'http://127.0.0.1:40138');
		await page.locator('textarea').first().waitFor();
		await page.evaluate(async () => {
			document.documentElement.style.setProperty('font-size', '16px', 'important');
			document.documentElement.style.setProperty('--llampart-text-unit', '16px');
			const fixture = await import('/tests/browser/repair-fixture.ts');
			await fixture.seed();
			await fixture.next();
		});
		const update = async (
			variant,
			{ used = 8048, tokens = 792, ms = 11000, pp = 1667.8, tg = 67.77, total = 119296 } = {}
		) => {
			await page.evaluate(
				async ({ variant, used, tokens, ms, pp, tg, total }) => {
					await (
						await import('/tests/browser/repair-fixture.ts')
					).measure({
						context_total: total,
						prompt_n: used - tokens,
						predicted_n: tokens,
						predicted_ms: ms,
						prompt_per_second: pp,
						predicted_per_second: tg,
						...(variant === 'provider'
							? {
									provider: {
										usage: { promptTokens: used - tokens, completionTokens: tokens },
										metrics: [
											{
												name: 'promptTokensPerSecond',
												unit: 'tokens/s',
												source: 'backend',
												available: true,
												value: pp
											},
											{
												name: 'tokensPerSecond',
												unit: 'tokens/s',
												source: 'backend',
												available: true,
												value: tg
											},
											{
												name: 'generationTime',
												unit: 'ms',
												source: 'backend',
												available: true,
												value: ms
											}
										]
									}
								}
							: {})
					});
				},
				{ variant, used, tokens, ms, pp, tg, total }
			);
			await page
				.locator(
					'.assistant-message-footer-meta .llampart-chat-message-statistics button:not(.stats-view-button)'
				)
				.last()
				.waitFor();
			await page.evaluate(async () => {
				await document.fonts.ready;
				await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			});
		};
		const measure = () =>
			page.evaluate(() => {
				const stats = [
					...document.querySelectorAll(
						'.assistant-message-footer-meta .llampart-chat-message-statistics'
					)
				].at(-1);
				const bar = document.querySelector('.chat-processing-info-frame');
				const rect = (node) => {
					const r = node.getBoundingClientRect();
					return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right };
				};
				const textRect = (node, text) => {
					const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
					for (let t = walker.nextNode(); t; t = walker.nextNode()) {
						const start = t.data.indexOf(text);
						if (start < 0) continue;
						const range = document.createRange();
						range.setStart(t, start);
						range.setEnd(t, start + text.length);
						return rect(range);
					}
					throw Error(`Missing complete text node: ${text}`);
				};
				const geometry = (node) => {
					const css = getComputedStyle(node);
					return {
						rect: rect(node),
						gap: css.columnGap,
						paddingLeft: css.paddingLeft,
						paddingRight: css.paddingRight,
						minInlineSize: css.minInlineSize,
						inlineMin: node.style.minInlineSize,
						numeric: css.fontVariantNumeric,
						font: `${css.fontSize} ${css.fontFamily}`,
						textNodes: [...node.childNodes]
							.filter((n) => n.nodeType === 3 && n.textContent.trim())
							.map((n) => n.textContent.trim()),
						children: [...node.children].map((n) => n.tagName.toLowerCase())
					};
				};
				const badges = [...stats.querySelectorAll('button:not(.stats-view-button)')].map((node) => {
					const g = geometry(node),
						text = node.textContent.trim(),
						tr = textRect(node, text);
					const icon = rect(node.querySelector('svg')),
						css = getComputedStyle(node);
					return {
						...g,
						text,
						textRect: tr,
						icon,
						iconToText: tr.x - icon.right,
						excess:
							g.rect.width -
							tr.width -
							icon.width -
							parseFloat(css.columnGap) -
							parseFloat(css.paddingLeft) -
							parseFloat(css.paddingRight) -
							parseFloat(css.borderLeftWidth) -
							parseFloat(css.borderRightWidth)
					};
				});
				const items = [...bar.querySelectorAll('.chat-processing-info-item')].map((node) => {
					const value = node.querySelector('dd'),
						text = value.textContent.trim();
					return {
						...geometry(node),
						icon: rect(node.querySelector('svg')),
						label: rect(node.querySelector('dt')),
						value: { ...geometry(value), text, textRect: textRect(value, text) },
						parts: [...node.children].map(rect)
					};
				});
				const ctx = items[0].value,
					contextNode = bar.querySelector('.chat-processing-info-context-value');
				const parts = ctx.text.split(' ');
				const fields = parts.map((text) => ({ text, ...textRect(contextNode, text) }));
				const css = getComputedStyle(bar);
				// A single literal space, in the same actual font. No capacity samples.
				const range = document.createRange(),
					text = [...contextNode.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
				const index = text.textContent.indexOf(' ');
				range.setStart(text, index);
				range.setEnd(text, index + 1);
				const naturalSpace = range.getBoundingClientRect().width;
				return {
					stats: rect(stats),
					badges,
					between: badges.slice(1).map((b, i) => ({
						buttonGap: b.rect.x - badges[i].rect.right,
						textToNextIcon: b.icon.x - badges[i].textRect.right
					})),
					bar: {
						rect: rect(bar),
						paddingLeft: css.paddingLeft,
						paddingRight: css.paddingRight,
						borderLeft: css.borderLeftWidth,
						borderRight: css.borderRightWidth,
						minHeight: css.minHeight
					},
					items,
					context: {
						fields,
						naturalSpace,
						gaps: fields.slice(1).map((f, i) => f.x - fields[i].right)
					}
				};
			});
		const close = (a, b, message, tolerance = 0.06) =>
			assert(Math.abs(a - b) <= tolerance, `${message}: ${a} != ${b}`);
		let maxExcess = 0,
			maxAlignmentError = 0,
			maxSameDigitDrift = 0;
		const validateNatural = (snapshot) => {
			for (const b of snapshot.badges) {
				assert.deepEqual(b.children, ['svg'], 'original SVG plus raw complete value, no wrappers');
				assert.deepEqual(b.textNodes, [b.text]);
				assert.equal(b.inlineMin, '');
				assert.equal(b.numeric, 'tabular-nums');
				assert.equal(b.gap, '4px');
				assert.equal(b.paddingLeft, '6px');
				assert.equal(b.paddingRight, '6px');
				close(b.iconToText, 4, 'original icon/value gap');
				close(b.excess, 0, 'no reserved badge width');
				maxExcess = Math.max(maxExcess, Math.abs(b.excess));
			}
			for (const g of snapshot.between) {
				close(g.buttonGap, 4, 'original inter-badge gap');
				close(g.textToNextIcon, 16, 'no blank between full text and next icon');
			}
			assert.deepEqual(
				snapshot.items[0].value.children,
				[],
				'context is one natural text, no slots'
			);
			for (const gap of snapshot.context.gaps)
				close(gap, snapshot.context.naturalSpace, 'one ordinary context space');
			for (const item of snapshot.items) {
				assert.equal(item.value.inlineMin, '');
				assert.equal(item.value.numeric, 'tabular-nums');
				close(item.value.rect.width, item.value.textRect.width, 'natural bar value width');
				const centers = item.parts.map((r) => r.y + r.height / 2);
				assert(Math.max(...centers) - Math.min(...centers) <= 1, 'one row per group');
			}
			const bar = snapshot.bar;
			const error = Math.max(
				Math.abs(
					snapshot.items[0].rect.x -
						bar.rect.x -
						parseFloat(bar.paddingLeft) -
						parseFloat(bar.borderLeft)
				),
				Math.abs(
					snapshot.items[1].rect.x +
						snapshot.items[1].rect.width / 2 -
						bar.rect.x -
						bar.rect.width / 2
				),
				Math.abs(
					snapshot.items[2].rect.right -
						bar.rect.right +
						parseFloat(bar.paddingRight) +
						parseFloat(bar.borderRight)
				)
			);
			maxAlignmentError = Math.max(maxAlignmentError, error);
			close(error, 0, 'left/center/right anchors');
		};
		await update('provider');
		const reference = await measure();
		validateNatural(reference);
		assert.deepEqual(
			reference.badges.map((b) => b.text),
			['792 tokens', '11s', '67.77 t/s']
		);
		[79.0625, 44.296875, 67.515625].forEach((w, i) =>
			close(reference.badges[i].rect.width, w, 'original badge reference')
		);
		close(reference.stats.width, 260.875, 'original full group reference');
		assert.equal(reference.items[0].value.text, '8048 z 119296 (7%)');
		await writeFile(`${artifacts}/${name}-A-original.json`, JSON.stringify(reference, null, 2));
		const footer = page
			.locator('.assistant-message-footer')
			.filter({ has: page.locator('.llampart-chat-message-statistics') })
			.last();
		await footer.screenshot({ path: `${artifacts}/${name}-after-footer.png` });
		await page
			.locator('.chat-processing-info-frame')
			.first()
			.screenshot({ path: `${artifacts}/${name}-after-bar-8048.png` });
		await update('provider', { used: 17973 });
		await page
			.locator('.chat-processing-info-frame')
			.first()
			.screenshot({ path: `${artifacts}/${name}-after-bar-17973.png` });
		const snapshots = [];
		for (const variant of ['native', 'provider']) {
			// A fresh fixture prevents provider metadata from leaking into native cases.
			await page.evaluate(async () => {
				const f = await import('/tests/browser/repair-fixture.ts');
				await f.seed();
				await f.next();
			});
			for (const width of [1920, 1440, 1100]) {
				await page.setViewportSize({ width, height: 1080 });
				for (const language of ['en', 'pl', 'de']) {
					await page.evaluate(async (language) => {
						const { settingsStore } = await import('/src/lib/stores/settings.svelte.ts');
						settingsStore.config = { ...settingsStore.config, interfaceLanguage: language };
					}, language);
					let first;
					for (const digit of [1, 2, 5, 7, 8, 9]) {
						const values = {
							used: 8040 + digit,
							tokens: 790 + digit,
							ms: (10 + digit) * 1000,
							pp: 1667 + digit / 10,
							tg: 67 + digit / 10 + digit / 100,
							total: 119290 + digit
						};
						await update(variant, values);
						const current = await measure();
						validateNatural(current);
						if (first) {
							const anchors = (s) => [
								...s.badges.flatMap((b) => [b.rect.x, b.rect.width, b.icon.x, b.textRect.x]),
								...s.items.flatMap((g) => [
									g.rect.x,
									g.rect.width,
									g.icon.x,
									g.label.x,
									g.value.rect.x,
									g.value.rect.width
								]),
								...s.context.fields.flatMap((f) => [f.x, f.width])
							];
							anchors(current).forEach((a, i) => {
								const drift = Math.abs(a - anchors(first)[i]);
								maxSameDigitDrift = Math.max(maxSameDigitDrift, drift);
								close(drift, 0, 'same-digit update without glyph jitter');
							});
						} else first = current;
						snapshots.push({ variant, width, language, values, ...current });
					}
				}
			}
		}
		const boundaries = [];
		await page.setViewportSize({ width: 1440, height: 1080 });
		await page.evaluate(async () => {
			const { settingsStore } = await import('/src/lib/stores/settings.svelte.ts');
			settingsStore.config = { ...settingsStore.config, interfaceLanguage: 'pl' };
		});
		for (const used of [999, 1000, 9999, 10000]) {
			await update('provider', { used, tokens: 792 });
			const current = await measure();
			validateNatural(current);
			boundaries.push({ used, ...current });
		}
		for (let i = 0; i < boundaries.length; i++) {
			const current = boundaries[i],
				base = boundaries[0];
			const movement = current.context.fields[1].x - base.context.fields[1].x;
			const growth = current.context.fields[0].width - base.context.fields[0].width;
			close(movement, growth, 'separator follows only real text growth');
		}
		const rateBoundaries = [];
		for (const rate of [9.9, 10, 99.9, 100, 999.9, 1000, 1667.8, 100000]) {
			await update('provider', { pp: rate, tg: rate });
			const current = await measure();
			validateNatural(current);
			rateBoundaries.push({ rate, ...current });
		}
		for (const current of rateBoundaries.slice(1)) {
			const base = rateBoundaries[0];
			close(
				current.items[1].icon.x - base.items[1].icon.x,
				-(current.items[1].value.rect.width - base.items[1].value.rect.width) / 2,
				'center moves by half actual growth'
			);
			close(
				current.items[2].icon.x - base.items[2].icon.x,
				-(current.items[2].value.rect.width - base.items[2].value.rect.width),
				'right group moves by actual growth'
			);
		}
		assert.deepEqual(errors, []);
		const summary = {
			A: {
				pass: true,
				badgeWidths: reference.badges.map((b) => b.rect.width),
				groupWidth: reference.stats.width,
				maxExcess,
				context: reference.items[0].value.text,
				contextGaps: reference.context.gaps
			},
			B: {
				pass: true,
				samples: snapshots.length,
				maxSameDigitDrift,
				maxAlignmentError,
				digitBoundaries: 'only actual text growth; no capacity reservation'
			}
		};
		await writeFile(
			`${artifacts}/${name}-geometry.json`,
			JSON.stringify({ errors, snapshots, boundaries, rateBoundaries }, null, 2)
		);
		await writeFile(`${artifacts}/${name}-summary.json`, JSON.stringify(summary, null, 2));
		console.log(
			`${name}: A original/natural PASS; B same-digit/anchors PASS`,
			JSON.stringify(summary)
		);
		await context.close();
	} finally {
		await browser.close();
	}
}
