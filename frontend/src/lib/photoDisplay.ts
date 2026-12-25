import { HILLVIEW_BASE_URL, constructUserProfileUrl } from './urlUtilsServer';
import { firstCoords, isCoordsOnly, splitOnCoords } from './utils/coordParser';
import { parseInstant, formatDate as isoFormatDate, formatDateTimeZoned } from './dateUtils';

export interface PhotoSize {
	url: string;
	width: number;
	height: number;
	path?: string;
	// Encoded file size, recorded by the worker since 2026-12-10 (_publish_webp);
	// absent on older rows. See pickOgImage.
	bytes?: number;
}

/** One card of the "best photos around" strip (GET /api/bestof/near/{id}). */
export interface NearbyPhoto {
	id: string;
	uid: string;
	title: string | null;
	description: string | null;
	place_name: string | null;
	original_filename: string | null;
	latitude: number | null;
	longitude: number | null;
	bearing: number | null;
	// card renditions only: 320_crop, 320
	sizes: Record<string, PhotoSize>;
	score: number;
	distance_m: number | null;
	// effective annotation bodies, so the card's generated title matches the photo's own page
	annotations: string[];
}

/** "400 m" / "2.3 km" — how far a nearby photo is. */
export function formatDistance(meters: number | null | undefined): string {
	if (meters == null) return '';
	return meters < 1000 ? `${Math.round(meters / 10) * 10} m` : `${(meters / 1000).toFixed(1)} km`;
}

const COMPASS_POINTS = [
	'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
	'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'
];

/**
 * 16-point compass direction of a bearing in degrees ("SE", "SSE"), or '' when
 * unknown. Sixteen, not eight: panoramas shot from one spot are often a few
 * tens of degrees apart (145° and 156° are both "SE" on eight points).
 */
export function compassPoint(bearing: number | null | undefined): string {
	if (bearing == null || !Number.isFinite(bearing)) return '';
	const normalized = ((bearing % 360) + 360) % 360;
	return COMPASS_POINTS[Math.round(normalized / 22.5) % 16];
}

export interface PublicPhoto {
	id: string;
	uid: string;
	source?: string;
	original_filename: string | null;
	title?: string | null;
	description: string | null;
	keywords?: string[] | null;
	place_name?: string | null;
	license?: string | null;
	license_granted?: string | null;
	panoramax_share?: boolean;
	panoramax_approved?: boolean;
	is_public?: boolean;
	featured?: boolean;
	bestof_eligible?: boolean;
	latitude: number | null;
	longitude: number | null;
	bearing: number | null;
	altitude?: number | null;
	// Radius in metres the device reported for its fix, to 0.1 m; absent before 2026-09-13.
	location_accuracy_m?: number | null;
	width: number | null;
	height: number | null;
	captured_at: string | null;
	uploaded_at: string | null;
	processing_status?: string;
	sizes: Record<string, PhotoSize> | null;
	owner_id: string | null;
	owner_username: string | null;
	user_rating: 'thumbs_up' | 'thumbs_down' | null;
	rating_counts: { thumbs_up: number; thumbs_down: number };
	is_own_photo: boolean;
}

export interface PhotoAnnotation {
	id: string;
	photo_id?: string;
	user_id?: string;
	body: string | null;
	target?: unknown;
	owner_username: string | null;
	created_at: string | null;
	is_current?: boolean;
	event_type?: string;
}

/** One row of a photo's licence trail as GET /photos/{id}/license-history
 *  returns it to an anonymous caller — the public part of the audit: which
 *  grant, from when, and whether the rights-holder made the change. */
export interface PhotoLicenseChange {
	old_license: string | null;
	new_license: string | null;
	actor_was_owner: boolean;
	created_at: string;
	cause?: string;
	/** Grant-trail rows only: the grant ids (old/new_license read as public names). */
	old_grant?: string | null;
	new_grant?: string | null;
}

export type AnnotationBodySegment =
	| { kind: 'text'; value: string }
	| { kind: 'link'; value: string };

export function getDisplayImageUrl(photo: { sizes: Record<string, PhotoSize> | null }): string {
	// Largest real variant up to 2048 — good quality without loading an 8192px
	// original for the detail <img>. Data-driven (see pickLargestImage).
	return pickLargestImage(photo, 2048)?.url ?? '';
}

// Non-display variants excluded from real-image selection:
//   *_crop — aspect-cropped social/grid thumbnails (320_crop, 1200_crop)
//   *_llm  — detection-masked image rendered for LLM analysis, never shown
//   og     — the byte-budgeted share card (see pickOgImage)
function isDisplayVariant(key: string): boolean {
	return !key.includes('crop') && !key.includes('llm') && key !== 'og';
}

/**
 * Largest real (non-crop, non-llm) image variant whose width is <= maxWidth, by
 * actual stored dimensions — not a hardcoded key order. Falls back to the
 * smallest variant if every one exceeds the cap. Returns null if no sizes.
 *
 * Picks by actual dimensions rather than a curated key list, so it stays
 * correct no matter which keys a photo carries (the worker's set drifts across
 * versions), and the cap keeps us from handing an 8192px panorama to a crawler.
 */
export function pickLargestImage(
	photo: { sizes: Record<string, PhotoSize> | null },
	maxWidth = Infinity
): PhotoSize | null {
	if (!photo.sizes) return null;
	const variants = Object.entries(photo.sizes)
		.filter(([key, v]) => v && typeof v.width === 'number' && isDisplayVariant(key))
		.map(([, v]) => v);
	if (!variants.length) return null;
	const capped = variants.filter((v) => v.width <= maxWidth);
	if (capped.length) return capped.reduce((best, v) => (v.width > best.width ? v : best));
	// every variant is over the cap: the smallest of them, as documented above
	// (this used to return the LARGEST — an 8192 'full' — never hit while a 320
	// existed, but wrong for any cap below the smallest stored width)
	return variants.reduce((best, v) => (v.width < best.width ? v : best));
}

// og:image byte budget. WhatsApp drops a link-preview image over 600 KB (its
// documented limit; a 590,796-byte JPEG still previewed) — folk wisdom says
// ~300 KB is safer. A 1200 px portrait WebP at the worker's q97 is ~1 MB, and
// every ordinary photo shared from the map got no thumbnail. Facebook's large
// card wants >= 600 px wide (OG_CARD_WIDTH), WhatsApp >= 300 px.
const OG_SOFT_BYTES = 300_000;
const OG_HARD_BYTES = 600_000;
const OG_MIN_WIDTH = 300;
const OG_CARD_WIDTH = 600;
// Without recorded sizes: the widest plain rendition this is safe for. The
// 640 of a dense 640×853 portrait is 344 KB; the 1200 of the same photo 1 MB.
const OG_UNMEASURED_MAX_WIDTH = 640;

/**
 * og:image selection — the image a share card (WhatsApp, Facebook, Mastodon)
 * shows for a photo. Candidates: the 1.91:1 social-card crop (1200x630, which
 * the worker makes for wide-enough images — the card's own shape) and the
 * plain renditions at least OG_MIN_WIDTH wide; never the _llm analysis image,
 * the grid/image-search crops, or a multi-MB original.
 *
 * With the worker's recorded byte sizes: the widest card-sized (>= 600 px)
 * candidate under the soft budget; else the widest under the documented hard
 * one — a 640 at 344 KB beats a 320 at 120 KB, which would cost Facebook's
 * large card for a margin WhatsApp does not need; else the smallest file. The
 * crop wins a tie in width. Without them (rows from before 2026-12-10): the crop if there is
 * one — panorama crops are mostly sky and stay ~275 KB — else the widest plain
 * rendition up to OG_UNMEASURED_MAX_WIDTH.
 *
 * Data-driven rather than a fixed key list because the worker's size set drifts
 * across versions — the photos table still holds legacy 1024/640/1600/50 keys
 * alongside current ones — so any hardcoded preference list silently rots.
 * The only implementation: the backend's twin went with GET /photos/share.
 *
 * All of the above is for rows without the worker's 'og' variant (photos
 * processed before it existed): that one is made for this — 1.91:1 for every
 * photo, encoded under the soft budget — and wins outright.
 */
export function pickOgImage(
	photo: { sizes: Record<string, PhotoSize> | null }
): PhotoSize | null {
	if (!photo.sizes) return null;
	const card = photo.sizes['og'];
	// (the worker steps quality down to the soft budget; a card still over the
	// hard one — an image no quality step tamed — falls through to the rest)
	if (card?.url && typeof card.width === 'number' && !((card.bytes ?? 0) > OG_HARD_BYTES)) return card;
	const candidates = Object.entries(photo.sizes)
		.filter(([key, v]) => v && typeof v.width === 'number' && v.url && (key === '1200_crop' || isDisplayVariant(key)))
		.map(([key, v]) => ({ key, v }))
		.filter(({ v }) => v.width >= OG_MIN_WIDTH);
	const measured = candidates.filter(({ v }) => typeof v.bytes === 'number');
	if (measured.length && measured.length === candidates.length) {
		const widest = (pool: typeof measured) =>
			pool.reduce((best, c) =>
				c.v.width > best.v.width || (c.v.width === best.v.width && c.key === '1200_crop') ? c : best
			).v;
		const soft = measured.filter(({ v }) => v.width >= OG_CARD_WIDTH && (v.bytes as number) <= OG_SOFT_BYTES);
		if (soft.length) return widest(soft);
		const hard = measured.filter(({ v }) => (v.bytes as number) <= OG_HARD_BYTES);
		if (hard.length) return widest(hard);
		return measured.reduce((best, c) => ((c.v.bytes as number) < (best.v.bytes as number) ? c : best)).v;
	}
	return photo.sizes['1200_crop'] ?? pickLargestImage(photo, OG_UNMEASURED_MAX_WIDTH);
}

/** Smallest variant by actual width — a real thumbnail. Null if no sizes.
 * Crops are fine thumbnails; the _llm analysis image is never shown, so skip it. */
export function pickSmallestImage(
	photo: { sizes: Record<string, PhotoSize> | null }
): PhotoSize | null {
	if (!photo.sizes) return null;
	const variants = Object.entries(photo.sizes)
		.filter(([key, v]) => v && typeof v.width === 'number' && !key.includes('llm'))
		.map(([, v]) => v);
	if (!variants.length) return null;
	return variants.reduce((best, v) => (v.width < best.width ? v : best));
}

/**
 * Human-readable copyright notice for the ImageObject's `copyrightNotice` — the
 * field Google's Image Metadata report flags when absent. Names the owner and,
 * when a date is known, the year (taken date, falling back to upload date).
 *
 * Every Hillview photo stays under its owner's copyright: 'arr' reserves all
 * rights (Hillview's OSM mapping grant on top of it is a licence, not a waiver),
 * and CC BY-SA *licenses* the photo without waiving copyright — so a '©' notice
 * is correct for both. Only 'arr' gets the "All rights reserved." tail;
 * appending it to a CC photo would contradict the licence it grants.
 *
 * Returns undefined for an ownerless photo (owner_username null) so
 * JSON.stringify drops the field rather than emitting a holder-less '©'.
 */
export function buildCopyrightNotice(photo: {
	owner_username: string | null;
	license?: string | null;
	captured_at?: string | null;
	uploaded_at?: string | null;
}): string | undefined {
	if (!photo.owner_username) return undefined;
	const stamp = photo.captured_at || photo.uploaded_at;
	const year = stamp ? new Date(stamp).getUTCFullYear() : NaN;
	const holder = Number.isNaN(year)
		? `© ${photo.owner_username}`
		: `© ${year} ${photo.owner_username}`;
	return photo.license === 'arr' ? `${holder}. All rights reserved.` : holder;
}

/**
 * Builds a schema.org ImageObject for a public photo, suitable for a JSON-LD
 * <script>. Returns null when there's no photo. Fields we can't vouch for are
 * left undefined so JSON.stringify drops them.
 *
 * Kept a pure function (rather than inline in the page) so it can be unit-tested
 * against real API payloads.
 */
export function buildPhotoImageJsonLd(
	photo: PublicPhoto | null,
	annotations: PhotoAnnotation[] = []
): Record<string, unknown> | null {
	if (!photo) return null;
	// contentUrl: highest-res variant we'd hand a crawler (capped below 'full',
	// which can be 8192px for panoramas). thumbnailUrl: the smallest.
	const content = pickLargestImage(photo, 2048);
	// A panorama's plain renditions are strips (2048×138 for Dívčí hrady): a
	// search-result thumbnail cut from one is a sliver of sky, so for those the
	// thumbnail is the 4:3 crop and the page names its 1.9:1 crop as the image
	// that represents it. Google Images had credited exactly that crop to
	// /bestof (via its serialized load data), and showed no result thumbnail
	// for the panorama's own page. Ordinary photos keep their plain renditions.
	const isStrip = !!content && content.height > 0 && content.width / content.height > 2;
	const thumb = (isStrip && photo.sizes?.['320_crop']) || pickSmallestImage(photo);
	const representative = photo.sizes?.['3840_crop'] ?? photo.sizes?.['1200_crop'] ?? null;
	// Every Hillview photo carries governing terms — either a reusable license
	// (CC BY-SA + OSM) or 'arr' (all rights reserved apart from the same OSM
	// mapping grant, i.e. licensable for anything else only by arranging it
	// with the owner) — so all are eligible for the Licensable badge, which
	// needs `license`. The acquire path is what differs: a reusable licence is
	// free (follow the terms on /licensing), while 'arr' must be negotiated via
	// /contact. Both point `license` at /licensing, which spells the grant out.
	const license = photo.license || null;
	const isArr = license === 'arr';
	const licensePage = `${HILLVIEW_BASE_URL}/licensing`;
	const contactPage = `${HILLVIEW_BASE_URL}/contact`;
	const hasGeo = photo.latitude != null && photo.longitude != null;
	// Two different places, and schema.org keeps them apart: locationCreated is
	// where the work was made — the camera: the reverse-geocoded area it stood in
	// plus its coordinates, either part may be absent — and contentLocation is
	// what the image DEPICTS. They used to share contentLocation, so the Dívčí
	// hrady panorama claimed to depict Dívčí hrady; it shows Prague, FROM there.
	// The depicted places are the annotated landmarks that carry a position.
	const place =
		photo.place_name || hasGeo
			? {
					'@type': 'Place',
					name: photo.place_name || undefined,
					geo: hasGeo
						? { '@type': 'GeoCoordinates', latitude: photo.latitude, longitude: photo.longitude }
						: undefined
				}
			: undefined;
	// keywords: any curator-set keywords, plus the distinct landmark labels the
	// annotations name — deduped case-insensitively across both. These describe
	// what's actually in the frame (a topical/geographic signal for the image),
	// so a densely-annotated Prague pano reads unambiguously as a view *of Prague*.
	const depicted = annotationPlaces(annotations);
	const keywords = dedupeCaseInsensitive([
		...(photo.keywords ?? []),
		...annotationKeywords(annotations)
	]);
	return {
		'@context': 'https://schema.org',
		'@type': 'ImageObject',
		// The page's main entity is this image, so `image` below is "an image on
		// the main entity" — one of the three ways Google documents for naming a
		// page's preferred thumbnail (with primaryImageOfPage and og:image).
		mainEntityOfPage: photo.uid ? `${HILLVIEW_BASE_URL}/photo/${encodeURIComponent(photo.uid)}` : undefined,
		name: displayTitle(photo, annotations),
		description: photo.description || undefined,
		keywords: keywords.length ? keywords : undefined,
		contentUrl: content?.url || undefined,
		thumbnailUrl: thumb?.url || undefined,
		// The image that stands for the page (Google's "preferred image" hint);
		// only the crops differ from contentUrl enough to be worth naming.
		image: representative?.url || undefined,
		representativeOfPage: true,
		width: content?.width || undefined,
		height: content?.height || undefined,
		dateCreated: photo.captured_at || undefined,
		datePublished: photo.uploaded_at || undefined,
		creator: photo.owner_username
			? {
					'@type': 'Person',
					name: photo.owner_username,
					url: photo.owner_id
						? `${HILLVIEW_BASE_URL}${constructUserProfileUrl(photo.owner_id)}`
						: undefined
				}
			: undefined,
		creditText: photo.owner_username || undefined,
		copyrightNotice: buildCopyrightNotice(photo),
		license: license ? licensePage : undefined,
		acquireLicensePage: license ? (isArr ? contactPage : licensePage) : undefined,
		locationCreated: place,
		contentLocation: depicted.length
			? depicted.map((p) => ({
					'@type': 'Place',
					name: p.name,
					geo: { '@type': 'GeoCoordinates', latitude: p.latitude, longitude: p.longitude }
				}))
			: undefined
	};
}

export function displayTitle(
	photo: {
		title?: string | null;
		description?: string | null;
		place_name?: string | null;
		original_filename: string | null;
	},
	annotations: PhotoAnnotation[] = []
): string {
	// Author-written text wins: title, else description. Everything below is a
	// GENERATED title for the ~all photos that have neither, and it is also the
	// anchor text of the link to the photo's page on /bestof and /activity — so
	// it must say what the page is, and claim no more than that.
	//
	// The reverse-geocoded place ("Sedlec, Kutná Hora") is the area the CAMERA
	// stood in — Nominatim's address breakdown, finest named level first
	// (derive_place in backfill_places.py, the `places` compose service). It
	// replaced the machine filename, which told search engines the page was about
	// "hillview_photo_1786290382280.jpg" — but used bare, it claimed the frame
	// was OF the place: a random path shot titled "Dívčí hrady, Praha" outranked
	// the actual Dívčí hrady panorama for that query. Hence the honest prefixes:
	//
	//   2+ distinct annotation labels → "View from <place>": annotators label
	//     what is visible FROM the spot, often kilometres away (26 labels on one
	//     Zlíchov view).
	//   0–1 labels → "Photo in <place>": a lone label is as often a random
	//     thing ("kocka", "měsíc") as a subject, so it proves nothing. "In", not
	//     "near": the place contains the spot — a centre-of-Prague frame whose
	//     finest level is the city read "Photo near Praha", plainly wrong.
	//
	// The labels themselves are not in the title — picking the first of 26 made
	// "Teplarna malesice — Zlíchov, Praha" headline a view that merely includes
	// it. They live in the description and JSON-LD keywords, as a list.
	//
	// Without a place, the old order stands: first label, filename, 'Photo'.
	// Grid callers that have no annotations get the 0-label reading.
	const { fallback, place, labelCount } = titleParts(photo, annotations);
	if (fallback !== undefined) return fallback;
	return labelCount >= VIEW_MIN_LABELS ? `View from ${place}` : `Photo in ${place}`;
}

// Distinct annotation labels from which a generated title calls the photo a
// view rather than a photo (see displayTitle).
const VIEW_MIN_LABELS = 2;

/**
 * Distinct labels a photo's annotations name: one per annotation (its first
 * meaningful text segment — the name slot), de-duplicated case-insensitively.
 * Unlike annotationKeywords, an annotation listing aliases ("A | B") counts once.
 */
export function distinctAnnotationLabels(annotations: PhotoAnnotation[] = []): string[] {
	const labels: string[] = [];
	for (const a of annotations) {
		if (!a.body) continue;
		const first = parseAnnotationBody(a.body)
			.filter((s) => s.kind === 'text')
			.map((s) => meaningfulAnnotationText(s.value))
			.find(Boolean);
		if (first) labels.push(first);
	}
	return dedupeCaseInsensitive(labels);
}

/**
 * Annotations from bare body strings — the shape list endpoints (/bestof) ship
 * them in — for the helpers here that take PhotoAnnotation[].
 */
export function annotationsFromBodies(bodies: string[] | null | undefined): PhotoAnnotation[] {
	return (bodies ?? []).map(
		(body, i) => ({ id: String(i), body, owner_username: null, created_at: null }) as PhotoAnnotation
	);
}

/**
 * Whether the title shown for this photo draws on the reverse-geocoded place —
 * i.e. whether displaying it obliges us to credit OpenStreetMap (ODbL). Derived
 * from the same resolution displayTitle runs, so the two cannot disagree; a
 * separate re-implementation of the precedence would answer "is a place_name
 * stored" instead of "is one on screen", and those differ for every photo that
 * has a title of its own.
 */
export function titleUsesPlace(
	photo: Parameters<typeof displayTitle>[0],
	annotations: PhotoAnnotation[] = []
): boolean {
	return !!titleParts(photo, annotations).place;
}

// The title resolution displayTitle and titleUsesPlace share. Either `fallback`
// is the whole title (author text, or the no-place chain), or the title is
// generated from `place` + `labelCount`.
function titleParts(
	photo: Parameters<typeof displayTitle>[0],
	annotations: PhotoAnnotation[]
): { place: string; labelCount: number; fallback?: string } {
	const none = { place: '', labelCount: 0 };
	if (photo.title) return { ...none, fallback: photo.title };
	if (photo.description) return { ...none, fallback: photo.description };
	const place = photo.place_name || '';
	if (!place) {
		return {
			...none,
			fallback: firstAnnotationText(annotations) || photo.original_filename || 'Photo'
		};
	}
	return { place, labelCount: distinctAnnotationLabels(annotations).length };
}

export function parseAnnotationBody(body: string | null | undefined): AnnotationBodySegment[] {
	if (!body) return [];
	return body
		.split('|')
		.map((s) => s.trim())
		.filter((s) => s.length > 0)
		.map((s): AnnotationBodySegment =>
			/^https?:\/\//i.test(s) ? { kind: 'link', value: s } : { kind: 'text', value: s }
		);
}

// A meaningful annotation segment is a text segment (not a URL) that isn't a
// placeholder ('?', 'oops') the annotators use for "don't know yet", and isn't a
// bare coordinate pair. Annotators routinely pin a landmark's position as its own
// segment, so without this ~half of a dense photo's segments are geo strings —
// which say nothing about *what* is in the frame and so belong in neither the
// schema.org keywords nor the title fallback (an untitled photo whose first
// segment is a pair would otherwise get "49.9561603N, 15.2874025E" as its
// og:title). Same fullmatch rule the backend parser applies to the name slot.
function meaningfulAnnotationText(value: string): string | null {
	const trimmed = value.trim();
	const placeholder = trimmed.toLowerCase();
	if (!trimmed || placeholder === '?' || placeholder === 'oops') return null;
	if (isCoordsOnly(trimmed)) return null;
	// "id=vcelka": an identifier someone noted down, not a name
	if (/^id=/i.test(trimmed)) return null;
	return trimmed;
}

/**
 * First meaningful text segment across a photo's annotations, or '' if none.
 * Skips link segments and placeholder bodies. Used as a title fallback for
 * photos whose only human text is a landmark label (see displayTitle).
 */
export function firstAnnotationText(annotations: PhotoAnnotation[]): string {
	for (const a of annotations) {
		if (!a.body) continue;
		for (const seg of parseAnnotationBody(a.body)) {
			if (seg.kind !== 'text') continue;
			const text = meaningfulAnnotationText(seg.value);
			if (text) return text;
		}
	}
	return '';
}

/**
 * Distinct landmark labels a photo's annotations name, for schema.org keywords:
 * text segments only (URLs dropped), placeholders skipped, de-duplicated
 * case-insensitively (the raw set has repeats, e.g. 'Průmyslový palác' ×3).
 */
export function annotationKeywords(annotations: PhotoAnnotation[] = []): string[] {
	const out: string[] = [];
	for (const a of annotations) {
		if (!a.body) continue;
		for (const seg of parseAnnotationBody(a.body)) {
			if (seg.kind !== 'text') continue;
			const text = meaningfulAnnotationText(seg.value);
			if (text) out.push(text);
		}
	}
	return dedupeCaseInsensitive(out);
}

/** De-duplicate strings case-insensitively (by trimmed lowercase), keeping the
 *  first occurrence's original casing and order. Drops empties. */
export function dedupeCaseInsensitive(values: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const v of values) {
		const key = v.trim().toLowerCase();
		if (!key || seen.has(key)) continue;
		seen.add(key);
		out.push(v);
	}
	return out;
}

// Google shows ~60 characters of a result title before cutting
const HEAD_TITLE_BUDGET = 65;

/**
 * `<title>` / og:title for a photo. The display title stays the concise label
 * (h1, /bestof card); the head title is what a search result headlines, so for
 * an author-titled photo it may say more, from the photo's own data only:
 *
 *   - the place, when it merely extends the title: "Dívčí hrady" + place
 *     "Dívčí hrady, Praha" → "Dívčí hrady, Praha". A place that would add a
 *     different name is left out — guessing combinations is keyword stuffing.
 *   - the description, when it reads as a subtitle within the budget:
 *     "Dívčí hrady, Praha – pohled na Prahu".
 *
 * No " - Hillview" suffix: Google shows the site name in its own slot (the
 * homepage's WebSite JSON-LD), share cards get it from og:site_name, and in the
 * title it only spent ~11 of the visible characters.
 */
export function buildHeadTitle(photo: PublicPhoto, annotations: PhotoAnnotation[] = []): string {
	if (!photo.title) return displayTitle(photo, annotations);
	const base = headTitleBase(photo);
	// A sentence's full stop reads oddly at the end of a headline; an author's
	// "..." is deliberate and stays.
	const description = photo.description?.trim().replace(/(?<!\.)\.$/, '');
	if (description && description !== base) {
		const withDescription = `${base} – ${description}`;
		if (withDescription.length <= HEAD_TITLE_BUDGET) return withDescription;
	}
	return base;
}

// The author title, or the place name when that is the title plus more ", …".
function headTitleBase(photo: { title?: string | null; place_name?: string | null }): string {
	const title = (photo.title ?? '').trim();
	const place = (photo.place_name ?? '').trim();
	if (title && place.toLowerCase().startsWith(`${title.toLowerCase()}, `)) return place;
	return title;
}

/**
 * Whether the head title (not the visible heading) draws on the geocoded place
 * — the photo page credits OpenStreetMap for either. See titleUsesPlace.
 */
export function headTitleUsesPlace(photo: { title?: string | null; place_name?: string | null }): boolean {
	return !!photo.title && headTitleBase(photo) !== (photo.title ?? '').trim();
}

/**
 * One line naming what the photo's annotations identify, for photos whose
 * author wrote no description: distinct labels, most notable first, packed
 * into a character budget with a "+N" tail for the rest.
 *
 * One label per annotation (its name slot), not every text segment — the flat
 * landmark set already lives in annotationKeywords. "Most notable first" is
 * read off annotator behaviour rather than any heuristic of ours: a label
 * whose annotation carries a reference link (Wikipedia, monument register)
 * was worth sourcing to whoever pinned it, so linked labels lead and
 * unlinked ones fill the remaining budget. Near-connector-free format on
 * purpose: labels arrive in the photo's language while the UI is English,
 * and a bare comma list reads fine in both.
 *
 * `counted`: lead with what the list IS — "17 labeled landmarks: A, B, …" —
 * for search snippets and the line under the photo's heading. Read cold, a
 * bare list of place names is a tag dump; the count is the thing that sets an
 * annotated view apart, in one honest number. Only from VIEW_MIN_LABELS
 * labels on (a lone label proves nothing, see displayTitle), and the tail
 * becomes ", …" since the count already says how many are left out. The
 * prefix comes out of the same budget.
 */
// The name slot may carry an embedded position ("Kostel sv. Štěpána (Malín)
// 49.966892, 15.305111") — display keeps it, a summary or a Place name doesn't.
function stripCoords(text: string): string {
	return splitOnCoords(text)
		.filter((r) => r.type === 'text')
		.map((r) => r.value)
		.join(' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * The landmarks a photo's annotations both name AND position: one per
 * annotation whose text segments carry a coordinate pair — in the name slot
 * ("Kostel sv. Štěpána (Malín) 49.966892, 15.305111") or a segment of their own
 * ("Izomat|49.9561603N, 15.2874025E"). The first pair wins. Labels without a
 * position stay keywords only: a Place we cannot locate says nothing a keyword
 * doesn't. De-duplicated by name, case-insensitively.
 */
export function annotationPlaces(
	annotations: PhotoAnnotation[] = []
): { name: string; latitude: number; longitude: number }[] {
	const out: { name: string; latitude: number; longitude: number }[] = [];
	const seen = new Set<string>();
	for (const a of annotations) {
		if (!a.body) continue;
		const texts = parseAnnotationBody(a.body)
			.filter((s) => s.kind === 'text')
			.map((s) => s.value);
		const raw = texts.map((t) => meaningfulAnnotationText(t)).find(Boolean);
		const name = raw ? stripCoords(raw) : '';
		const coords = texts.map((t) => firstCoords(t)).find(Boolean);
		if (!name || !coords) continue;
		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ name, latitude: coords.lat, longitude: coords.lon });
	}
	return out;
}

// The distinct labels in the order described above: linked ones first.
function rankedAnnotationLabels(annotations: PhotoAnnotation[]): string[] {
	const linked: string[] = [];
	const unlinked: string[] = [];
	for (const a of annotations) {
		if (!a.body) continue;
		const segments = parseAnnotationBody(a.body);
		const raw = segments
			.filter((s) => s.kind === 'text')
			.map((s) => meaningfulAnnotationText(s.value))
			.find(Boolean);
		if (!raw) continue;
		const label = stripCoords(raw);
		if (!label) continue;
		(segments.some((s) => s.kind === 'link') ? linked : unlinked).push(label);
	}
	return dedupeCaseInsensitive([...linked, ...unlinked]);
}

// The leading labels that fit the budget when joined with ", " — but always at
// least `min`, even over budget.
function packLabels(labels: string[], budget: number, min = 1): string[] {
	const taken: string[] = [];
	let length = 0;
	for (const label of labels) {
		const cost = label.length + (taken.length ? 2 : 0);
		if (taken.length >= min && length + cost > budget) break;
		taken.push(label);
		length += cost;
	}
	return taken;
}

const TEASER_BUDGET = 90;

/**
 * The few labels a /bestof card shows, from the bare bodies the API ships. The
 * full set belongs to the photo's own page: /bestof is open to AI training bots
 * (robots.txt) and /photo/ is not, so the web build's server load replaces each
 * photo's bodies with this list before they are serialized into the page.
 *
 * Applying it to its own output returns the same list, so the card needn't know
 * whether it holds a trimmed (server-rendered) or a full (lazy-loaded) set. At
 * least VIEW_MIN_LABELS labels, so that a trimmed photo keeps its generated
 * "View from …" title.
 */
export function annotationTeaser(bodies: string[] | null | undefined): string[] {
	return packLabels(rankedAnnotationLabels(annotationsFromBodies(bodies)), TEASER_BUDGET, VIEW_MIN_LABELS);
}

export function buildAnnotationSummary(
	annotations: PhotoAnnotation[] = [],
	budget = 150,
	{ counted = false }: { counted?: boolean } = {}
): string {
	const labels = rankedAnnotationLabels(annotations);
	if (!labels.length) return '';

	const framed = counted && labels.length >= VIEW_MIN_LABELS;
	const prefix = framed ? `${labels.length} labeled landmarks: ` : '';
	const taken = packLabels(labels, budget - prefix.length);
	const rest = labels.length - taken.length;
	const tail = rest > 0 ? (framed ? ', …' : ` +${rest}`) : '';
	return prefix + taken.join(', ') + tail;
}

// Google renders roughly this many characters of a description before cutting
const SNIPPET_BUDGET = 155;

/**
 * og:description / <meta name="description"> for a photo. The author's
 * description leads — but a short one ("Pohled na Kutnou Horu, Čáslav, ...")
 * leaves most of the snippet to the crawler's improvisation (menu items,
 * whatever), so when it leaves meaningful room inside the snippet budget it
 * is topped up with the composed annotation summary (" • " separated; see
 * buildAnnotationSummary — an *aggregate*, unlike the arbitrary first-label
 * cherry-pick this function once deliberately refused). Without a
 * description: place name plus the summary; bare coordinates only as a last
 * resort. Precise structured metadata lives in buildPhotoImageJsonLd. Shared
 * by the /photo/[uid] detail route and the map homepage's ?photo= share
 * cards so both emit identical head tags.
 */
export function buildHeadDescription(
	photo: PublicPhoto,
	annotations: PhotoAnnotation[] = []
): string {
	if (photo.description) {
		const room = SNIPPET_BUDGET - photo.description.length - ' • '.length;
		const summary = room >= 30 ? buildAnnotationSummary(annotations, room, { counted: true }) : '';
		return summary ? `${photo.description} • ${summary}` : photo.description;
	}
	const summary = buildAnnotationSummary(annotations, 150, { counted: true });
	// Nothing but a place: a description equal to the title is one Google
	// discards for page text ("By @…; Location …; License …" — see
	// data-nosnippet on the photo page). Say what the title doesn't: when, and
	// which way. UTC date straight off the stamp, so server and client agree.
	if (photo.place_name && !summary) {
		const day = /^\d{4}-\d{2}-\d{2}/.exec(photo.captured_at ?? '')?.[0];
		const facing = compassPoint(photo.bearing);
		return `Photo taken in ${photo.place_name}${day ? ` on ${day}` : ''}${facing ? `, facing ${facing}` : ''}.`;
	}
	const parts = [photo.place_name, summary].filter(Boolean);
	if (parts.length) return parts.join(' — ');
	if (photo.latitude != null && photo.longitude != null) {
		return `${photo.latitude.toFixed(4)}, ${photo.longitude.toFixed(4)}`;
	}
	return 'Photo on Hillview';
}

// Backend timestamps are UTC. Most endpoints stamp the 'Z' explicitly
// (common/utc.py format_utc), but a few emit naive .isoformat() strings —
// which new Date() would read in the viewer's zone, silently shifting the
// instant by the viewer's offset. parseInstant treats an offset-less string
// as UTC.
export function parseUtcTimestamp(value: string): Date {
	return parseInstant(value) ?? new Date(NaN);
}

export const formatDate = isoFormatDate;

// The zone suffix makes the rendered zone explicit ("… 15:29:13 UTC+02:00") —
// the stored instant is UTC and the conversion target is the viewer's zone,
// so without the label the time reads as an unqualified wall-clock.
export const formatDateTime = formatDateTimeZoned;
