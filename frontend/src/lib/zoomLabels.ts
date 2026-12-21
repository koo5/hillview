/**
 * The annotation half of the zoom view's label layout: what an annotation's
 * label says, in which order annotations claim room, and where on its box a
 * label hangs. The placing itself is layoutSkyLabels ($terrain/peakLabels) —
 * annotations and the terrain overlay's labels go through it together, as
 * slats rising from their anchors, so neither kind is drawn across the other
 * and a crowded photo thins its labels out instead of burying itself under
 * leader lines. Pure: no DOM, no OSD.
 */
import { parseAnnotationBody } from './utils/annotationBody';
import { layoutSkyLabels, slatsOverlap, SKY_LABEL_ANGLE_DEG, type SkyLabel } from '$terrain/peakLabels';
import type { SkyPillPalette } from '$terrain/labelPills';

/** an annotation slat's leader at scale 1, from its box's top edge to the
 *  slat (shorter than a terrain slat's — the box is already the marker) */
export const ANNOTATION_LABEL_LEADER = 8;

/** The annotation look of the shared slat painter ($terrain/labelPills): an
 *  outline in the colour of the boxes the labels belong to — green, unless a
 *  pill brings its own `stroke` — and black on white for paper. */
export const ANNOTATION_PILL_PALETTE: SkyPillPalette = {
	leader: 'rgba(255,255,255,0.8)',
	pillPlace: 'rgba(0,0,0,0.78)',
	pillTerrain: 'rgba(0,0,0,0.78)',
	pillStroke: 'rgba(0,255,0,0.6)',
	text: '#fff'
};
export const ANNOTATION_PILL_PALETTE_PRINT: SkyPillPalette = {
	leader: 'rgba(0,0,0,0.65)',
	pillPlace: 'rgba(255,255,255,0.92)',
	pillTerrain: 'rgba(255,255,255,0.92)',
	pillStroke: 'rgba(0,0,0,0.45)',
	text: '#111'
};

/** longest label a pill shows; the full text stays in the annotation's menu */
export const LABEL_MAX_CHARS = 32;

export interface AnnotationLabel {
	/** what the pill shows (shortened) */
	label: string;
	/** the unshortened text, for assistive tech and name matching */
	full: string;
	/** "?" / "oops": the annotator's "don't know yet" — a box worth showing, a
	 * label worth nothing, so it is the last to get room */
	placeholder: boolean;
}

const PLACEHOLDER_RE = /^(\?+|oops)$/i;

export function shortenLabel(text: string, max = LABEL_MAX_CHARS): string {
	const chars = [...text];
	if (chars.length <= max) return text;
	return chars.slice(0, max - 1).join('').trimEnd() + '…';
}

/**
 * The label of an annotation body: its first TEXT segment — the name — and
 * not simply its first segment, which for a body that opens with a link or a
 * coordinate pair would put a URL on the photo. A body with no text at all
 * falls back to the link's short form, then to the coordinates.
 */
export function annotationLabel(body: string | null | undefined): AnnotationLabel | null {
	if (!body) return null;
	const items = parseAnnotationBody(body);
	const text = items.find((i) => i.type === 'text');
	const url = items.find((i) => i.type === 'url');
	const full = (text?.value ?? (url?.type === 'url' ? url.display : undefined) ?? items[0]?.value ?? '').trim();
	if (!full) return null;
	return { label: shortenLabel(full), full, placeholder: PLACEHOLDER_RE.test(full) };
}

/**
 * Farthest-first order: start from the heaviest point, then always take the
 * point farthest from everything taken so far. Every prefix of the result is
 * spread as evenly as the points allow, which is what a label priority needs
 * when nothing else ranks the labels — zoomed out, the few names that fit are
 * spread over the whole photo instead of bunching where the annotator
 * happened to start, and zooming in fills the gaps between them. Depends on
 * the points only (not on the view), so the order never changes under the
 * visitor. Returns indices into `pts`; ties go to the lower index.
 */
export function spreadOrder(pts: { x: number; y: number; weight?: number }[]): number[] {
	const n = pts.length;
	if (!n) return [];
	let next = 0;
	for (let i = 1; i < n; i++) if ((pts[i].weight ?? 0) > (pts[next].weight ?? 0)) next = i;
	const dist = new Float64Array(n).fill(Infinity);
	const taken = new Uint8Array(n);
	const order: number[] = [];
	for (;;) {
		order.push(next);
		taken[next] = 1;
		if (order.length === n) return order;
		const p = pts[next];
		let best = -1;
		for (let i = 0; i < n; i++) {
			if (taken[i]) continue;
			const d = (pts[i].x - p.x) ** 2 + (pts[i].y - p.y) ** 2;
			if (d < dist[i]) dist[i] = d;
			if (best < 0 || dist[i] > dist[best]) best = i;
		}
		next = best;
	}
}

/** A name reduced to what two spellings of it share: no diacritics, case,
 * spaces or punctuation ("Říčany" = "ricany"). */
export function normalizeName(name: string): string {
	return name
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]/gu, '');
}

export interface NamedSpan {
	name: string;
	x0: number;
	x1: number;
}

/**
 * "Is this name already on the photo, here?" — for dropping a terrain label
 * that an annotation already states. The same name far away along a panorama
 * is a different place (or a different view of it) and keeps its label.
 */
export function createNameIndex(spans: NamedSpan[]): (name: string, x: number, tolerance: number) => boolean {
	const byName = new Map<string, NamedSpan[]>();
	for (const s of spans) {
		const key = normalizeName(s.name);
		if (!key) continue;
		const list = byName.get(key);
		if (list) list.push(s);
		else byName.set(key, [s]);
	}
	return (name, x, tolerance) =>
		byName.get(normalizeName(name))?.some((s) => x >= s.x0 - tolerance && x <= s.x1 + tolerance) ?? false;
}

export interface ScreenRect {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

/**
 * Where an annotation's slat hangs: the top-centre of its box. While part of
 * the box is on screen the anchor slides along it to stay there — zoomed into
 * a large box whose top edge is above the view, the label rides down inside it
 * (never below its bottom) instead of leaving with the edge. `minY` is the
 * highest anchor whose whole slat still fits under whatever is above it.
 *
 * A box too short for that — a summit near the top of the frame — has no
 * anchor of its own that keeps the slat in view. Its label hangs under it
 * instead: the anchor is the box's bottom-right corner, and `drop` is how far
 * below that the slat has to start; from there it rises to the right of the
 * box, not across it. `drop` is 0 for every other box.
 *
 * A box wholly off screen keeps its plain anchor: it only takes part so that
 * the layout does not depend on the pan.
 */
export function slatAnchor(
	r: ScreenRect,
	W: number,
	H: number,
	minY: number,
	margin = 4
): { cx: number; cy: number; visible: boolean; drop: number } {
	const mid = (r.x0 + r.x1) / 2;
	const visible = r.x1 >= 0 && r.x0 <= W && r.y1 >= 0 && r.y0 <= H;
	if (!visible) return { cx: mid, cy: r.y0, visible, drop: 0 };
	const cy = r.y0 >= minY ? r.y0 : Math.min(minY, r.y1);
	const drop = Math.max(0, minY - cy);
	if (drop > 0) return { cx: Math.min(Math.max(r.x1, margin), W - margin), cy, visible, drop };
	const lo = Math.max(r.x0, margin);
	const hi = Math.min(r.x1, W - margin);
	return { cx: lo <= hi ? Math.min(Math.max(mid, lo), hi) : mid, cy, visible, drop };
}

/** The screen box around a placed slat (a rotated pill). */
export function slatBounds(l: SkyLabel): ScreenRect {
	const cos = Math.cos(l.angle);
	const sin = Math.sin(l.angle);
	// corners: origin, far end of the axis, and both lifted by the thickness
	const ax = l.pillW * cos;
	const ay = -l.pillW * sin;
	const nx = -l.pillH * sin;
	const ny = -l.pillH * cos;
	return {
		x0: l.ox + Math.min(0, ax, nx, ax + nx),
		y0: l.oy + Math.min(0, ay, ny, ay + ny),
		x1: l.ox + Math.max(0, ax, nx, ax + nx),
		y1: l.oy + Math.max(0, ay, ny, ay + ny)
	};
}

const rectsMeet = (a: ScreenRect, b: ScreenRect) => a.x1 >= b.x0 && a.x0 <= b.x1 && a.y1 >= b.y0 && a.y0 <= b.y1;

/** Does any of a placed slat fall on the canvas? (Its bounding box does.) */
export function slatOnCanvas(l: SkyLabel, W: number, H: number): boolean {
	return rectsMeet(slatBounds(l), { x0: 0, y0: 0, x1: W, y1: H });
}

/** Would a slat cover any of these (the QR tile of the print view, the
 *  toolbar, the title strip)? By its bounding box: generous, and cheap. */
export function slatMeetsAny(l: SkyLabel, rects: ScreenRect[]): boolean {
	if (!rects.length) return false;
	const box = slatBounds(l);
	return rects.some((r) => rectsMeet(box, r));
}

export interface ScaleRankInput {
	/** the label's anchor, in image pixels */
	x: number;
	y: number;
	/** its pill, and the leader from the anchor up to the slat — screen pixels */
	pillW: number;
	pillH: number;
	leader: number;
}

/**
 * From which zoom each label shows: for labels in priority order, the scale
 * (screen pixels per image pixel) below which a label is covered by one that
 * comes before it. Showing a label only from its scale on makes the layout
 * MONOTONE: zooming in adds labels and never takes one away.
 *
 * Placing greedily at every zoom is not: A hides B, C fits beside A; zoom in,
 * B clears A and appears — and now hides C, which was there a moment ago.
 * Here C waits for B from the start. That is the price, a label that would
 * have fitted for a while at a low zoom stays out until it can stay; it is a
 * small one when the order is spreadOrder's, in which a label's blockers are
 * (nearly always) labels that show before it does.
 *
 * Why this is a closed form and not a search: anchors move apart linearly
 * with the scale while pills keep their screen size, so two slats overlap
 * over one interval of scales, and a label's scale is the top of the last
 * such interval in which its blocker is itself showing. Independent of the
 * pan, and of the canvas. A label that shares its anchor with an earlier one
 * never clears it: Infinity.
 */
export function labelMinScales(labels: ScaleRankInput[], gap: number, angleDeg = SKY_LABEL_ANGLE_DEG): number[] {
	const angle = (angleDeg * Math.PI) / 180;
	const cos = Math.cos(angle);
	const sin = Math.sin(angle);
	// narrow (lo, hi) to the scales at which m·s + c lies inside (L, U)
	const clip = (lo: number, hi: number, m: number, c: number, L: number, U: number): [number, number] => {
		if (Math.abs(m) < 1e-12) return c > L && c < U ? [lo, hi] : [0, 0];
		const p = (L - c) / m;
		const q = (U - c) / m;
		return [Math.max(lo, Math.min(p, q)), Math.min(hi, Math.max(p, q))];
	};
	const out: number[] = new Array(labels.length);
	for (let i = 0; i < labels.length; i++) {
		const b = labels[i];
		let from = 0;
		for (let j = 0; j < i && from < Infinity; j++) {
			const a = labels[j];
			const dx = b.x - a.x;
			const dy = b.y - a.y;
			const dl = b.leader - a.leader;
			// b's origin in a's slat frame at scale s (the terms of slatsOverlap):
			// along = s·(dx·cos − dy·sin) + dl·sin, across = s·(dx·sin + dy·cos) − dl·cos
			let [lo, hi] = clip(0, Infinity, dx * cos - dy * sin, dl * sin, -(b.pillW + gap), a.pillW + gap);
			if (lo >= hi) continue;
			[lo, hi] = clip(lo, hi, dx * sin + dy * cos, -dl * cos, -(a.pillH + gap), b.pillH + gap);
			if (lo >= hi) continue;
			// covered over (lo, hi) — while a shows, which is from out[j] on
			if (hi > out[j] && hi > from) from = hi;
		}
		out[i] = from;
	}
	return out;
}

export interface RailBands {
	/** the photo's top and bottom edge on screen */
	photoTop: number;
	photoBottom: number;
	/** how far up and down the screen a rail label may reach */
	top: number;
	bottom: number;
}

/**
 * Rails: room for the labels that found none on the photo, in the empty
 * bands above and below it — what a panorama fitted to a window is mostly
 * made of. A rail label is the same slat on a longer leader: it starts on
 * the photo's top edge (or a tier above it, tiers a slat's pitch apart) and
 * its leader drops to the box; or it sits under the photo's bottom edge,
 * its far end just clear of it, the leader climbing to the box. Labels are
 * served in the order given, each taking the nearest free tier in the band
 * on its side of the photo's middle, then in the other band.
 *
 * `placed` are the slats already laid out, which rail slats keep clear of
 * like of each other; `avoid` are screen rectangles nothing may cover.
 * Returns the labels that found a place (not culled against the canvas, so
 * that a sideways pan does not reshuffle them).
 */
export function placeRailLabels<T extends { rect: ScreenRect; pillW: number; label: string; id?: string }>(
	labels: T[],
	placed: SkyLabel[],
	bands: RailBands,
	opts: { pillH: number; gap: number; angleDeg?: number; avoid?: ScreenRect[]; maxTiers?: number }
): (T & SkyLabel & { rail: 'top' | 'bottom' })[] {
	const angle = ((opts.angleDeg ?? SKY_LABEL_ANGLE_DEG) * Math.PI) / 180;
	const cos = Math.cos(angle);
	const sin = Math.sin(angle);
	const { pillH, gap } = opts;
	const avoid = opts.avoid ?? [];
	const maxTiers = opts.maxTiers ?? 16;
	// slats one above the other are clear of each other this far apart
	const pitch = (pillH + gap) / cos + 1;
	const edge = 4; // between the photo's edge and the nearest rail slat
	const out: (T & SkyLabel & { rail: 'top' | 'bottom' })[] = [];
	if (bands.photoTop - bands.top < pillH && bands.bottom - bands.photoBottom < pillH) return out;

	// the slats to keep clear of, by the columns of screen they stand in
	const CELL = 64;
	const columns = new Map<number, SkyLabel[]>();
	const span = (l: SkyLabel) => [
		Math.floor((l.ox - l.pillH * sin - gap) / CELL),
		Math.floor((l.ox + l.pillW * cos + gap) / CELL)
	];
	const add = (l: SkyLabel) => {
		const [c0, c1] = span(l);
		for (let c = c0; c <= c1; c++) {
			const col = columns.get(c);
			if (col) col.push(l);
			else columns.set(c, [l]);
		}
	};
	const taken = (l: SkyLabel) => {
		const [c0, c1] = span(l);
		for (let c = c0; c <= c1; c++) {
			if (columns.get(c)?.some((p) => slatsOverlap(p, l, gap))) return true;
		}
		return slatMeetsAny(l, avoid);
	};
	for (const p of placed) add(p);

	const middle = (bands.photoTop + bands.photoBottom) / 2;
	for (const label of labels) {
		const cx = (label.rect.x0 + label.rect.x1) / 2;
		// a slat's rise: how far above its origin its far end reaches
		const rise = label.pillW * sin + pillH * cos;
		const slots: { rail: 'top' | 'bottom'; cy: number; oy: number }[] = [];
		const above: typeof slots = [];
		const below: typeof slots = [];
		for (let t = 0; t < maxTiers; t++) {
			const oy = bands.photoTop - edge - t * pitch;
			if (oy - rise < bands.top) break;
			above.push({ rail: 'top', cy: label.rect.y0, oy });
		}
		for (let t = 0; t < maxTiers; t++) {
			const oy = bands.photoBottom + edge + rise + t * pitch;
			if (oy > bands.bottom) break;
			below.push({ rail: 'bottom', cy: label.rect.y1, oy });
		}
		if ((label.rect.y0 + label.rect.y1) / 2 <= middle) slots.push(...above, ...below);
		else slots.push(...below, ...above);
		for (const slot of slots) {
			const slat = { ...label, cx, cy: slot.cy, pillH, angle, ox: cx, oy: slot.oy, rail: slot.rail };
			if (taken(slat)) continue;
			// nor may its leader pass behind something: it would come out the
			// other side belonging to nothing
			const leader = { x0: cx, x1: cx, y0: Math.min(slot.cy, slot.oy), y1: Math.max(slot.cy, slot.oy) };
			if (avoid.some((r) => rectsMeet(leader, r))) continue;
			add(slat);
			out.push(slat);
			break;
		}
	}
	return out;
}

export interface BoxLabel {
	id: string;
	label: string;
	/** the box on screen */
	rect: ScreenRect;
	/** pill length along its axis */
	pillW: number;
}

/**
 * Labels for a handful of boxes where none may go missing — a review tool
 * (the admin graduation viewer) showing the one or two rectangles an edit is
 * about, not a crowded photo. Same slats, same placing as the zoom view:
 * each label rises from the top of its box (slatAnchor), first come first
 * served. One that would cover an earlier label hangs under its own box's
 * bottom-right corner instead; if even that is taken it is drawn in its
 * first place regardless — covered beats absent when someone is about to
 * approve what the label says. Only what reaches the canvas is returned.
 */
export function layoutBoxLabels<T extends BoxLabel>(
	boxes: T[],
	W: number,
	H: number,
	opts: { pillH: number; leader: number; gap: number; angleDeg?: number }
): (T & SkyLabel)[] {
	const angleDeg = opts.angleDeg ?? SKY_LABEL_ANGLE_DEG;
	const angle = (angleDeg * Math.PI) / 180;
	const sin = Math.sin(angle);
	const cos = Math.cos(angle);
	const layout = { pillH: opts.pillH, leader: opts.leader, gap: opts.gap, angleDeg, cull: false };
	const above = boxes.map((b) => {
		const a = slatAnchor(b.rect, W, H, opts.leader + b.pillW * sin + opts.pillH * cos + 2);
		return { ...b, cx: a.cx, cy: a.cy, leader: opts.leader - a.drop };
	});
	let placed = layoutSkyLabels(above, W, H, layout);
	const has = (id: string) => placed.some((p) => p.id === id);
	const missing = above.filter((b) => !has(b.id));
	if (missing.length) {
		// the slat starts a pill's thickness under the corner, so that it
		// rises past the box's right side instead of across the corner
		const below = missing.map((b) => ({
			...b,
			cx: Math.min(Math.max(b.rect.x1, 4), W - 4),
			cy: b.rect.y1,
			leader: -(opts.leader + opts.pillH)
		}));
		// the labels already placed are placed again first, identically
		placed = layoutSkyLabels([...above.filter((b) => has(b.id)), ...below], W, H, layout);
		for (const b of missing) {
			if (has(b.id)) continue;
			placed.push({ ...b, pillH: opts.pillH, angle, ox: b.cx, oy: b.cy - b.leader });
		}
	}
	return placed.filter((p) => slatOnCanvas(p, W, H));
}
