import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createMarkdownProcessor } from '$lib/markdown/markdown-runtime';
import { chartSchema, parseChart, CHART_LIMITS, type ChartSpec } from '$lib/charts/chart-schema';
import { CHART_SOURCE_COLUMNS, compileChartDeclaration } from '$lib/charts/chart-compiler';
import { chartCsv } from '$lib/charts/chart-csv';
import { chartPresentation } from '$lib/charts/chart-presentation';
import {
	prepareVisualizationReplacement,
	getPreparedVisualizationReplacement,
	type VisualizationRendererInput
} from '$lib/services/visualization-replacement';
import type { VisualizationSource } from '$lib/types/visualization-source';

const declaration = {
	type: 'line' as const,
	columns: ['Context', 'Model A', 'Model B'],
	rows: [
		[8192, 63.123456789, -49],
		[1024, 82, 65],
		[4096, 76, 58]
	]
};
function parse(input: unknown): ChartSpec {
	const result = parseChart(JSON.stringify(input));
	if (!result.success) throw new Error(JSON.stringify(result.diagnostic));
	return result.spec;
}

describe('tabular chart declaration compilation', () => {
	beforeAll(async () => {
		// Production loads Markdown lazily. Initialize its real module graph and
		// math plugins as test setup, outside the repair assertion's timeout budget.
		// The parser, schema, renderer gate and source-boundary checks stay real.
		await createMarkdownProcessor({});
	});
	it.each(['line', 'area', 'bar'] as const)('compiles %s with one and multiple series', (type) => {
		for (const series of [1, 2]) {
			const input = {
				...declaration,
				type,
				columns: declaration.columns.slice(0, series + 1),
				rows: declaration.rows.map((row) => row.slice(0, series + 1))
			};
			const before = structuredClone(input);
			const spec = parse(input);
			expect(spec).toMatchObject({
				type,
				xKey: 'category',
				format: 'number',
				decimals: 2,
				orientation: 'vertical'
			});
			if (!('series' in spec)) throw new Error('Expected Cartesian');
			expect(spec.series).toEqual(
				input.columns.slice(1).map((label, i) => ({ key: `series_${i + 1}`, label }))
			);
			expect(
				spec.data.map((row) => [row.category, ...spec.series.map(({ key }) => row[key])])
			).toEqual(input.rows);
			expect(spec[CHART_SOURCE_COLUMNS]).toEqual(input.columns);
			expect(chartSchema.safeParse(spec).success).toBe(true);
			expect(input).toEqual(before);
			expect(parse(input)).toEqual(spec);
		}
	});
	it('preserves all metadata and uses schema defaults, independent of label language', () => {
		const metadata = {
			type: 'bar' as const,
			title: '速度 Łódź',
			description: '原始',
			xLabel: 'Axis X',
			yLabel: 'Axis Y',
			orientation: 'horizontal',
			format: 'percent',
			decimals: 6
		};
		expect(parse({ ...declaration, ...metadata })).toMatchObject(metadata);
	});
	it('uses only positional keys, even for prototype-like and 120-character column names', () => {
		const input = {
			type: 'bar' as const,
			columns: ['__proto__', 'constructor', '界'.repeat(120)],
			rows: [['prototype', 1, 2]]
		};
		const compiled = compileChartDeclaration(input);
		expect(Object.keys(compiled.data[0])).toEqual(['category', 'series_1', 'series_2']);
		expect(parse(input)).toMatchObject({
			series: [
				{ key: 'series_1', label: 'constructor' },
				{ key: 'series_2', label: '界'.repeat(120) }
			]
		});
		expect(parse({ ...input, columns: ['Kategoria', 'Seria A', 'Seria B'] }).data).toEqual(
			compiled.data
		);
	});
	it('exports original columns, not axis labels or keys, with exact numbers and escaping', () => {
		const spec = parse({
			type: 'area',
			columns: ['Miesiąc 東京', 'a,"b"', 'Przychód'],
			rows: [['a,\n"b"', -1.25, 0.12345678]],
			xLabel: 'Different axis',
			yLabel: 'Other axis',
			decimals: 0
		});
		expect(chartCsv(spec)).toBe(
			'\uFEFFMiesiąc 東京,"a,""b""",Przychód\r\n"a,\n""b""",-1.25,0.12345678\r\n'
		);
	});
	it('compiles donut and keeps CSV source order separate from presentation sorting', () => {
		const spec = parse({
			type: 'donut',
			title: 'Memory',
			columns: ['Device', 'GB'],
			rows: [
				['RAM', 40.1234567],
				['VRAM', 24],
				['Zero', 0]
			]
		});
		expect(spec).toMatchObject({
			labelKey: 'category',
			valueKey: 'value',
			format: 'number',
			decimals: 2
		});
		expect(chartSchema.safeParse(spec).success).toBe(true);
		expect(chartCsv(spec)).toBe('\uFEFFDevice,GB\r\nRAM,40.1234567\r\nVRAM,24\r\nZero,0\r\n');
		expect(chartPresentation(spec).data.map((row) => row.category)).toEqual([
			'Zero',
			'VRAM',
			'RAM'
		]);
		expect(chartPresentation(spec).entries.map(({ label }) => label)).toEqual([
			'Zero',
			'VRAM',
			'RAM'
		]);
		expect(spec.data.map((row) => row.category)).toEqual(['RAM', 'VRAM', 'Zero']);
	});
	it.each(['bar', 'donut'])(
		'retains CSV formula protection for %s columns and categories',
		(type) => {
			expect(
				chartCsv(parse({ type, columns: ['=1', '+cmd'], rows: [['\t@SUM(A1)', 1.1234567]] }))
			).toBe("\uFEFF'=1,'+cmd\r\n'\t@SUM(A1),1.1234567\r\n");
		}
	);
	it.each([
		{ columns: [] },
		{ columns: ['A'] },
		{ columns: ['A', 'A'] },
		{ columns: ['', 'B'] },
		{ columns: ['A', 'x'.repeat(121)] },
		{ columns: [1, 'B'] },
		{ columns: 'A,B' },
		{ rows: [] },
		{ rows: [[1]] },
		{ rows: [[1, 2, 3, 4]] },
		{ rows: [null] },
		{ rows: [[1, 2, '3']] },
		{ rows: [[1, null, 2]] },
		{ rows: [[1, true, 2]] },
		{ rows: [[1, 1e13, 2]] },
		{ rows: [[1, -1e13, 2]] },
		{
			rows: [
				[1, 2, 3],
				['2', 3, 4]
			]
		},
		{
			rows: [
				[1, 2, 3],
				[1, 3, 4]
			]
		},
		{ rows: [['x'.repeat(121), 2, 3]] },
		{ rows: [[{}, 2, 3]] },
		{ title: 'x'.repeat(121) },
		{ description: 'x'.repeat(501) },
		{ decimals: 7 },
		{ format: 'currency' },
		{ type: 'pie' },
		{ orientation: 'horizontal' },
		{ xKey: 'x' },
		{ series: [] },
		{ data: [] },
		{ labelKey: 'x' },
		{ valueKey: 'y' },
		{ sourceColumns: ['fake', 'headers'] },
		{ options: {} },
		{ formatter: '() => 1' }
	])('rejects invalid declarations without partial repair %#', (patch) => {
		expect(parseChart(JSON.stringify({ ...declaration, ...patch })).success).toBe(false);
	});
	it.each([
		{ columns: ['A', 'B', 'C'], rows: [['A', 1, 2]] },
		{ rows: [[1, 2]] },
		{ rows: [['A', -1]] },
		{ rows: [['A', 0]] },
		{
			rows: [
				['A', 1],
				['A', 2]
			]
		},
		{ xLabel: 'X' },
		{ yLabel: 'Y' },
		{ orientation: 'vertical' }
	])('enforces donut-specific restrictions %#', (patch) => {
		expect(
			parseChart(JSON.stringify({ type: 'donut', columns: ['A', 'B'], rows: [['A', 1]], ...patch }))
				.success
		).toBe(false);
	});
	it('rejects missing contract fields and never falls back from a hybrid', () => {
		const legacy = {
			type: 'line',
			xKey: 'x',
			series: [{ key: 'y', label: 'Y' }],
			data: [{ x: 'A', y: 1 }]
		};
		for (const patch of [
			{ columns: ['X', 'Y'] },
			{ rows: [['A', 1]] },
			{ columns: ['X', 'Y'], rows: [['A', 1]] }
		])
			expect(parseChart(JSON.stringify({ ...legacy, ...patch })).success).toBe(false);
		for (const input of [
			{ type: 'line', columns: ['X', 'Y'] },
			{ type: 'line', rows: [['A', 1]] }
		])
			expect(parseChart(JSON.stringify(input)).success).toBe(false);
	});
	it.each(['__proto__', 'constructor', 'prototype'])(
		'rejects forbidden JSON property %s at any depth',
		(key) => {
			for (const extra of [`"${key}":{}`, `"extra":{"${key}":{}}`])
				expect(parseChart(JSON.stringify(declaration).replace(/}$/, `,${extra}}`))).toMatchObject({
					success: false,
					diagnostic: { code: 'chart.forbidden' }
				});
		}
	);
	it('bounds rows, columns and row width before schema validation', () => {
		const columns = ['X', 'A', 'B', 'C', 'D', 'E'];
		const rows = Array.from({ length: 500 }, (_, i) => [i, 1, 2, 3, 4, 5]);
		expect(parse({ type: 'line', columns, rows }).data).toHaveLength(500);
		for (const input of [
			{ type: 'line', columns, rows: [...rows, rows[0]] },
			{ type: 'line', columns: [...columns, 'F'], rows: [[1, 2, 3, 4, 5, 6, 7]] },
			{ ...declaration, rows: [Array(10000).fill(1)] },
			{ ...declaration, rows: Array(10000).fill([]) }
		])
			expect(parseChart(JSON.stringify(input)).success).toBe(false);
		const donut = {
			type: 'donut',
			columns: ['X', 'Y'],
			rows: Array.from({ length: 20 }, (_, i) => [String(i), 1])
		};
		expect(parse(donut).data).toHaveLength(20);
		expect(
			parseChart(JSON.stringify({ ...donut, rows: [...donut.rows, ['extra', 1]] })).success
		).toBe(false);
	});
	it('enforces UTF-8 bytes and does not complete or guess malformed JSON or numbers', () => {
		const oversized = JSON.stringify({
			type: 'bar',
			columns: ['X', 'Y'],
			rows: Array.from({ length: 500 }, (_, i) => ['界'.repeat(100) + i, 1])
		});
		expect(oversized.length).toBeLessThan(CHART_LIMITS.sourceBytes);
		expect(parseChart(oversized)).toMatchObject({ diagnostic: { code: 'chart.sourceLimit' } });
		for (const value of ['NaN', 'Infinity', '-Infinity', '1e999'])
			expect(
				parseChart(`{"type":"line","columns":["X","Y"],"rows":[["A",${value}]]}`).success
			).toBe(false);
		for (const source of [
			JSON.stringify(declaration).slice(0, -1),
			'{"type":"line",',
			JSON.stringify(declaration) + '{}'
		])
			expect(parseChart(source).success).toBe(false);
	});
	it('passes a new repair declaration through the existing renderer gate and exact source boundaries', async () => {
		const oldJson =
			'{"type":"line","xKey":"x","series":[{"key":"y","label":"Y"}],"data":[{"x":"A","y":1}]}';
		const exactOriginalFence = '~~~~llampart-chart\r\n' + oldJson + '\r\n~~~~';
		const originalContent = 'Before\r\n\r\n' + exactOriginalFence + '\r\n\r\nAfter';
		const source: VisualizationSource = {
			origin: 'assistant-message-content',
			field: 'content',
			conversationId: 'test',
			messageId: 'test',
			kind: 'chart',
			language: 'llampart-chart',
			originalContent,
			source: oldJson,
			exactOriginalFence,
			rawStart: 10,
			rawEnd: 10 + exactOriginalFence.length
		};
		const replacementJson = '{"type":"line","columns":["X","Y"],"rows":[["A",1]]}';
		const replacementFence = '```llampart-chart\n' + replacementJson + '\n```';
		const renderer = vi.fn(async (candidate: VisualizationRendererInput) => {
			if (candidate.kind !== 'chart') throw new Error('Expected chart');
			expect(candidate.source).toBe(replacementJson);
			expect(candidate.spec.data).toEqual([{ category: 'A', series_1: 1 }]);
			expect(chartCsv(candidate.spec)).toBe('\uFEFFX,Y\r\nA,1\r\n');
			return true;
		});
		const prepared = await prepareVisualizationReplacement({ source, replacementFence }, renderer);
		expect(renderer).toHaveBeenCalledOnce();
		expect(getPreparedVisualizationReplacement(prepared).newContent).toBe(
			'Before\r\n\r\n' + replacementFence + '\r\n\r\nAfter'
		);
		await expect(
			prepareVisualizationReplacement({ source, replacementFence }, async () => false)
		).rejects.toThrow('Renderer');
		await expect(
			prepareVisualizationReplacement(
				{ source, replacementFence: replacementFence.slice(0, -3) },
				renderer
			)
		).rejects.toThrow('fence');
	});
});
