import type { ApiChatMessageData } from '$lib/types/api';

/** Format contract only: shape, types, columns and limits of an llampart-chart block. */
export const CHART_FORMAT_CONTRACT = `Output a closed llampart-chart Markdown fence containing one JSON object.

Example:
{"type":"bar","title":"Sales","columns":["Month","Sales"],"rows":[["Jan",12],["Feb",18]]}

Types: line, area, bar, donut.
The first column contains unique categories, all strings or all numbers (strings only for donut). Remaining columns contain numeric series. Every row must match the columns exactly. Donut requires exactly two columns, nonnegative values and a positive total.

Optional: title, description, xLabel, yLabel (Cartesian only), orientation:"horizontal" (bar only), format:"number" or "percent" (use fractions), decimals:0–6.

Use 1–5 numeric series, 1–500 rows (1–20 for donut), at most 8 charts and 128 KiB per block. Labels: 1–120 characters; description: up to 500. Numbers must be finite and within +/-1e12.

Use unique column names. No missing values, extra properties, styling, HTML or executable code. Never invent or silently omit data. Check JSON before closing the fence.`;

/** Regular chat: when to use charts, the format contract and the fallback. */
export const CHART_INSTRUCTIONS = `Use charts when requested or when numeric data genuinely benefits from visualization. ${CHART_FORMAT_CONTRACT} If a valid chart is not possible, use a table or text.`;

/** Request-local only: database history and user prompt text remain untouched. */
export function withChartInstructions(messages: ApiChatMessageData[]): ApiChatMessageData[] {
	if (
		messages.some(
			(message) =>
				message.role === 'system' &&
				typeof message.content === 'string' &&
				message.content.includes(CHART_INSTRUCTIONS)
		)
	)
		return messages;
	const index = messages.findIndex(
		(message) => message.role === 'system' && typeof message.content === 'string'
	);
	if (index < 0) return [{ role: 'system', content: CHART_INSTRUCTIONS }, ...messages];
	return messages.map((message, i) =>
		i === index ? { ...message, content: `${CHART_INSTRUCTIONS}\n\n${message.content}` } : message
	);
}
