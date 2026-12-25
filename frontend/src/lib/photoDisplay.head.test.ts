import { describe, it, expect } from 'vitest';
import {
	displayTitle,
	buildHeadTitle,
	buildHeadDescription,
	annotationTeaser,
	annotationsFromBodies,
	buildAnnotationSummary,
	titleUsesPlace,
	headTitleUsesPlace,
	compassPoint,
	annotationPlaces,
	firstAnnotationText,
	annotationKeywords,
	dedupeCaseInsensitive,
	parseUtcTimestamp,
	type PublicPhoto,
	type PhotoAnnotation
} from './photoDisplay';

// Minimal factories — only the fields the head/title helpers read.
const photo = (p: Partial<PublicPhoto>): PublicPhoto =>
	({
		title: null,
		description: null,
		original_filename: null,
		place_name: null,
		latitude: null,
		longitude: null,
		...p
	}) as unknown as PublicPhoto;

const ann = (body: string | null): PhotoAnnotation =>
	({ id: 'a', body, owner_username: 'kolman.jindrich', created_at: '2026-06-03T00:00:00Z' }) as PhotoAnnotation;

describe('displayTitle', () => {
	it('prefers an explicit title over everything', () => {
		expect(displayTitle(photo({ title: 'Havránka', description: 'd', original_filename: 'f.jpg' }), [ann('X')]))
			.toBe('Havránka');
	});

	it('uses the description when there is no title', () => {
		expect(displayTitle(photo({ description: 'Panorama Prahy z Havránky.' }))).toBe('Panorama Prahy z Havránky.');
	});

	it('prefers a landmark annotation over a raw camera filename', () => {
		expect(displayTitle(photo({ original_filename: '036A8750.webp' }), [ann('Prosek Point')]))
			.toBe('Prosek Point');
	});

	it('beats an emoji/garbage filename with the annotation', () => {
		expect(
			displayTitle(photo({ original_filename: '2025-08-10-20-31-37_↻🔸⟸🌤️.jpg' }), [
				ann('Partyzánská, elektrárna Holešovice')
			])
		).toBe('Partyzánská, elektrárna Holešovice');
	});

	it('skips placeholder annotations, then falls to the filename', () => {
		expect(displayTitle(photo({ original_filename: 'x.jpg' }), [ann('?'), ann('oops')])).toBe('x.jpg');
	});

	it('falls back to the first meaningful annotation past the placeholders', () => {
		expect(displayTitle(photo({ original_filename: 'x.jpg' }), [ann('?'), ann('Žižka')])).toBe('Žižka');
	});

	// An untitled photo takes its public title from the annotations, so a leading
	// coordinate segment must not become the <h1>/og:title.
	it('prefers the reverse-geocoded place over a camera filename, as "Photo in"', () => {
		// On /bestof this string is also the anchor text of the link to the photo's
		// page, so a filename there was describing that page as "036A8750.webp".
		// The place is where the camera stood, so a bare place name claimed the
		// frame was OF it (a random path shot outranked the Dívčí hrady panorama).
		expect(displayTitle(photo({ place_name: 'Dívčí hrady, Praha', original_filename: '036A8750.webp' })))
			.toBe('Photo in Dívčí hrady, Praha');
		// author-written text is a caption already and gets no place
		expect(
			displayTitle(photo({ title: 'Havířská Bouda -> jih', place_name: 'Sedlec, Kutná Hora', original_filename: 'x.jpg' }))
		).toBe('Havířská Bouda -> jih');
		// and the filename remains the last resort before 'Photo'
		expect(displayTitle(photo({ original_filename: 'x.jpg' }))).toBe('x.jpg');
	});

	it('a lone label proves nothing: still "Photo in", and the label stays out of the title', () => {
		// real single labels: the moon, a cat — or a landmark kilometres away
		expect(displayTitle(photo({ place_name: 'Radonice, Praha' }), [ann('měsíc')])).toBe('Photo in Radonice, Praha');
		expect(displayTitle(photo({ place_name: 'Sedlec, Kutná Hora' }), [ann('Chrám svaté Barbory')]))
			.toBe('Photo in Sedlec, Kutná Hora');
	});

	it('calls a photo with 2+ distinct labels a view from the place', () => {
		// was "Teplarna malesice — Zlíchov, Praha": the first of 26 labels headlining a view
		expect(
			displayTitle(photo({ place_name: 'Zlíchov, Praha' }), [ann('Teplarna malesice'), ann('ZEVO'), ann('Strojimport')])
		).toBe('View from Zlíchov, Praha');
	});

	it('counts distinct labels: duplicates, placeholders and coordinate-only bodies do not make a view', () => {
		const place = { place_name: 'Zlíchov, Praha' };
		expect(displayTitle(photo(place), [ann('Kupa'), ann('kupa')])).toBe('Photo in Zlíchov, Praha');
		expect(displayTitle(photo(place), [ann('Kupa'), ann('?'), ann('50.0387917N, 14.4259614E')]))
			.toBe('Photo in Zlíchov, Praha');
		// aliases in one annotation are one label
		expect(displayTitle(photo(place), [ann('Kupa|Kupa Kbely|https://x.cz')])).toBe('Photo in Zlíchov, Praha');
		expect(displayTitle(photo(place), [ann('Kupa'), ann('Rhea')])).toBe('View from Zlíchov, Praha');
	});

	it('skips a bare coordinate segment when borrowing a title from annotations', () => {
		expect(displayTitle(photo({ original_filename: 'x.jpg' }), [ann('49.9561603N, 15.2874025E|Izomat')]))
			.toBe('Izomat');
		expect(displayTitle(photo({ original_filename: 'x.jpg' }), [ann('49.9561603N, 15.2874025E')]))
			.toBe('x.jpg');
	});

	it('is backward-compatible for grid callers that pass no annotations', () => {
		expect(displayTitle(photo({ original_filename: 'x.jpg' }))).toBe('x.jpg');
		expect(displayTitle(photo({}))).toBe('Photo');
	});
});

describe('buildHeadTitle', () => {
	it('is the display title for untitled photos, with no site-name suffix', () => {
		expect(buildHeadTitle(photo({ original_filename: 'x.jpg' }), [ann('Prosek Point')])).toBe('Prosek Point');
		expect(buildHeadTitle(photo({ place_name: 'Dívčí hrady, Praha' }))).toBe('Photo in Dívčí hrady, Praha');
		// a description-only photo keeps its description as the whole title
		expect(buildHeadTitle(photo({ description: 'Panorama Prahy z Havránky.', place_name: 'Troja, Praha' })))
			.toBe('Panorama Prahy z Havránky.');
	});

	it('widens an author title to the place name when the place extends it', () => {
		expect(buildHeadTitle(photo({ title: 'Dívčí hrady', place_name: 'Dívčí hrady, Praha' }))).toBe('Dívčí hrady, Praha');
		// case-insensitive, but only at a ", " boundary
		expect(buildHeadTitle(photo({ title: 'dívčí hrady', place_name: 'Dívčí hrady, Praha' }))).toBe('Dívčí hrady, Praha');
		expect(buildHeadTitle(photo({ title: 'Praha', place_name: 'Praha 4, Praha' }))).toBe('Praha');
		// a place naming something else is not guessed into the title
		expect(buildHeadTitle(photo({ title: 'Chrám sv. Barbory', place_name: 'Sedlec, Kutná Hora' }))).toBe('Chrám sv. Barbory');
	});

	it('adds a short description as a subtitle, within the budget', () => {
		expect(
			buildHeadTitle(photo({ title: 'Dívčí hrady', description: 'pohled na Prahu', place_name: 'Dívčí hrady, Praha' }))
		).toBe('Dívčí hrady, Praha – pohled na Prahu');
		const long = 'Výhled na celé Polabí od Bezdězu po Sněžku za ideální dohlednosti';
		expect(buildHeadTitle(photo({ title: 'Kozí hřbety', description: long }))).toBe('Kozí hřbety');
		// a sentence's full stop is dropped, an ellipsis kept
		expect(buildHeadTitle(photo({ title: 'Vyšehrad -> sever', description: 'Panorama z Vyšehradu směrem na sever.' })))
			.toBe('Vyšehrad -> sever – Panorama z Vyšehradu směrem na sever');
		expect(buildHeadTitle(photo({ title: 'Havířská Bouda', description: 'Pohled na Kutnou Horu, Čáslav, ...' })))
			.toBe('Havířská Bouda – Pohled na Kutnou Horu, Čáslav, ...');
		// a description that repeats the title adds nothing
		expect(buildHeadTitle(photo({ title: 'Havránka', description: 'Havránka' }))).toBe('Havránka');
	});
});

describe('buildHeadDescription', () => {
	it('tops up a short description with the annotation aggregate', () => {
		expect(
			buildHeadDescription(
				photo({
					description: 'Panorama Prahy z Havránky.',
					place_name: 'Praha-Troja, Praha',
					latitude: 50.1197,
					longitude: 14.4219
				}),
				[ann('Petřín')]
			)
		).toBe('Panorama Prahy z Havránky. • Petřín');
	});

	it('leaves a snippet-filling description alone', () => {
		const long = 'Výhled na celé Polabí od Bezdězu po Sněžku, focené za ideální dohlednosti '
			+ 'krátce po přechodu studené fronty, kdy vzduch vyčistil severák.';
		expect(buildHeadDescription(photo({ description: long }), [ann('Petřín')])).toBe(long);
	});

	it('describes a photo with nothing but a place by when and which way, not by repeating the title', () => {
		expect(buildHeadDescription(photo({ place_name: 'Říčany', latitude: 49.9844, longitude: 14.6662 })))
			.toBe('Photo taken in Říčany.');
		expect(
			buildHeadDescription(
				photo({ place_name: 'Dívčí hrady, Praha', captured_at: '2026-03-22T17:04:52Z', bearing: 47 } as Partial<PublicPhoto>)
			)
		).toBe('Photo taken in Dívčí hrady, Praha on 2026-03-22, facing NE.');
		// the UTC date off the stamp, never the viewer's zone (server and client must agree)
		expect(buildHeadDescription(photo({ place_name: 'Praha', captured_at: '2026-03-22T23:30:00Z' } as Partial<PublicPhoto>)))
			.toBe('Photo taken in Praha on 2026-03-22.');
	});

	it('joins place name and annotation summary when there is no description', () => {
		expect(
			buildHeadDescription(photo({ place_name: 'Kaňk, Kutná Hora', latitude: 49.97, longitude: 15.28 }), [
				ann('Chrám svaté Barbory|https://cs.wikipedia.org/wiki/X'),
				ann('Kaufland')
			])
		).toBe('Kaňk, Kutná Hora — 2 labeled landmarks: Chrám svaté Barbory, Kaufland');
	});

	it('does not frame a lone label as landmarks', () => {
		expect(buildHeadDescription(photo({ place_name: 'Radonice, Praha' }), [ann('měsíc')])).toBe('Radonice, Praha — měsíc');
	});

	it('uses the annotation summary alone when there is no place name', () => {
		expect(buildHeadDescription(photo({}), [ann('Petřín')])).toBe('Petřín');
	});

	it('uses coordinates only as a last resort', () => {
		expect(buildHeadDescription(photo({ latitude: 50.1607, longitude: 14.5274 }))).toBe('50.1607, 14.5274');
	});

	it('has a generic fallback when nothing is known', () => {
		expect(buildHeadDescription(photo({}))).toBe('Photo on Hillview');
	});
});

describe('titleUsesPlace', () => {
	// Drives the ODbL credit: it must answer "is a place name on screen", not
	// "is one stored" — otherwise every photo with a title of its own would
	// still claim to be displaying OpenStreetMap data.
	it('is true only when the place actually reaches the title', () => {
		const place = 'Sedlec, Kutná Hora';
		expect(titleUsesPlace(photo({ place_name: place, original_filename: 'x.jpg' }))).toBe(true);
		expect(titleUsesPlace(photo({ place_name: place, title: 'Havířská Bouda' }))).toBe(false);
		expect(titleUsesPlace(photo({ place_name: place, description: 'Pohled na Kutnou Horu' }))).toBe(false);
	});

	it('stays true for generated "View from" titles', () => {
		expect(
			titleUsesPlace(photo({ place_name: 'Sedlec, Kutná Hora', original_filename: 'x.jpg' }), [
				ann('Chrám svaté Barbory'),
				ann('Kaufland')
			])
		).toBe(true);
	});

	it('is false when there is no place at all', () => {
		expect(titleUsesPlace(photo({ original_filename: 'x.jpg' }))).toBe(false);
		expect(titleUsesPlace(photo({}), [ann('Petřín')])).toBe(false);
	});
});

describe('headTitleUsesPlace', () => {
	it('is true only when the head title was widened to the place name', () => {
		expect(headTitleUsesPlace(photo({ title: 'Dívčí hrady', place_name: 'Dívčí hrady, Praha' }))).toBe(true);
		expect(headTitleUsesPlace(photo({ title: 'Chrám sv. Barbory', place_name: 'Sedlec, Kutná Hora' }))).toBe(false);
		expect(headTitleUsesPlace(photo({ place_name: 'Sedlec, Kutná Hora' }))).toBe(false);
	});
});

describe('compassPoint', () => {
	it('names 16 points, so nearby bearings stay distinguishable', () => {
		expect(compassPoint(0)).toBe('N');
		expect(compassPoint(47)).toBe('NE');
		expect(compassPoint(145)).toBe('SE');
		expect(compassPoint(156)).toBe('SSE');
		expect(compassPoint(359)).toBe('N');
		expect(compassPoint(-90)).toBe('W');
		expect(compassPoint(null)).toBe('');
	});
});

describe('annotationPlaces', () => {
	it('takes the landmarks that carry a position, wherever the pair sits', () => {
		expect(
			annotationPlaces([
				ann('Kostel svatého Štěpána (Malín) 49.966892, 15.305111'),
				ann('Izomat|49.9561603N, 15.2874025E'),
				ann('Petřín'),
				ann('https://cs.wikipedia.org/wiki/X|Kupa'),
				ann('50.1, 14.4')
			])
		).toEqual([
			{ name: 'Kostel svatého Štěpána (Malín)', latitude: 49.966892, longitude: 15.305111 },
			{ name: 'Izomat', latitude: 49.9561603, longitude: 15.2874025 }
		]);
	});

	it('dedupes by name', () => {
		expect(annotationPlaces([ann('Izomat|49.9561603N, 15.2874025E'), ann('izomat|49.9562000N, 15.2875000E')])).toHaveLength(1);
	});
});

describe('buildAnnotationSummary', () => {
	it('counted: says what the list is, and ends in an ellipsis instead of +N', () => {
		const anns = [ann('Petřín'), ann('Vyšehrad'), ann('Žižkov'), ann('Ládví')];
		expect(buildAnnotationSummary(anns, 150, { counted: true })).toBe('4 labeled landmarks: Petřín, Vyšehrad, Žižkov, Ládví');
		// the prefix ("4 labeled landmarks: " = 21) comes out of the budget
		expect(buildAnnotationSummary(anns, 21 + 18, { counted: true })).toBe('4 labeled landmarks: Petřín, Vyšehrad, …');
		// uncounted
		expect(buildAnnotationSummary(anns, 18)).toBe('Petřín, Vyšehrad +2');
	});

	it('counted: a single label stays a bare label', () => {
		expect(buildAnnotationSummary([ann('Petřín')], 150, { counted: true })).toBe('Petřín');
	});

	it('leads with labels whose annotation carries a reference link', () => {
		expect(
			buildAnnotationSummary([
				ann('Kaufland'),
				ann('Chrám svaté Barbory|https://cs.wikipedia.org/wiki/X'),
				ann('Izomat')
			])
		).toBe('Chrám svaté Barbory, Kaufland, Izomat');
	});

	it('packs into the budget and counts the rest as +N', () => {
		expect(buildAnnotationSummary([ann('Petřín'), ann('Vyšehrad'), ann('Žižkov')], 18)).toBe(
			'Petřín, Vyšehrad +1'
		);
	});

	it('always takes at least one label, even over budget', () => {
		expect(buildAnnotationSummary([ann('Kostel Nanebevzetí Panny Marie')], 10)).toBe(
			'Kostel Nanebevzetí Panny Marie'
		);
	});

	it('skips placeholders and coordinate-only bodies, dedupes case-insensitively', () => {
		expect(
			buildAnnotationSummary([
				ann('?'),
				ann('49.9561603N, 15.2874025E'),
				ann('Petřín'),
				ann('petřín')
			])
		).toBe('Petřín');
	});

	it('strips an embedded position from the name slot', () => {
		expect(buildAnnotationSummary([ann('Kostel svatého Štěpána (Malín) 49.966892, 15.305111')])).toBe(
			'Kostel svatého Štěpána (Malín)'
		);
	});

	it('is empty for no usable labels', () => {
		expect(buildAnnotationSummary([])).toBe('');
		expect(buildAnnotationSummary([ann(null), ann('?')])).toBe('');
	});
});

describe('annotationTeaser', () => {
	const many = [
		'?',
		'id=vcelka',
		...Array.from({ length: 30 }, (_, i) => `Landmark number ${i}`),
		'Petřín|https://cs.wikipedia.org/wiki/X'
	];

	it('is a short list, linked labels first, without id= labels', () => {
		const teaser = annotationTeaser(many);
		expect(teaser[0]).toBe('Petřín');
		expect(teaser.join(', ').length).toBeLessThanOrEqual(90);
		expect(teaser).not.toContain('id=vcelka');
	});

	it('gives the same list for its own output', () => {
		const teaser = annotationTeaser(many);
		expect(annotationTeaser(teaser)).toEqual(teaser);
	});

	it('keeps uncertain labels', () => {
		expect(annotationTeaser(['kojetice?'])).toEqual(['kojetice?']);
	});

	it('keeps two over-long labels, so the generated title stays "View from"', () => {
		const bodies = ['a'.repeat(100), 'b'.repeat(100), 'c'];
		const teaser = annotationTeaser(bodies);
		expect(teaser).toHaveLength(2);
		const p = photo({ place_name: 'Zlíchov, Praha' });
		expect(displayTitle(p, annotationsFromBodies(teaser))).toBe(displayTitle(p, annotationsFromBodies(bodies)));
	});

	it('is empty when no label is usable', () => {
		expect(annotationTeaser(['?', 'id=x'])).toEqual([]);
		expect(annotationTeaser(undefined)).toEqual([]);
	});
});

describe('firstAnnotationText', () => {
	it('returns the first text segment, skipping a leading URL segment', () => {
		expect(firstAnnotationText([ann('https://cs.wikipedia.org/wiki/X|Husův sbor')])).toBe('Husův sbor');
	});
	it('returns empty string when there is nothing meaningful', () => {
		expect(firstAnnotationText([ann(null), ann('?'), ann('')])).toBe('');
	});
});

describe('annotationKeywords', () => {
	it('collects distinct labels, dropping placeholders and de-duplicating case-insensitively', () => {
		const labels = annotationKeywords([
			ann('Průmyslový palác'),
			ann('průmyslový palác'),
			ann('PRŮMYSLOVÝ PALÁC'),
			ann('?'),
			ann('oops'),
			ann('Žižka')
		]);
		expect(labels).toEqual(['Průmyslový palác', 'Žižka']);
	});

	it('keeps text segments of a piped body but drops the URL segment', () => {
		expect(annotationKeywords([ann('Praha Bubny|https://cs.wikipedia.org/wiki/Praha-Bubny')]))
			.toEqual(['Praha Bubny']);
		expect(annotationKeywords([ann('vysehrad|Grand Hotel Prague Towers')]))
			.toEqual(['vysehrad', 'Grand Hotel Prague Towers']);
	});

	it('ignores empty/null bodies', () => {
		expect(annotationKeywords([ann(null), ann('')])).toEqual([]);
		expect(annotationKeywords()).toEqual([]);
	});

	// Annotators pin a landmark's position as its own segment, in whichever format
	// the picker handed them. Those say nothing about what is in the frame — on a
	// densely annotated pano they were ~half of the emitted keywords.
	it('drops bare coordinate segments but keeps the label beside them', () => {
		expect(annotationKeywords([ann('Vhs|49.95406134617877, 15.290764675932335')])).toEqual(['Vhs']);
		expect(annotationKeywords([ann('vodojem (Jakub)|49.9541936N, 15.3444286E')])).toEqual(['vodojem (Jakub)']);
		expect(annotationKeywords([ann('TJ Sokol Malín|49.9714 15.3035')])).toEqual(['TJ Sokol Malín']);
		expect(annotationKeywords([ann('49.9561603N, 15.2874025E')])).toEqual([]);
	});
});

describe('parseUtcTimestamp', () => {
	it('treats an offset-less string as UTC, not viewer-local', () => {
		expect(parseUtcTimestamp('2026-06-21T13:29:13').getTime()).toBe(
			Date.UTC(2026, 5, 21, 13, 29, 13)
		);
	});

	it('leaves an explicit Z or offset alone', () => {
		expect(parseUtcTimestamp('2026-06-21T13:29:13.000000Z').getTime()).toBe(
			Date.UTC(2026, 5, 21, 13, 29, 13)
		);
		expect(parseUtcTimestamp('2026-06-21T13:29:13+02:00').getTime()).toBe(
			Date.UTC(2026, 5, 21, 11, 29, 13)
		);
	});
});

describe('dedupeCaseInsensitive', () => {
	it('keeps first casing and order, drops empties and case-dupes', () => {
		expect(dedupeCaseInsensitive(['Praha', 'praha', 'B', '', '  ', 'b'])).toEqual(['Praha', 'B']);
	});
});
