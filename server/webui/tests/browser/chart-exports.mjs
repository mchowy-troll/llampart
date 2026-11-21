/** Real downloads for every chart family and both source contracts; synthetic HTTP only.
 * LLAMPART_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs LLAMPART_TEST_URL=http://127.0.0.1:40239 node tests/browser/chart-exports.mjs
 * LLAMPART_TEST_BROWSER=firefox uses an already installed Playwright Firefox.
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { assertTransparentExport } from './export-transparency.mjs';

const engines = await import(process.env.LLAMPART_PLAYWRIGHT_MODULE);
const engine = process.env.LLAMPART_TEST_BROWSER || 'chromium';
assert(['chromium', 'firefox'].includes(engine));
const browser = await engines[engine].launch({
	...(engine === 'chromium'
		? {
				executablePath: process.env.LLAMPART_CHROMIUM || '/usr/bin/chromium',
				args: ['--no-sandbox']
			}
		: {}),
	headless: true
});
const base = process.env.LLAMPART_TEST_URL || 'http://127.0.0.1:40239';
const artifacts =
	process.env.LLAMPART_TEST_ARTIFACTS || `/tmp/opencode/llampart-chart-exports-${engine}`;
await mkdir(artifacts, { recursive: true });
const context = await browser.newContext({
	viewport: { width: 1920, height: 1080 },
	acceptDownloads: true
});
const page = await context.newPage();
const errors = [];
const exported = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (event) => {
	if (event.type() === 'error') errors.push(event.text());
});
const specs = ['legacy', 'tabular'].flatMap((contract) =>
	['line', 'area', 'bar', 'donut'].map((type) => {
		const donut = type === 'donut';
		const columns = donut ? ['City', 'GB'] : ['City', 'Series A', 'Series B'];
		const rows = donut
			? [
					['Łódź', 3.123456789],
					['東京', 7],
					['Kraków', 2]
				]
			: [
					['Łódź', 12.123456789, -1.25],
					['東京', 18, 11],
					['Kraków', 24, 15]
				];
		const common = {
			type,
			title: `${contract} ${type}`,
			description: 'Description: Łódź, 東京 & <inert>.'
		};
		const spec =
			contract === 'tabular'
				? { ...common, columns, rows }
				: donut
					? {
							...common,
							labelKey: 'City',
							valueKey: 'GB',
							data: rows.map(([City, GB]) => ({ City, GB }))
						}
					: {
							...common,
							xKey: 'city',
							series: [
								{ key: 'a', label: 'Series A' },
								{ key: 'b', label: 'Series B' }
							],
							data: rows.map(([city, a, b]) => ({ city, a, b }))
						};
		if (!donut) Object.assign(spec, { xLabel: 'Category axis', yLabel: 'Value axis' });
		return { contract, type, columns, rows, spec };
	})
);
const markdown = specs
	.map(({ spec }) => '```llampart-chart\n' + JSON.stringify(spec) + '\n```')
	.join('\n\n');
await page.addInitScript(() =>
	localStorage.setItem(
		'LlamaCppWebui.config',
		JSON.stringify({
			apiProvider: 'llama-server',
			serverBaseUrl: 'http://chart-exports.test',
			llamaServerBaseUrl: 'http://chart-exports.test',
			interfaceLanguage: 'pl',
			theme: 'frosted-glass',
			fontFamily: 'merriweather',
			fontVariant: '400',
			fontSize: '13',
			titleGenerationUseLLM: false,
			askForTitleConfirmation: false
		})
	)
);
await page.addLocatorHandler(page.locator('.llampart-about-dialog-content'), async (welcome) => {
	await welcome.locator('#about-llampart-do-not-show-again').check();
	await welcome.getByRole('button', { name: 'OK', exact: true }).click();
});
await page.route('**/__llampart/api/**', (route) => {
	const path = new URL(route.request().url()).pathname;
	return route.fulfill(
		path.endsWith('/chat/completions')
			? {
					contentType: 'text/event-stream',
					body: `data: ${JSON.stringify({ choices: [{ delta: { content: markdown } }] })}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`
				}
			: {
					json: path.endsWith('/props')
						? {
								build_info: 'fixture',
								model_path: 'charts.gguf',
								default_generation_settings: { params: {} }
							}
						: path.endsWith('/models')
							? { object: 'list', data: [{ id: 'charts.gguf' }] }
							: []
				}
	);
});

try {
	await page.goto(base);
	await page.locator('textarea').first().fill('Export fixtures');
	await page.locator('textarea').first().press('Enter');
	const frames = page.locator('.llampart-assistant-markdown .llampart-chart-frame');
	await page.waitForFunction(() => {
		const frames = [
			...document.querySelectorAll('.llampart-assistant-markdown .llampart-chart-frame')
		];
		return frames.length === 8 && frames.every((frame) => frame.querySelector('.lc-layout-svg'));
	});
	assert.equal(await page.locator('.llampart-chart-fallback').count(), 0);
	const documentEpoch = await page.evaluate(() => performance.timeOrigin);
	for (const [index, fixture] of specs.entries()) {
		const frame = frames.nth(index);
		const original = await frame.evaluate((frame) => ({
			titleWeight: getComputedStyle(frame.querySelector('.chart-title')).fontWeight,
			family: getComputedStyle(frame.querySelector('.chart-title')).fontFamily,
			colors: [...frame.querySelectorAll('.chart-swatch')].map(
				(el) => getComputedStyle(el).backgroundColor
			)
		}));
		const files = {};
		// Start with PNG to exercise the lazy export import and image decoder on
		// the first click as well, including when Vite starts with an empty cache.
		for (const format of ['png', 'svg', 'csv']) {
			const pending = page.waitForEvent('download');
			await frame.getByRole('button', { name: new RegExp(` ${format.toUpperCase()}$`) }).click();
			const download = await pending;
			assert(download.suggestedFilename().endsWith(`.${format}`));
			const path = `${artifacts}/${fixture.contract}-${fixture.type}.${format}`;
			await download.saveAs(path);
			files[format] = await readFile(path);
			assert(files[format].length > 50);
			assert.equal(
				await page.evaluate(() => performance.timeOrigin),
				documentEpoch,
				'no optimizer reload during export'
			);
		}
		const headers =
			fixture.contract === 'legacy' && fixture.type !== 'donut'
				? ['Category axis', ...fixture.columns.slice(1)]
				: fixture.columns;
		assert.equal(
			files.csv.toString(),
			'\uFEFF' + [headers, ...fixture.rows].map((row) => row.join(',')).join('\r\n') + '\r\n'
		);
		const svg = await assertTransparentExport(page, files.svg, 'svg');
		const png = await assertTransparentExport(page, files.png, 'png');
		assert.equal(png.width, svg.width * 2);
		assert.equal(png.height, svg.height * 2);
		assert.equal(files.png.readUInt32BE(16), png.width);
		assert.equal(files.png.readUInt32BE(20), png.height);
		const isolated = await browser.newContext();
		const opened = await isolated.newPage();
		const unexpected = [];
		await isolated.route('**/*', (route) => {
			const format = new URL(route.request().url()).pathname.split('.').at(-1);
			if (
				route.request().url() === `${base}/independent.${format}` &&
				['svg', 'png'].includes(format)
			)
				return route.fulfill({
					contentType: format === 'svg' ? 'image/svg+xml' : 'image/png',
					body: files[format]
				});
			unexpected.push(route.request().url());
			return route.abort();
		});
		try {
			await opened.goto(`${base}/independent.svg`);
			assert.equal(await opened.locator('parsererror').count(), 0);
			await opened.evaluate(() => document.fonts.ready);
			const document = await opened.evaluate(() => {
				const root = document.documentElement;
				const ids = new Set([...root.querySelectorAll('[id]')].map((node) => node.id));
				const references = [...root.querySelectorAll('*')].flatMap((node) =>
					[...node.attributes].flatMap((attribute) =>
						[...attribute.value.matchAll(/url\(["']?#([^"')]+)["']?\)/g)].map((match) => match[1])
					)
				);
				const title = root.querySelector(':scope > text');
				return {
					namespace: root.namespaceURI,
					width: Number(root.getAttribute('width')),
					height: Number(root.getAttribute('height')),
					viewBox: root.getAttribute('viewBox'),
					text: root.textContent,
					family: getComputedStyle(title).fontFamily,
					titleWeight: getComputedStyle(title).fontWeight,
					fontsLoaded: [...document.fonts].filter((font) => font.status === 'loaded').length,
					legendColors: [...root.querySelectorAll(':scope > rect')].map((node) =>
						node.getAttribute('fill')
					),
					missingReferences: references.filter((id) => !ids.has(id)),
					fontSources: [...root.querySelectorAll('style')].flatMap((node) =>
						[...node.textContent.matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((match) => match[1])
					)
				};
			});
			assert.equal(document.namespace, 'http://www.w3.org/2000/svg');
			assert.equal(document.width, svg.width);
			assert.equal(document.height, svg.height);
			assert.equal(document.viewBox, `0 0 ${svg.width} ${svg.height}`);
			assert(document.text.includes(fixture.spec.title));
			assert(document.text.includes(fixture.spec.description));
			for (const row of fixture.rows) assert(document.text.includes(row[0]));
			if (fixture.type !== 'donut')
				for (const label of ['Series A', 'Series B', 'Category axis', 'Value axis'])
					assert(document.text.includes(label));
			assert.equal(document.family, original.family);
			assert.equal(document.titleWeight, original.titleWeight);
			assert(document.fontsLoaded > 0);
			assert(
				document.fontSources.length > 0 &&
					document.fontSources.every((src) => /^data:font\//.test(src))
			);
			assert.deepEqual(document.legendColors, original.colors);
			assert.deepEqual(document.missingReferences, []);
			assert(!files.svg.toString().includes('var('));
			await opened.goto(`${base}/independent.png`);
			assert(await opened.locator('img').evaluate((img) => img.complete && img.naturalWidth > 0));
			await assertTransparentExport(opened, files.png, 'png');
			assert.deepEqual(unexpected, [], 'standalone files must not request external resources');
		} finally {
			await isolated.close();
		}
		exported.push({ contract: fixture.contract, type: fixture.type, svg, png });
		console.log(
			`PASS ${engine}: ${fixture.contract} ${fixture.type}, standalone SVG/PNG, fonts, labels, colors, 2x PNG, alpha and CSV`
		);
	}
	assert.deepEqual(errors, []);
	await writeFile(`${artifacts}/exports.json`, JSON.stringify(exported, null, 2));
} finally {
	await browser.close();
}
