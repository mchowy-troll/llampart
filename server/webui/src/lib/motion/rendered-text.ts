import {
	escapeText,
	graphemes,
	type TextLeaf,
	type TextTemplate
} from '$lib/markdown/text-provenance';
import { MOTION_DURATION, MOTION_EASING, MOTION_WORK_BUDGET, RevealTiming } from './timing';
import type { RevealRecord } from './types';

/** Same source template ⇒ the committed block HTML may be reused verbatim. Value
 * equality, because a render-policy change (stream end) re-transforms every block. */
export function sameTextTemplate(prior: TextTemplate | undefined, next: TextTemplate): boolean {
	if (prior === next) return true;
	if (!prior || prior.html !== next.html || prior.leaves.length !== next.leaves.length)
		return false;
	return prior.leaves.every((leaf, index) => {
		const other = next.leaves[index];
		return (
			leaf.semanticId === other.semanticId &&
			leaf.sourceStart === other.sourceStart &&
			leaf.sourceEnd === other.sourceEnd &&
			leaf.kind === other.kind &&
			leaf.displayedText === other.displayedText &&
			leaf.ranges.length === other.ranges.length &&
			leaf.ranges.every(
				(range, at) =>
					range.start === other.ranges[at].start &&
					range.end === other.ranges[at].end &&
					range.text === other.ranges[at].text
			)
		);
	});
}

interface Accepted {
	start: number;
	end: number;
	text: string;
}
/** Source ledger survives wrapper/promotion/highlight replacement. Only compact
 * accepted intervals and live clocks are retained, never DOM nodes or old HTML. */
export class RenderedTextLedger {
	readonly leaves = new Map<string, TextLeaf>();
	private accepted: Accepted[] = [];
	readonly records = new Map<string, RevealRecord>();
	private active: { start: number; end: number; text: string; key: string }[] = [];
	private timing = new RevealTiming();
	private sequence = 0;
	private commitKey = '';
	private now = 0;
	private duration: number = MOTION_DURATION['text-reveal'];
	easing: string = MOTION_EASING['text-easing'];
	private enabled = false;
	private wrappers = 0;
	private mode: 'active' | 'selection' | 'static' = 'active';
	setBaseDuration(value: number, minimum?: number) {
		this.timing.setBaseDuration(value, minimum);
	}

	begin(
		now: number,
		enabled: boolean,
		size: number,
		mode: 'active' | 'selection' | 'static' = 'active',
		retainActive = false
	) {
		this.mode = mode;
		this.now = now;
		this.enabled = enabled;
		this.wrappers = 0;
		this.duration =
			enabled && size > 0 ? this.timing.next(now, size) : MOTION_DURATION['text-reveal'];
		this.commitKey = String(++this.sequence);
		this.leaves.clear();
		for (const [key, record] of this.records) {
			record.durationMs = Math.min(record.durationMs, this.duration);
			if ((!enabled && !retainActive) || now - record.startedAt >= record.durationMs)
				this.records.delete(key);
		}
		this.active = this.active.filter((range) => this.records.has(range.key));
		// Budget applies to overlapping clocks, not response length. Finish oldest
		// work under pressure; the very next small commit remains eligible.
		while (this.records.size > MOTION_WORK_BUDGET.clocks)
			this.records.delete(this.records.keys().next().value!);
	}
	private priorAt(source: number): Accepted | undefined {
		let lo = 0,
			hi = this.accepted.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (this.accepted[mid].end <= source) lo = mid + 1;
			else hi = mid;
		}
		const prior = this.accepted[lo];
		return prior && prior.start <= source ? prior : undefined;
	}
	private known(range: Accepted): boolean {
		const prior = this.priorAt(range.start);
		if (!prior || prior.start > range.start) return false;
		if (prior.end < range.end) {
			// A ZWJ/combining append extends one indivisible visible grapheme.
			// Inherit its visibility rather than dimming its already visible prefix.
			const suffix =
				prior.end - prior.start === prior.text.length
					? prior.text.slice(range.start - prior.start)
					: prior.start === range.start
						? prior.text
						: '';
			const first = suffix ? graphemes(suffix)[0]?.segment : '';
			return !!first && range.text.startsWith(first);
		}
		return prior.start === range.start && prior.end === range.end
			? prior.text === range.text
			: prior.end - prior.start === prior.text.length &&
					prior.text.slice(range.start - prior.start, range.end - prior.start) === range.text;
	}
	private accept(range: Accepted) {
		if (range.end <= range.start) return;
		const prior = this.priorAt(range.start);
		if (prior && prior.end >= range.end && this.known(range)) return;
		const last = this.accepted.at(-1);
		if (
			last &&
			last.end === range.start &&
			last.end - last.start === last.text.length &&
			range.end - range.start === range.text.length
		) {
			last.end = range.end;
			last.text += range.text;
		} else if (!last || last.end <= range.start) {
			this.accepted.push({ ...range });
		} else {
			// Replace only the changed provenance range. Preserve linear prefixes/
			// suffixes, never overlapping old versions of the same visible glyph.
			let lo = 0,
				hi = this.accepted.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (this.accepted[mid].end <= range.start) lo = mid + 1;
				else hi = mid;
			}
			let end = lo;
			const replacement: Accepted[] = [];
			while (end < this.accepted.length && this.accepted[end].start < range.end) {
				const old = this.accepted[end++];
				if (old.end - old.start !== old.text.length) continue;
				if (old.start < range.start)
					replacement.push({
						start: old.start,
						end: range.start,
						text: old.text.slice(0, range.start - old.start)
					});
				if (old.end > range.end)
					replacement.push({
						start: range.end,
						end: old.end,
						text: old.text.slice(range.end - old.start)
					});
			}
			replacement.push({ ...range });
			replacement.sort((a, b) => a.start - b.start);
			this.accepted.splice(lo, end - lo, ...replacement);
		}
	}
	countNew(templates: readonly TextTemplate[]): number {
		let count = 0;
		for (const template of templates)
			for (const leaf of template.leaves) {
				const candidate = this.priorAt(leaf.sourceStart);
				const prior =
					candidate && candidate.end - candidate.start === candidate.text.length
						? candidate
						: undefined;
				let end = leaf.sourceStart;
				if (prior) {
					const text = prior.text.slice(
						leaf.sourceStart - prior.start,
						Math.min(leaf.sourceEnd, prior.end) - prior.start
					);
					if (leaf.displayedText.startsWith(text)) end += text.length;
				}
				let lo = 0,
					hi = leaf.ranges.length;
				while (lo < hi) {
					const mid = (lo + hi) >>> 1;
					if (leaf.ranges[mid].end <= end) lo = mid + 1;
					else hi = mid;
				}
				for (let index = lo; index < leaf.ranges.length; index++) {
					const range = leaf.ranges[index];
					if (range.end > range.start && !this.known(range)) count += graphemes(range.text).length;
				}
			}
		return count;
	}
	wasVisible(template: TextTemplate): boolean {
		return template.leaves.some((leaf) =>
			leaf.ranges.some((range) => !!range.text.trim() && this.known(range))
		);
	}
	render(template: TextTemplate): string {
		return template.html.replace(/<!--llampart-text:(\d+)-->/g, (_, index) =>
			this.leaf(template.leaves[Number(index)])
		);
	}
	include(template: TextTemplate) {
		for (const leaf of template.leaves) this.leaves.set(leaf.semanticId, leaf);
	}
	settleHtml(html: string) {
		return html.replace(
			/<span data-motion-reveal="([^"]+)"[^>]*>([\s\S]*?)<\/span>/g,
			(match, key: string, text: string) => (this.records.has(key) ? match : text)
		);
	}
	private leaf(leaf: TextLeaf): string {
		this.leaves.set(leaf.semanticId, leaf);
		// Skip segmentation/comparison of settled history in a growing long leaf.
		// Provenance ranges are source-owned; only the active/changed suffix is read.
		let prefixLength = 0,
			prefixEnd = leaf.sourceStart;
		const candidate = this.priorAt(leaf.sourceStart);
		const prior =
			candidate && candidate.end - candidate.start === candidate.text.length
				? candidate
				: undefined;
		if (prior) {
			const limit = Math.min(
				prior.end,
				...this.active
					.filter((range) => range.end > leaf.sourceStart && range.start < leaf.sourceEnd)
					.map((range) => range.start)
			);
			const text = prior.text.slice(leaf.sourceStart - prior.start, limit - prior.start);
			if (leaf.displayedText.startsWith(text)) {
				prefixLength = text.length;
				prefixEnd = leaf.sourceStart + text.length;
			}
		}
		let lo = 0,
			hi = leaf.ranges.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (leaf.ranges[mid].end <= prefixEnd) lo = mid + 1;
			else hi = mid;
		}
		while (
			lo > 0 &&
			leaf.ranges[lo - 1].start === prefixEnd &&
			leaf.ranges[lo - 1].end === prefixEnd
		)
			lo--;
		if (leaf.ranges[lo]?.start < prefixEnd) {
			// Never duplicate a settled prefix that now belongs to one extended
			// grapheme (combining mark / ZWJ / second regional indicator).
			prefixEnd = Math.max(leaf.sourceStart, leaf.ranges[lo].start);
			prefixLength = prefixEnd - leaf.sourceStart;
		}
		const groups: { text: string; key: string; start: number; end: number }[] = [];
		for (let index = lo; index < leaf.ranges.length; index++) {
			const range = leaf.ranges[index];
			const known = this.known(range);
			let key =
				this.active.find(
					(a) =>
						a.start <= range.start &&
						a.end >= range.end &&
						(a.end - a.start === a.text.length
							? a.text.slice(range.start - a.start, range.end - a.start) === range.text
							: a.text === range.text)
				)?.key ??
				this.active.find((a) => {
					if (a.start > range.start || a.end <= range.start) return false;
					const suffix =
						a.end - a.start === a.text.length
							? a.text.slice(range.start - a.start)
							: a.start === range.start
								? a.text
								: '';
					const first = suffix ? graphemes(suffix)[0]?.segment : '';
					return !!first && range.text.startsWith(first);
				})?.key ??
				'';
			if (!known && this.enabled && range.end > range.start) {
				key = this.commitKey;
				if (!this.records.has(key))
					this.records.set(key, { key, startedAt: this.now, durationMs: this.duration });
				const last = this.active.at(-1);
				if (
					last &&
					last.key === key &&
					last.end === range.start &&
					last.end - last.start === last.text.length &&
					range.end - range.start === range.text.length
				) {
					last.end = range.end;
					last.text += range.text;
				} else this.active.push({ ...range, key });
			}
			this.accept(range);
			if (!this.records.has(key)) key = '';
			const last = groups.at(-1);
			if (
				last &&
				last.key === key &&
				last.end === range.start &&
				last.end - last.start === last.text.length &&
				range.end - range.start === range.text.length
			) {
				last.text += range.text;
				last.end = range.end;
			} else groups.push({ ...range, key });
		}
		const html = groups
			.map((g) => {
				if (!g.key) return escapeText(g.text);
				if (++this.wrappers > MOTION_WORK_BUDGET.wrappers) {
					this.finish();
					this.enabled = false;
					return escapeText(g.text);
				}
				const record = this.records.get(g.key)!;
				if (!record) return escapeText(g.text);
				const elapsed = Math.max(0, this.now - record.startedAt);
				return `<span data-motion-reveal="${g.key}" data-motion-source-start="${g.start}" data-motion-source-end="${g.end}" style="animation:llampart-text-reveal ${record.durationMs}ms ${this.easing} -${elapsed}ms both">${escapeText(g.text)}</span>`;
			})
			.join('');
		const text = `${escapeText(leaf.displayedText.slice(0, prefixLength))}${html}`;
		if (this.mode === 'static') return text;
		if (this.mode === 'selection')
			return `<!--llampart-source:${leaf.semanticId}-->${text}<!--/llampart-source-->`;
		return `<span data-motion-leaf="${leaf.semanticId}">${text}</span>`;
	}
	finish() {
		this.records.clear();
		this.active = [];
	}
	reset() {
		this.finish();
		this.accepted = [];
		this.leaves.clear();
		this.timing = new RevealTiming();
	}
}
