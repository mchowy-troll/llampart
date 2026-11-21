/** Internal metadata cannot be supplied as a JSON property or renderer option. */
export const CHART_SOURCE_COLUMNS = Symbol('chart-source-columns');

/** Pure positional normalization. Call only with a validated tabular declaration;
 * the caller must validate the result with chartSchema before publishing it.
 * Column text is never used as an object key.
 */
export function compileChartDeclaration<
	T extends {
		type: 'line' | 'area' | 'bar' | 'donut';
		columns: string[];
		rows: (string | number)[][];
	}
>(declaration: T) {
	const { columns, rows, ...options } = declaration;
	const keys = columns.map((_, i) =>
		i === 0 ? 'category' : declaration.type === 'donut' ? 'value' : `series_${i}`
	);
	const data = rows.map((row) => Object.fromEntries(keys.map((key, i) => [key, row[i]])));
	return declaration.type === 'donut'
		? { ...options, labelKey: keys[0], valueKey: keys[1], data }
		: {
				...options,
				xKey: keys[0],
				series: keys.slice(1).map((key, i) => ({ key, label: columns[i + 1] })),
				data
			};
}
