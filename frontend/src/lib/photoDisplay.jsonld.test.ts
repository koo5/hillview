import { describe, it, expect } from 'vitest';
import { buildPhotoImageJsonLd, pickLargestImage, pickOgImage, type PublicPhoto, type PhotoAnnotation } from './photoDisplay';
import { serializeJsonLd } from './jsonld';

const ann = (body: string): PhotoAnnotation =>
	({ id: 'a', body, owner_username: 'kolman.jindrich', created_at: '2026-06-03T00:00:00Z' }) as PhotoAnnotation;

// A real /api/photos/public/<uid> payload (captured from a prod-data copy):
// an all-rights-reserved panorama, no description, owned by 'test'.
const REAL_PHOTO = {
	id: 'f05d913a-0b1e-4276-aded-d61aaa9a77af',
	uid: 'hillview-f05d913a-0b1e-4276-aded-d61aaa9a77af',
	source: 'hillview',
	original_filename: '2026-05-11_100EOS5D_AAAB6107.tif',
	description: null,
	license: 'arr',
	latitude: 50.05299,
	longitude: 14.542728,
	bearing: 257.81,
	width: 8726,
	height: 5840,
	captured_at: '2026-05-11T11:34:14Z',
	uploaded_at: '2026-06-12T20:51:41.444796Z',
	owner_id: 'badb7364-efc7-437f-90be-9622841c5f45',
	owner_username: 'test',
	sizes: {
		full: { width: 8192, height: 5482, url: 'https://h/opt/full/x.webp' },
		'320': { width: 320, height: 214, url: 'https://h/opt/320/x.webp' },
		'1200': { width: 1200, height: 803, url: 'https://h/opt/1200/x.webp' },
		'2048': { width: 2048, height: 1370, url: 'https://h/opt/2048/x.webp' },
		'320_crop': { width: 320, height: 240, url: 'https://h/opt/320_crop/x.webp' }
	},
	user_rating: null,
	rating_counts: { thumbs_up: 0, thumbs_down: 0 },
	is_own_photo: false
} as unknown as PublicPhoto;

describe('buildPhotoImageJsonLd', () => {
	it('returns null when there is no photo', () => {
		expect(buildPhotoImageJsonLd(null)).toBeNull();
	});

	it('builds an ImageObject from a real payload', () => {
		const ld = buildPhotoImageJsonLd(REAL_PHOTO)!;
		expect(ld['@context']).toBe('https://schema.org');
		expect(ld['@type']).toBe('ImageObject');
		// name falls back to filename (no description/title yet)
		expect(ld.name).toBe('2026-05-11_100EOS5D_AAAB6107.tif');
		expect(ld.description).toBeUndefined();
	});

	it('picks the largest variant <= 2048 for contentUrl (not the 8192 full)', () => {
		const ld = buildPhotoImageJsonLd(REAL_PHOTO)!;
		expect(ld.contentUrl).toBe('https://h/opt/2048/x.webp');
		expect(ld.width).toBe(2048);
		expect(ld.height).toBe(1370);
	});

	it('picks a small, non-crop variant for thumbnailUrl', () => {
		const ld = buildPhotoImageJsonLd(REAL_PHOTO)!;
		expect(ld.thumbnailUrl).toBe('https://h/opt/320/x.webp');
	});

	it('marks the image as representative of its page', () => {
		expect(buildPhotoImageJsonLd(REAL_PHOTO)!.representativeOfPage).toBe(true);
	});

	it('names no separate image for an ordinary photo without large crops', () => {
		expect(buildPhotoImageJsonLd(REAL_PHOTO)!.image).toBeUndefined();
	});

	// The Dívčí hrady panorama's real renditions: every plain size is a ~15:1 strip
	it('gives a panorama crop-based thumbnail and representative image', () => {
		const pano = {
			...REAL_PHOTO,
			width: 157180,
			height: 10646,
			sizes: {
				'320': { width: 320, height: 21, url: 'https://h/opt/320/p.webp' },
				'320_crop': { width: 320, height: 240, url: 'https://h/opt/320_crop/p.webp' },
				'1200': { width: 1200, height: 81, url: 'https://h/opt/1200/p.webp' },
				'1200_crop': { width: 1200, height: 630, url: 'https://h/opt/1200_crop/p.webp' },
				'2048': { width: 2048, height: 138, url: 'https://h/opt/2048/p.webp' },
				'3840_crop': { width: 3840, height: 2016, url: 'https://h/opt/3840_crop/p.webp' },
				full: { width: 8192, height: 554, url: 'https://h/opt/full/p.webp' }
			}
		} as unknown as PublicPhoto;
		const ld = buildPhotoImageJsonLd(pano)!;
		// contentUrl stays the honest whole image
		expect(ld.contentUrl).toBe('https://h/opt/2048/p.webp');
		expect(ld.thumbnailUrl).toBe('https://h/opt/320_crop/p.webp');
		expect(ld.image).toBe('https://h/opt/3840_crop/p.webp');
		// without the large crop, the og-sized one
		const { '3840_crop': _, ...noLarge } = (pano as any).sizes;
		expect(buildPhotoImageJsonLd({ ...pano, sizes: noLarge } as PublicPhoto)!.image).toBe('https://h/opt/1200_crop/p.webp');
	});

	it('all-rights-reserved (arr): licensable by arrangement — acquire via /contact', () => {
		const ld = buildPhotoImageJsonLd(REAL_PHOTO)!;
		expect(ld.license).toBe('https://hillview.cz/licensing');
		expect(ld.acquireLicensePage).toBe('https://hillview.cz/contact');
	});

	it('reusable license (CC): free to use — acquire via /licensing', () => {
		const ld = buildPhotoImageJsonLd({ ...REAL_PHOTO, license: 'ccbysa4+osm' })!;
		expect(ld.license).toBe('https://hillview.cz/licensing');
		expect(ld.acquireLicensePage).toBe('https://hillview.cz/licensing');
	});

	it('includes geo and a creator with an absolute profile URL', () => {
		const ld = buildPhotoImageJsonLd(REAL_PHOTO)!;
		expect(ld.locationCreated).toEqual({
			'@type': 'Place',
			geo: { '@type': 'GeoCoordinates', latitude: 50.05299, longitude: 14.542728 }
		});
		expect(ld.creator).toEqual({
			'@type': 'Person',
			name: 'test',
			url: 'https://hillview.cz/users/badb7364-efc7-437f-90be-9622841c5f45'
		});
		expect(ld.creditText).toBe('test');
	});

	it('omits geo when coordinates are absent', () => {
		const ld = buildPhotoImageJsonLd({ ...REAL_PHOTO, latitude: null, longitude: null })!;
		expect(ld.locationCreated).toBeUndefined();
	});

	// where the CAMERA stood is locationCreated; contentLocation is what the image depicts
	it('puts the reverse-geocoded place name into locationCreated', () => {
		const ld = buildPhotoImageJsonLd({ ...REAL_PHOTO, place_name: 'Prosek, Praha' })!;
		expect(ld.locationCreated).toEqual({
			'@type': 'Place',
			name: 'Prosek, Praha',
			geo: { '@type': 'GeoCoordinates', latitude: 50.05299, longitude: 14.542728 }
		});
	});

	it('emits a name-only Place when geocoded but coordinates are missing', () => {
		const ld = buildPhotoImageJsonLd({
			...REAL_PHOTO, latitude: null, longitude: null, place_name: 'Prosek, Praha'
		})!;
		expect(ld.locationCreated).toEqual({ '@type': 'Place', name: 'Prosek, Praha' });
	});

	it('depicts the annotated landmarks that carry a position, and only those', () => {
		expect(buildPhotoImageJsonLd(REAL_PHOTO)!.contentLocation).toBeUndefined();
		const ld = buildPhotoImageJsonLd(REAL_PHOTO, [ann('Izomat|49.9561603N, 15.2874025E'), ann('Petřín')])!;
		expect(ld.contentLocation).toEqual([
			{ '@type': 'Place', name: 'Izomat', geo: { '@type': 'GeoCoordinates', latitude: 49.9561603, longitude: 15.2874025 } }
		]);
	});

	it('declares the image the main entity of its canonical page', () => {
		expect(buildPhotoImageJsonLd(REAL_PHOTO)!.mainEntityOfPage).toBe(
			'https://hillview.cz/photo/hillview-f05d913a-0b1e-4276-aded-d61aaa9a77af'
		);
	});

	it('surfaces a description when present', () => {
		const ld = buildPhotoImageJsonLd({ ...REAL_PHOTO, description: 'Panorama Prahy z Grebovky' })!;
		// name still falls back to filename (no title); description is its own field
		expect(ld.description).toBe('Panorama Prahy z Grebovky');
	});

	it('prefers title for name, keeping description separate', () => {
		const ld = buildPhotoImageJsonLd({
			...REAL_PHOTO,
			title: 'Grébovka',
			description: 'Panorama Prahy z Grébovky'
		})!;
		expect(ld.name).toBe('Grébovka');
		expect(ld.description).toBe('Panorama Prahy z Grébovky');
	});

	it('emits a copyright notice: taken-year + owner, "All rights reserved." for arr', () => {
		// REAL_PHOTO is arr, captured 2026, owned by 'test'
		expect(buildPhotoImageJsonLd(REAL_PHOTO)!.copyrightNotice).toBe(
			'© 2026 test. All rights reserved.'
		);
	});

	it('omits "All rights reserved." for a CC-licensed photo (copyright is not waived)', () => {
		const ld = buildPhotoImageJsonLd({ ...REAL_PHOTO, license: 'ccbysa4+osm' })!;
		expect(ld.copyrightNotice).toBe('© 2026 test');
	});

	it('falls back to the upload year when there is no taken date', () => {
		const ld = buildPhotoImageJsonLd({ ...REAL_PHOTO, captured_at: null })!;
		// uploaded_at is 2026-06-12
		expect(ld.copyrightNotice).toBe('© 2026 test. All rights reserved.');
	});

	it('drops the year when neither date is known, keeping the holder', () => {
		const ld = buildPhotoImageJsonLd({
			...REAL_PHOTO, license: 'ccbysa4+osm', captured_at: null, uploaded_at: null
		})!;
		expect(ld.copyrightNotice).toBe('© test');
	});

	it('omits copyrightNotice entirely for an ownerless photo', () => {
		const ld = buildPhotoImageJsonLd({ ...REAL_PHOTO, owner_username: null })!;
		expect(ld.copyrightNotice).toBeUndefined();
	});

	it('emits keywords when present, omits them when empty', () => {
		const withKw = buildPhotoImageJsonLd({
			...REAL_PHOTO,
			keywords: ['Gröbovka', 'Havlíčkovy sady']
		})!;
		expect(withKw.keywords).toEqual(['Gröbovka', 'Havlíčkovy sady']);
		expect(buildPhotoImageJsonLd({ ...REAL_PHOTO, keywords: [] })!.keywords).toBeUndefined();
		expect(buildPhotoImageJsonLd(REAL_PHOTO)!.keywords).toBeUndefined();
	});

	it('folds annotated landmark labels into keywords (deduped, placeholders/URLs dropped)', () => {
		const ld = buildPhotoImageJsonLd(REAL_PHOTO, [
			ann('Petřín'),
			ann('petřín'),
			ann('?'),
			ann('Praha Bubny|https://cs.wikipedia.org/wiki/Praha-Bubny')
		])!;
		expect(ld.keywords).toEqual(['Petřín', 'Praha Bubny']);
	});

	it('merges curator keywords with annotation labels, deduped across both', () => {
		const ld = buildPhotoImageJsonLd({ ...REAL_PHOTO, keywords: ['Praha'] }, [ann('praha'), ann('Petřín')])!;
		expect(ld.keywords).toEqual(['Praha', 'Petřín']);
	});

	it('name falls back to the first annotation before the filename', () => {
		const ld = buildPhotoImageJsonLd(REAL_PHOTO, [ann('Prosek Point')])!;
		expect(ld.name).toBe('Prosek Point');
	});
});

describe('pickOgImage', () => {
	it('without byte sizes, never the 1200 (a q97 portrait is ~1 MB, over WhatsApp\'s 600 KB)', () => {
		// REAL_PHOTO has no 1200_crop and no 640: the widest plain size <= 640 is the 320
		const og = pickOgImage(REAL_PHOTO);
		expect(og?.url).toBe('https://h/opt/320/x.webp');
		const with640 = {
			...REAL_PHOTO,
			sizes: { ...REAL_PHOTO.sizes, '640': { width: 640, height: 428, url: 'https://h/opt/640/x.webp' } }
		} as unknown as PublicPhoto;
		expect(pickOgImage(with640)?.url).toBe('https://h/opt/640/x.webp');
	});

	it('prefers the 1.91:1 crop when it exists', () => {
		const wide = {
			...REAL_PHOTO,
			sizes: {
				...REAL_PHOTO.sizes,
				'1200_crop': { width: 1200, height: 630, url: 'https://h/opt/1200_crop/x.webp' }
			}
		} as unknown as PublicPhoto;
		expect(pickOgImage(wide)?.url).toBe('https://h/opt/1200_crop/x.webp');
	});

	it('takes the worker\'s og card outright, and never shows it as a display image', () => {
		const withCard = {
			...REAL_PHOTO,
			sizes: {
				...REAL_PHOTO.sizes,
				'1200_crop': { width: 1200, height: 630, url: 'https://h/opt/1200_crop/x.webp', bytes: 280_000 },
				og: { width: 1200, height: 630, url: 'https://h/opt/og/x.webp', bytes: 190_000 }
			}
		} as unknown as PublicPhoto;
		expect(pickOgImage(withCard)?.url).toBe('https://h/opt/og/x.webp');
		expect(pickLargestImage(withCard)?.url).not.toBe('https://h/opt/og/x.webp');
	});

	it('never selects the detection-masked _llm variant', () => {
		const withLlm = {
			...REAL_PHOTO,
			sizes: {
				'640_llm': { width: 640, height: 427, url: 'https://h/opt/640_llm/x.webp' },
				'320': { width: 320, height: 214, url: 'https://h/opt/320/x.webp' }
			}
		} as unknown as PublicPhoto;
		// largest non-llm variant is 320, not the 640_llm analysis image
		expect(pickOgImage(withLlm)?.url).toBe('https://h/opt/320/x.webp');
	});

	it('takes the 640 of a legacy photo, and never skips to the 8192 full', () => {
		// ~10k photos predate the 1200 variant and carry a 1024 (a 590 KB JPEG
		// for one of them — just inside WhatsApp's limit; the 640 has margin).
		const legacy = {
			...REAL_PHOTO,
			sizes: {
				full: { width: 8192, height: 5482, url: 'https://h/opt/full/x.webp' },
				'1024': { width: 1024, height: 683, url: 'https://h/opt/1024/x.webp' },
				'640': { width: 640, height: 427, url: 'https://h/opt/640/x.webp' },
				'320': { width: 320, height: 214, url: 'https://h/opt/320/x.webp' }
			}
		} as unknown as PublicPhoto;
		expect(pickOgImage(legacy)?.url).toBe('https://h/opt/640/x.webp');
		const { '640': _a, '320': _b, ...only1024 } = (legacy as any).sizes;
		// every size over the cap: the smallest of them, not the 8192 full
		expect(pickOgImage({ ...legacy, sizes: only1024 } as PublicPhoto)?.url).toBe('https://h/opt/1024/x.webp');
	});

	// The Čakovice portrait that got no WhatsApp thumbnail, with the byte sizes
	// the worker now records (its real file sizes)
	const measured = (extra: Record<string, unknown> = {}) =>
		({
			...REAL_PHOTO,
			sizes: {
				'320': { width: 320, height: 427, url: 'https://h/opt/320/x.webp', bytes: 120_818 },
				'640': { width: 640, height: 853, url: 'https://h/opt/640/x.webp', bytes: 344_108 },
				'640_llm': { width: 640, height: 853, url: 'https://h/opt/640_llm/x.webp', bytes: 344_108 },
				'1200': { width: 1200, height: 1600, url: 'https://h/opt/1200/x.webp', bytes: 1_004_938 },
				full: { width: 3000, height: 4000, url: 'https://h/opt/full/x.webp', bytes: 1_543_468 },
				...extra
			}
		}) as unknown as PublicPhoto;

	it('with byte sizes: the widest under 600 KB when nothing card-sized fits 300 KB', () => {
		// 640 at 344 KB over the 320 at 120 KB: a 320 costs Facebook's large card
		expect(pickOgImage(measured())?.url).toBe('https://h/opt/640/x.webp');
	});

	it('with byte sizes: a card-sized image under 300 KB first, the crop winning a width tie', () => {
		const crop = { width: 1200, height: 630, url: 'https://h/opt/1200_crop/x.webp', bytes: 275_340 };
		expect(pickOgImage(measured({ '1200_crop': crop }))?.url).toBe('https://h/opt/1200_crop/x.webp');
		const light1200 = { width: 1200, height: 1600, url: 'https://h/opt/1200/x.webp', bytes: 275_340 };
		expect(pickOgImage(measured({ '1200_crop': crop, '1200': light1200 }))?.url).toBe('https://h/opt/1200_crop/x.webp');
	});

	it('with byte sizes over every budget: the smallest file', () => {
		const heavy = {
			...REAL_PHOTO,
			sizes: {
				'1200': { width: 1200, height: 1600, url: 'https://h/opt/1200/x.webp', bytes: 1_000_000 },
				full: { width: 3000, height: 4000, url: 'https://h/opt/full/x.webp', bytes: 1_500_000 }
			}
		} as unknown as PublicPhoto;
		expect(pickOgImage(heavy)?.url).toBe('https://h/opt/1200/x.webp');
	});
});

describe('serializeJsonLd', () => {
	it('escapes < so a malicious string cannot break out of the script tag', () => {
		const out = serializeJsonLd({ description: '</script><img src=x onerror=alert(1)>' });
		expect(out).not.toContain('</script>');
		expect(out).not.toContain('<img');
		// still valid JSON that parses back to the original string
		expect(JSON.parse(out).description).toBe('</script><img src=x onerror=alert(1)>');
	});
});
