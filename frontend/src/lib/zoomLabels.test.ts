import { describe, it, expect } from 'vitest';
import { layoutSkyLabels } from '$terrain/peakLabels';
import {
	annotationLabel,
	createNameIndex,
	LABEL_MAX_CHARS,
	normalizeName,
	shortenLabel,
	labelMinScales,
	layoutBoxLabels,
	placeRailLabels,
	slatAnchor,
	slatOnCanvas,
	spreadOrder
} from './zoomLabels';

describe('annotationLabel — what a pill says', () => {
	it('is the first text segment, the name', () => {
		expect(annotationLabel('Ještěd | https://example.org | 50.732N, 15.008E')).toEqual({
			label: 'Ještěd',
			full: 'Ještěd',
			placeholder: false
		});
	});

	it('skips a leading link or coordinate pair instead of printing it on the photo', () => {
		expect(annotationLabel('https://cs.wikipedia.org/wiki/Petřín | Petřín')?.label).toBe('Petřín');
		expect(annotationLabel('50.732N, 15.008E | Ještěd')?.label).toBe('Ještěd');
	});

	it('a body with no text falls back to the short form of its link, then to its coordinates', () => {
		expect(annotationLabel('https://www.openstreetmap.cz/#map=19/50.06/14.4')?.label).toBe('openstreetmap.cz');
		expect(annotationLabel('50.732N, 15.008E')?.label).toBe('50.732N, 15.008E');
	});

	it('marks the "don\'t know yet" bodies as placeholders', () => {
		expect(annotationLabel('?')?.placeholder).toBe(true);
		expect(annotationLabel(' ?? ')?.placeholder).toBe(true);
		expect(annotationLabel('Oops')?.placeholder).toBe(true);
		// a question is not a placeholder
		expect(annotationLabel('Rozvodna Řeporyje?')?.placeholder).toBe(false);
	});

	it('shortens a long name on the pill and keeps the whole of it for the menu', () => {
		const name = 'Kostel svatého Cyrila a Metoděje (Karlín)';
		const l = annotationLabel(name)!;
		expect(l.full).toBe(name);
		expect([...l.label]).toHaveLength(LABEL_MAX_CHARS);
		expect(l.label.endsWith('…')).toBe(true);
		expect(shortenLabel('short')).toBe('short');
	});

	it('has nothing to say for an empty body', () => {
		expect(annotationLabel('')).toBeNull();
		expect(annotationLabel(' | ')).toBeNull();
		expect(annotationLabel(null)).toBeNull();
	});
});

describe('spreadOrder — every prefix covers the photo', () => {
	it('starts from the heaviest point and then takes the farthest from all taken', () => {
		const pts = [0, 10, 20, 100, 55].map((x, i) => ({ x, y: 0, weight: i === 2 ? 9 : 1 }));
		// 20 (heaviest) → 100 (farthest) → 55 (35 from both… vs 0: 20) → 0 → 10
		expect(spreadOrder(pts)).toEqual([2, 3, 4, 0, 1]);
	});

	it('is a permutation, and stable for coincident points', () => {
		const pts = Array.from({ length: 50 }, (_, i) => ({ x: (i * 37) % 17, y: (i * 11) % 5 }));
		const order = spreadOrder(pts);
		expect([...order].sort((a, b) => a - b)).toEqual(pts.map((_, i) => i));
		expect(spreadOrder(pts)).toEqual(order);
		expect(spreadOrder([])).toEqual([]);
	});

	it('a prefix of a dense row is spread, not bunched at one end', () => {
		// 100 points one apart: the first five taken span the row
		const order = spreadOrder(Array.from({ length: 100 }, (_, i) => ({ x: i, y: 0 })));
		const first = order.slice(0, 5).sort((a, b) => a - b);
		expect(first[0]).toBeLessThanOrEqual(1);
		expect(first[4]).toBeGreaterThanOrEqual(98);
		for (let i = 1; i < first.length; i++) expect(first[i] - first[i - 1]).toBeGreaterThanOrEqual(20);
	});
});

describe('createNameIndex — a terrain label an annotation already states', () => {
	const named = createNameIndex([
		{ name: 'Říčany', x0: 1000, x1: 1100 },
		{ name: 'Tábor', x0: 5000, x1: 5050 }
	]);

	it('matches a name whatever its diacritics, case and punctuation', () => {
		expect(normalizeName(' Říčany! ')).toBe('ricany');
		expect(named('ricany', 1050, 0)).toBe(true);
		expect(named('RÍČANY', 1150, 60)).toBe(true); // within the tolerance of the box
	});

	it('the same name elsewhere along the panorama is another place', () => {
		expect(named('Říčany', 3000, 60)).toBe(false);
		expect(named('Klepec', 1050, 60)).toBe(false);
	});
});

describe('slatAnchor — where a label hangs on its box', () => {
	const W = 800;
	const H = 600;

	it('is the top-centre of a box that is comfortably in view', () => {
		expect(slatAnchor({ x0: 300, y0: 200, x1: 400, y1: 260 }, W, H, 100)).toEqual({ cx: 350, cy: 200, visible: true, drop: 0 });
	});

	it('rides down inside a box whose top is too near the canvas top, never below its bottom', () => {
		expect(slatAnchor({ x0: 300, y0: -400, x1: 400, y1: 500 }, W, H, 100)).toEqual({ cx: 350, cy: 100, visible: true, drop: 0 });
		expect(slatAnchor({ x0: 300, y0: 20, x1: 400, y1: 60 }, W, H, 100).cy).toBe(60);
	});

	it('a box too short to ride down in hangs its label under its bottom-right corner', () => {
		// 40 px short of room: the slat starts that far below the corner and
		// rises beside the box instead of leaving through the canvas top
		expect(slatAnchor({ x0: 300, y0: 20, x1: 400, y1: 60 }, W, H, 100)).toEqual({ cx: 400, cy: 60, visible: true, drop: 40 });
		// the corner itself stays on the canvas
		expect(slatAnchor({ x0: 700, y0: 20, x1: 900, y1: 60 }, W, H, 100).cx).toBe(W - 4);
	});

	it('slides along a wide box to stay on screen while part of the box is', () => {
		// the box runs off the left: its centre is off-canvas, the anchor is not
		expect(slatAnchor({ x0: -900, y0: 200, x1: 100, y1: 260 }, W, H, 100).cx).toBe(4);
		expect(slatAnchor({ x0: 700, y0: 200, x1: 1700, y1: 260 }, W, H, 100).cx).toBe(W - 4);
	});

	it('a box off screen keeps its plain anchor and says so', () => {
		expect(slatAnchor({ x0: -300, y0: 200, x1: -200, y1: 260 }, W, H, 100)).toEqual({ cx: -250, cy: 200, visible: false, drop: 0 });
	});
});

describe('slatOnCanvas', () => {
	const slat = (ox: number, oy: number) => ({
		label: 'X', cx: ox, cy: oy + 8, ox, oy, pillW: 100, pillH: 20, angle: Math.PI / 4
	});

	it('tells a slat that reaches the canvas from one that does not', () => {
		expect(slatOnCanvas(slat(400, 300), 800, 600)).toBe(true);
		// origin left of the canvas, the slat rises into it
		expect(slatOnCanvas(slat(-40, 300), 800, 600)).toBe(true);
		expect(slatOnCanvas(slat(-200, 300), 800, 600)).toBe(false);
		// origin below the bottom edge by more than it climbs
		expect(slatOnCanvas(slat(400, 700), 800, 600)).toBe(false);
	});
});

describe('a crowded panorama — the layout the zoom view runs', () => {
	// 150 annotation boxes 6 px apart along a strip, as a wide panorama looks
	// when it is fitted to the window
	const boxes = Array.from({ length: 150 }, (_, i) => ({ id: `a${i}`, x: 100 + i * 6, y: 300 }));
	const order = spreadOrder(boxes.map((b) => ({ x: b.x, y: b.y })));
	const candidates = (dx: number, scale = 1) =>
		order.map((i) => ({
			id: boxes[i].id,
			label: boxes[i].id,
			cx: boxes[i].x * scale + dx,
			cy: boxes[i].y,
			pillW: 90,
			pillH: 20,
			leader: 8
		}));
	const place = (dx: number, scale = 1) =>
		layoutSkyLabels(candidates(dx, scale), 1200, 600, { gap: 3, cull: false }).map((p) => p.id);

	it('labels what fits, spread over the whole strip', () => {
		const ids = place(0);
		// 900 px of strip at a 32.5 px pitch holds at most 28 slats
		expect(ids.length).toBeGreaterThan(12);
		expect(ids.length).toBeLessThanOrEqual(28);
		const xs = ids.map((id) => boxes[Number(id!.slice(1))].x).sort((a, b) => a - b);
		expect(xs[0]).toBeLessThan(200);
		expect(xs[xs.length - 1]).toBeGreaterThan(900);
	});

	it('panning does not change which annotations are labelled', () => {
		const ids = place(0);
		for (const dx of [-700, -333, 41, 512]) expect(place(dx)).toEqual(ids);
	});

	it('zooming in makes room for the rest', () => {
		expect(place(0, 2).length).toBeGreaterThan(place(0).length);
		expect(place(0, 8)).toHaveLength(boxes.length);
	});
});

describe('layoutBoxLabels — a review tool\'s few boxes, none unlabelled', () => {
	const W = 800;
	const H = 300;
	const opts = { pillH: 20, leader: 8, gap: 3 };
	const box = (id: string, x0: number, y0: number, x1: number, y1: number, pillW = 120) => ({
		id, label: id, rect: { x0, y0, x1, y1 }, pillW
	});
	// slats all rise at 45°: do two of them cover a common area?
	const overlap = (a: { ox: number; oy: number; pillW: number; pillH: number }, b: typeof a) => {
		const s = Math.SQRT1_2;
		const along = (b.ox - a.ox) * s - (b.oy - a.oy) * s;
		const across = -(b.ox - a.ox) * s - (b.oy - a.oy) * s;
		return along < a.pillW && along + b.pillW > 0 && across < a.pillH && across + b.pillH > 0;
	};

	it('a lone box carries its label on its top edge', () => {
		const [l] = layoutBoxLabels([box('proposed', 300, 200, 400, 260)], W, H, opts);
		expect(l).toMatchObject({ id: 'proposed', cx: 350, cy: 200, ox: 350, oy: 192 });
	});

	it('a reshape: the second label hangs under its box instead of covering the first', () => {
		// the current and the proposed rectangle of one annotation, nearly coincident
		const labels = layoutBoxLabels(
			[box('proposed', 300, 200, 400, 260), box('current', 304, 204, 396, 256)],
			W, H, opts
		);
		expect(labels.map((l) => l.id)).toEqual(['proposed', 'current']);
		const [first, second] = labels;
		expect(first.cy).toBe(200);
		// anchored at its own bottom-right corner, the slat starting below it
		expect(second).toMatchObject({ cx: 396, cy: 256 });
		expect(second.oy).toBeGreaterThan(second.cy);
		expect(overlap(first, second)).toBe(false);
	});

	it('never drops a label, even with nowhere left to put it', () => {
		const same = [0, 1, 2, 3].map((i) => box(`b${i}`, 300, 200, 400, 260));
		expect(layoutBoxLabels(same, W, H, opts).map((l) => l.id).sort()).toEqual(['b0', 'b1', 'b2', 'b3']);
	});

	it('keeps the label of a box at the top of the view on the canvas', () => {
		const [l] = layoutBoxLabels([box('top', 300, 2, 400, 30)], W, H, opts);
		// the slat's far end, its highest point, is still below the canvas top
		expect(l.oy - l.pillW * Math.SQRT1_2 - l.pillH * Math.SQRT1_2).toBeGreaterThanOrEqual(0);
	});

	it('leaves out what is nowhere near the canvas', () => {
		expect(layoutBoxLabels([box('away', -900, 100, -700, 160)], W, H, opts)).toEqual([]);
	});
});

describe('labelMinScales — zooming in never takes a label away', () => {
	// a panorama's worth of boxes: 160 anchors along a strip 20000 image px
	// wide, deterministic pseudo-random, in the order the zoom view ranks them
	let seed = 7;
	const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
	const pts = Array.from({ length: 160 }, () => ({ x: rnd() * 20000, y: 400 + rnd() * 500 }));
	const pillWs = pts.map(() => 40 + rnd() * 140);
	const order = spreadOrder(pts);
	const labels = order.map((i) => ({ id: `a${i}`, x: pts[i].x, y: pts[i].y, pillW: pillWs[i], pillH: 20, leader: 8 }));
	const GAP = 3;
	const minScales = labelMinScales(labels, GAP);
	const scales = Array.from({ length: 60 }, (_, k) => 0.05 * Math.pow(1.1, k)); // 0.05 … 13.8
	const at = (scale: number, eligible: (i: number) => boolean) =>
		layoutSkyLabels(
			labels.filter((_, i) => eligible(i)).map((l) => ({ id: l.id, label: l.id, cx: l.x * scale, cy: l.y * scale, pillW: l.pillW, pillH: l.pillH, leader: l.leader })),
			1200, 800, { gap: GAP, cull: false }
		).map((p) => p.id!);
	const lost = (eligible: (scale: number) => (i: number) => boolean) => {
		let n = 0;
		let prev = new Set<string>();
		for (const s of scales) {
			const now = new Set(at(s, eligible(s)));
			for (const id of prev) if (!now.has(id)) n++;
			prev = now;
		}
		return n;
	};

	it('placing greedily at every zoom does lose labels on the way in (what this is for)', () => {
		expect(lost(() => () => true)).toBeGreaterThan(0);
	});

	it('showing each label only from its own scale on loses none', () => {
		expect(lost((s) => (i) => s >= minScales[i])).toBe(0);
	});

	it('the labels due at a scale all fit there: nothing is left for the layouter to drop', () => {
		for (const s of [0.05, 0.2, 1, 4]) {
			const due = labels.filter((_, i) => s >= minScales[i]).length;
			expect(at(s, (i) => s >= minScales[i])).toHaveLength(due);
		}
	});

	it('costs few labels against the greedy layout at the same zoom', () => {
		for (const s of [0.05, 0.1, 0.3, 1]) {
			const greedy = at(s, () => true).length;
			const stable = at(s, (i) => s >= minScales[i]).length;
			expect(stable).toBeLessThanOrEqual(greedy);
			expect(stable).toBeGreaterThanOrEqual(greedy * 0.8);
		}
	});

	it('the first label shows at any zoom; one sharing its anchor with an earlier label never does', () => {
		const m = labelMinScales(
			[
				{ x: 100, y: 100, pillW: 80, pillH: 20, leader: 8 },
				{ x: 100, y: 100, pillW: 60, pillH: 20, leader: 8 },
				{ x: 5000, y: 100, pillW: 60, pillH: 20, leader: 8 }
			],
			GAP
		);
		expect(m[0]).toBe(0);
		expect(m[1]).toBe(Infinity);
		// 4900 image px apart: clear of each other from a small scale on
		expect(m[2]).toBeGreaterThan(0);
		expect(m[2]).toBeLessThan(0.05);
	});
});

describe('placeRailLabels — the bands above and below a panorama', () => {
	// a strip of photo across the middle of a 1000×600 screen
	const bands = { photoTop: 250, photoBottom: 350, top: 2, bottom: 598 };
	const opts = { pillH: 20, gap: 3 };
	const box = (id: string, x: number, y0 = 280, y1 = 300, pillW = 100) => ({
		id, label: id, pillW, rect: { x0: x - 10, y0, x1: x + 10, y1 }
	});
	const S = Math.SQRT1_2;
	const overlap = (a: { ox: number; oy: number; pillW: number; pillH: number }, b: typeof a) => {
		const along = (b.ox - a.ox) * S - (b.oy - a.oy) * S;
		const across = -(b.ox - a.ox) * S - (b.oy - a.oy) * S;
		return along < a.pillW && along + b.pillW > 0 && across < a.pillH && across + b.pillH > 0;
	};

	it('a label starts on the photo\'s top edge, its leader dropping to the box', () => {
		const [l] = placeRailLabels([box('a', 400)], [], bands, opts);
		expect(l).toMatchObject({ id: 'a', rail: 'top', cx: 400, cy: 280, ox: 400, oy: 246 });
	});

	it('a box in the lower half hangs its label under the photo, clear of its bottom edge', () => {
		const [l] = placeRailLabels([box('a', 400, 320, 340)], [], bands, opts);
		expect(l.rail).toBe('bottom');
		expect(l.cy).toBe(340);
		// the slat's far end, its highest point, is below the photo
		expect(l.oy - l.pillW * S - l.pillH * S).toBeGreaterThanOrEqual(350);
	});

	it('neighbours stack in tiers instead of covering each other', () => {
		const labels = placeRailLabels([0, 1, 2, 3, 4, 5].map((i) => box(`b${i}`, 400 + i * 4)), [], bands, opts);
		expect(labels).toHaveLength(6);
		expect(new Set(labels.map((l) => l.oy)).size).toBeGreaterThan(1);
		for (let i = 0; i < labels.length; i++)
			for (let j = i + 1; j < labels.length; j++) expect(overlap(labels[i], labels[j])).toBe(false);
	});

	it('keeps clear of what is already placed, and of what must not be covered', () => {
		const natural = { label: 'n', cx: 400, cy: 280, ox: 400, oy: 246, pillW: 100, pillH: 20, angle: Math.PI / 4 };
		const [l] = placeRailLabels([box('a', 400)], [natural], bands, opts);
		expect(overlap(natural, l)).toBe(false);
		// the whole top band is off limits: the bottom one takes it
		const [m] = placeRailLabels([box('a', 400)], [], bands, { ...opts, avoid: [{ x0: 0, y0: 0, x1: 1000, y1: 250 }] });
		expect(m.rail).toBe('bottom');
	});

	it('does not run a leader behind what must stay clear', () => {
		// a tile on the photo between the box and the band under it (the print
		// view's QR code): the label goes up instead, though its box is low
		const tile = { x0: 350, y0: 344, x1: 450, y1: 349 };
		const [l] = placeRailLabels([box('a', 400, 320, 340)], [], bands, { ...opts, avoid: [tile] });
		expect(l.rail).toBe('top');
	});

	it('takes as many as the bands hold, in the order given, and no more', () => {
		const many = Array.from({ length: 400 }, (_, i) => box(`c${i}`, 300 + i));
		const labels = placeRailLabels(many, [], bands, opts);
		expect(labels.length).toBeGreaterThan(20);
		expect(labels.length).toBeLessThan(400);
		expect(labels[0].id).toBe('c0');
	});

	it('does nothing where the photo fills the screen', () => {
		expect(placeRailLabels([box('a', 400)], [], { photoTop: 0, photoBottom: 600, top: 2, bottom: 598 }, opts)).toEqual([]);
	});
});
