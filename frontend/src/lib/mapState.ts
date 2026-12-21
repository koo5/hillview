import {writable, derived, get, type Writable} from 'svelte/store';
import {
	staggeredLocalStorageSharedStore,
	localStorageReadOnceSharedStore,
	localStorageSharedStore
} from './svelte-shared-store';
import type {PhotoData, PhotoId} from './types/photoTypes';
import type {SimpleCoord} from './photoWorkerTypes';
import {AngularRangeCuller, sortPhotosByBearing} from './AngularRangeCuller';
import {normalizeBearing, getBearingColor} from './utils/bearingUtils';
import {invoke} from "@tauri-apps/api/core";
import {TAURI} from "$lib/tauri";
import { overrideFilters } from '$lib/components/filters-modal/filtersStore';
import { track } from '$lib/analytics';

const doLog = false;
;

const angularRangeCuller = new AngularRangeCuller();

export interface Bounds {
	top_left: SimpleCoord;
	bottom_right: SimpleCoord;
}

export interface SpatialState {
	center: SimpleCoord;
	zoom: number;
	bounds: Bounds | null;
	range: number;
	source: 'gps' | 'map';
	// The photo whose position this is, when picking it moved the location (as BearingState.photoUid says which
	// photo set the bearing). Any other move of the centre clears it (updateSpatialState). The 3D world stands the
	// observer at a photographer's 2 m on it, where a pan mid-flight keeps the height flown (WorldPane).
	photoUid?: string;
	// Timestamp of the last intentional update (user interaction, URL params, or persisted-from-previous-session).
	// Undefined on a true first visit — used to decide whether the featured-photo auto-navigation should kick in.
	ts?: number;
}

export interface BearingState {
	bearing: number;
	source: string;
	photoUid?: string;
	accuracy_level?: number | null;
	// Timestamp of the last intentional update. Undefined on a true first visit.
	ts?: number;
}

// Bearing mode for controlling automatic bearing source
export type BearingMode = 'car' | 'walking';

// Spatial state - triggers photo filtering in worker
export const spatialState = localStorageReadOnceSharedStore<SpatialState>('spatialState', {
	center: {lat: 50.11692048550961, lng: 14.488374441862108},
	zoom: 10,
	bounds: null,
	range: 1000,
	source: 'map'
});


// Visual state - only affects rendering, optimized with debounced writes
export const bearingState = localStorageReadOnceSharedStore<BearingState>('bearingState', {
	bearing: 141,
	source: 'map',
	accuracy_level: null
}, 500);

// Bearing mode state - controls automatic bearing source (car = GPS, walking = compass)
export const bearingMode = localStorageSharedStore<BearingMode>('bearingMode', 'walking');

export const picks: Writable<Set<PhotoId>> = writable(new Set());

// Photos the timeline walk wants kept loaded — pinned into `picks` so the server
// doesn't cull them after we fly to them. Unioned with the current front photo.
// Empty unless a timeline walk is active, so normal behaviour is unchanged.
export const timelinePinned: Writable<Set<PhotoId>> = writable(new Set());

// Gate: true after afterInit() has established real spatial state from map + URL params.
// Prevents premature worker requests and rendering with stale localStorage values.
export const mapReady = writable<boolean>(false);

// Photos filtered by spatial criteria (from worker)
export const photosInArea = writable<PhotoData[]>([]);

// Photos in range for navigation (from worker)
export const photosInRange = writable<PhotoData[]>([]);

// Whether any photo in range is featured (excluding filtered ones)
export const anyFeatured = writable<boolean>(false);

// Whether any photo in range is filtered out by analysis filters
export const anyFiltered = writable<boolean>(false);

// Hunter mode: browse every photo freely even while a featured photo is in range
// (no "featured grays out the rest"). A persisted preference that ONLY its toolbar
// button changes — marker clicks, ?photo= URLs and the timeline walk never flip it;
// they make their photos reachable through photoContext below instead.
// (Key 'browseAllPhotos', not the old 'hunterMode': the old value was mostly set
// by curious marker clicks, and also meant "toolbars open".)
export const hunterMode = localStorageReadOnceSharedStore<boolean>('browseAllPhotos', false);

export function toggleHunterMode() {
	hunterMode.update(v => {
		track(v ? 'hunterModeClickOff' : 'hunterModeClickOn');
		return !v;
	});
}

// Whether the advanced toolbars (sources, filters, tile provider, timeline, hunter
// mode) are unfolded. Persisted; independent of hunter mode.
export const toolbarsOpen = localStorageReadOnceSharedStore<boolean>('toolbarsOpen', false);

export function toggleToolbars() {
	toolbarsOpen.update(v => {
		track(v ? 'toolbarsClose' : 'toolbarsOpen');
		return !v;
	});
}

// The photo the user deliberately selected (marker click, ?photo= URL, timeline
// step). A derived primitive, so it notifies only when the uid changes — not on
// every bearing write.
/** Bumped on every user click on a photo marker, so the gallery can flash the front photo as feedback. */
export const markerClickTick = writable(0);

export const selectedPhotoUid = derived(bearingState, $b => $b.photoUid ?? null);

// "A pan ends the visit": once the user drags the map away, the selected photo stops
// being exempt (below) — so an accidental click on an ordinary marker on the way to a
// featured photo costs nothing. bearingState.photoUid itself is left alone (the walk's
// cursor-follow, heading-less photos and uid tie-breaking rely on it); this only
// remembers which selection the pan ended. Selecting again (click, ?photo= URL,
// timeline step) restarts the visit. Session-only.
const visitEndedUid = writable<string | null>(null);

export function endPhotoVisit() {
	visitEndedUid.set(get(bearingState).photoUid ?? null);
}

export function restartPhotoVisit() {
	visitEndedUid.set(null);
}

// The selected photo, while its visit lasts. This — not selectedPhotoUid — is what
// makes a non-featured photo navigable and un-grayed in tourist mode.
export const visitedPhotoUid = derived(
	[selectedPhotoUid, visitEndedUid],
	([selected, ended]) => selected === ended ? null : selected
);

/**
 * The photos the user is explicitly looking at: the visited one (visitedPhotoUid) plus the open
 * timeline walk's pinned window. In tourist mode these stay navigable and
 * un-grayed next to the featured photos, so a curious click on an ordinary
 * marker shows that photo without opening up the whole sea of ordinary ones —
 * the next step left/right lands back on a featured neighbour.
 */
export function isInPhotoContext(uid: string, visitedUid: string | null, pinned: Set<PhotoId>): boolean {
	return uid === visitedUid || pinned.has(uid);
}


// URL photo auto-hunterMode: one-shot mechanism
// When a URL with a photo param loads, we remember the photo UID here.
// Once the photo appears in photosInRange, we resolve its heading when the URL omitted one.
// (A non-featured URL photo needs no hunter mode: it is the selected photo, see isInPhotoContext.)
let urlRequestedPhotoUid: string | null = null;
let urlRequestedPhotoBearing: number | undefined;

export function setUrlRequestedPhoto(uid: string, bearing?: number) {
	urlRequestedPhotoUid = uid;
	urlRequestedPhotoBearing = bearing;
	restartPhotoVisit();
	updateBearing(bearing ?? get(bearingState).bearing, 'url', uid);
	resolveUrlRequestedPhoto(get(photosInRange));
}

// Update anyFeatured/anyFiltered when photosInRange changes
photosInRange.subscribe(photos => {
	anyFeatured.set(photos.some(p => p.featured === true && !p.filtered));
	anyFiltered.set(photos.some(p => p.filtered === true));
});

// Resolve the requested photo once it arrives, including its heading when the URL omitted one.
function resolveUrlRequestedPhoto(photos: PhotoData[]) {
	if (!urlRequestedPhotoUid) return;
	const photo = photos.find(p => p.uid === urlRequestedPhotoUid);
	if (photo) {
		urlRequestedPhotoUid = null; // one-shot, before writing reactive state
		const current = get(bearingState);
		// Do not overwrite an explicit heading or a user turn made while the photo loaded.
		if (urlRequestedPhotoBearing === undefined && current.source === 'url' && current.photoUid === photo.uid) {
			updateBearing(photo.has_bearing === false ? current.bearing : photo.bearing, 'url', photo.uid);
		}
	}
}
photosInRange.subscribe(resolveUrlRequestedPhoto);

// Photos eligible for navigation: exclude filtered, and when featured exist exclude
// non-featured ones — except the photo context (the selected photo, the open walk).
export const navigablePhotos = derived(
	[photosInRange, anyFeatured, hunterMode, overrideFilters, visitedPhotoUid, timelinePinned],
	([photos, hasFeatured, hunter, override, visitedUid, pinned]) => {
		const navigable = override ? photos : photos.filter(p => !p.filtered);
		return (!hunter && hasFeatured)
			? navigable.filter(p => p.featured || isInPhotoContext(p.uid, visitedUid, pinned))
			: navigable;
	}
);

// Combined photos for rendering (includes placeholders)
// Only recalculates when photo list changes, not on bearing changes
export const visiblePhotos = derived(
	[photosInArea],
	([photos]) => {
		const currentBearing = get(bearingState).bearing;
		return photos.map(photo => ({
			...photo,
			abs_bearing_diff: calculateAbsBearingDiff(photo.bearing, currentBearing),
			bearing_color: getBearingColor(calculateAbsBearingDiff(photo.bearing, currentBearing))
		}));
	}
);

// photosInRange.subscribe(photos => {
// 	//console.log(`Spatial: photosInRange updated with ${photos.length} photos`);
// });
//
// bearingState.subscribe(v => {
// 	//console.log(`bearingState updated to ${JSON.stringify(v)}`);
// });

// Recalculate photosInRange when map moves (spatialState changes)
let oldPhotosInRangeSpatialState: SpatialState | null = null;
spatialState.subscribe(spatial => {
	if (oldPhotosInRangeSpatialState &&
		oldPhotosInRangeSpatialState.center.lat === spatial.center.lat &&
		oldPhotosInRangeSpatialState.center.lng === spatial.center.lng &&
		oldPhotosInRangeSpatialState.range === spatial.range) {
		// No significant change
		return;
	}
	oldPhotosInRangeSpatialState = spatial;

	const photos = get(photosInArea);
	const center = {lat: spatial.center.lat, lng: spatial.center.lng};
	const inRange = angularRangeCuller.cullPhotosInRange(photos, center, spatial.range, 300, get(picks));

	// Sort by bearing for consistent navigation order
	sortPhotosByBearing(inRange);
	//console.log(`🢄spatialState: photosInRange recalculated to ${inRange.length} photos within range ${spatial.range}m`);
	photosInRange.set(inRange);
});

export const photoInFront = writable<PhotoData | null>(null);

// Navigation photos (front, left, right) - derived from bearing-sorted photosInRange (within spatialState.range)

/* fixme:
we have to make photo id a part of bearingState. (First, we have to ensure cross-source unique photo ids.) (DONE)
Then, photosInRange should already be sorted by bearing and id here, and then we can maybe make this work, where bearing takes precedence, but id is a tiebreaker.
*/

/**
 * The front-photo rule, extracted for tests. A deliberately chosen photo
 * (visual.photoUid) wins while the view still looks straight at it — or, for a
 * photo with no recorded heading, for as long as the choice stands at all:
 * there is no bearing to look along, so the uid IS the whole selection (it
 * clears on the next bearing write, like any choice). Otherwise: nearest
 * bearing, uid as the tiebreaker.
 */
export function computePhotoInFront<T extends { uid: string; bearing: number; has_bearing?: boolean }>(
	photos: T[],
	visual: { bearing: number; photoUid?: string }
): T | null {
	if (photos.length === 0) {
		//console.log('🢄Navigation: No photos available for photoInFront');
		return null;
	}

	//console.log(`🢄Navigation: Calculating photoInFront from ${JSON.stringify(photos.map(p => ({uid: p.uid, bearing: p.bearing})))} with current bearing ${visual.bearing} and photoUid ${visual.photoUid}`);

	// If a specific photo is selected in bearingState, and bearing matches, use that photo
	if (visual.photoUid) {
		const selectedPhoto = photos.find(p => p.uid === visual.photoUid);
		if (selectedPhoto && (selectedPhoto.has_bearing === false || calculateAbsBearingDiff(selectedPhoto.bearing, visual.bearing) === 0)) {
			if (doLog) console.log(`🢄Navigation: photoInFront ${selectedPhoto.uid} selected by photoUid from bearingState`);
			return selectedPhoto;
		}
	}


	// Find photo closest to current bearing (using uid as tiebreaker for stable sorting)
	const currentBearing = visual.bearing;
	let closestIndex = 0;
	let smallestDiff = calculateAbsBearingDiff(photos[0].bearing, currentBearing);

	for (let i = 1; i < photos.length; i++) {
		const diff = calculateAbsBearingDiff(photos[i].bearing, currentBearing);
		if (diff < smallestDiff || (diff === smallestDiff && photos[i].uid < photos[closestIndex].uid)) {
			smallestDiff = diff;
			closestIndex = i;
		}
	}

	const p = photos[closestIndex];
	//console.debug(`🢄Navigation: photoInFront ${p.uid} selected from ${photos.length} photos in range by bearing proximity`);
	return p;
}

export const newPhotoInFront = derived(
	[navigablePhotos, bearingState],
	([photos, visual]) => computePhotoInFront(photos, visual)
);

newPhotoInFront.subscribe(photo => {
	/*console.log(`picks: newPhotoInFront...`)
	console.log(`picks: photo: ${JSON.stringify(photo)}`);
	console.log(`picks: photoInFront: ${JSON.stringify(get(photoInFront))}`);*/
	if (photo?.uid != get(photoInFront)?.uid) {
		photoInFront.set(photo);
		if (photo) track('photoInFront', {id: photo.uid, featured: !!photo.featured});
		const photoUid = photo?.uid;
		if (photoUid)
		{
			picks.set(new Set([photoUid, ...get(timelinePinned)]));
			//console.log(`🢄picks: set to photoInFront uid ${photoUid}`);
		}
	}
});

// When the timeline's pinned set changes (e.g. stepping the walk), re-apply
// picks even if the front photo itself didn't change.
timelinePinned.subscribe(pins => {
	const frontUid = get(photoInFront)?.uid;
	picks.set(new Set([...(frontUid ? [frontUid] : []), ...pins]));
});

export const photoToLeft = derived(
	[navigablePhotos, photoInFront],
	([photos, front]) => {
		if (photos.length === 0) return null;
		if (!front) return null;
		if (photos.length === 1) return null; // Only one photo, no left/right
		const frontIndex = photos.findIndex(p => p.uid === front.uid);
		if (frontIndex === -1) return null; // Front photo not in range anymore
		const leftIndex = (frontIndex - 1 + photos.length) % photos.length;
		const bestPhoto = photos[leftIndex];
		//console.log(`🢄Navigation: photoToLeft is ${bestPhoto ? bestPhoto.uid : 'null'}`);
		return bestPhoto;
	}
);

export const photoToRight = derived(
	[navigablePhotos, photoInFront],
	([photos, front]) => {
		if (photos.length === 0) return null;
		if (!front) return null;
		if (photos.length === 1) return null; // Only one photo, no left
		const frontIndex = photos.findIndex(p => p.uid === front.uid);
		if (frontIndex === -1) return null; // Front photo not in range anymore
		const rightIndex = (frontIndex + 1) % photos.length;
		const bestPhoto = photos[rightIndex];
		//console.log(`🢄Navigation: photoToRight is ${bestPhoto ? bestPhoto.uid : 'null'}`);
		return bestPhoto;
	}
);

// Find photo with bearing within 5 degrees of front bearing but more or less yaw (simulating looking down/up)
function photoUpDownLogic(direction: 'up' | 'down') {
	const inRange = get(navigablePhotos);
	let winner: PhotoData | null = null;
	const front = get(photoInFront);
	if (!front) return null;

	const frontPitch = front.pitch ?? 0;
	const targetBearing = front.bearing;
	const bearingThreshold = 5; // degrees
	for (const photo of inRange) {
		if (photo.uid === front.uid) continue;
		const photoPitch = photo.pitch ?? 0;
		const bearingDiff = calculateAbsBearingDiff(photo.bearing, targetBearing);
		if (bearingDiff <= bearingThreshold) {
			if (direction === 'up' && photoPitch > frontPitch) {
				const winnerPitch = winner?.pitch ?? 0;
				if (!winner || photoPitch > winnerPitch) {
					winner = photo;
				}
			} else if (direction === 'down' && photoPitch < frontPitch) {
				const winnerPitch = winner?.pitch ?? 0;
				if (!winner || photoPitch < winnerPitch) {
					winner = photo;
				}
			}
		}
	}
	if (get(photoToLeft)?.uid === winner?.uid || get(photoToRight)?.uid === winner?.uid) {
		return null;
	}
	return winner;
}


export const photoUp = derived(
	[navigablePhotos, photoInFront],
	([photos, front]) => {
		if (photos.length === 0) return null;
		if (!front) return null;
		if (photos.length === 1) return null;
		const frontIndex = photos.findIndex(p => p.uid === front.uid);
		if (frontIndex === -1) return null;

		return photoUpDownLogic('up');
	}
);


export const photoDown = derived(
	[navigablePhotos, photoInFront],
	([photos, front]) => {
		if (photos.length === 0) return null;
		if (!front) return null;
		if (photos.length === 1) return null;
		const frontIndex = photos.findIndex(p => p.uid === front.uid);
		if (frontIndex === -1) return null;

		return photoUpDownLogic('down');
	}
);

// Helper functions for bearing calculations
function calculateAbsBearingDiff(bearing1: number, bearing2: number): number {
	const diff = Math.abs(bearing1 - bearing2);
	return Math.min(diff, 360 - diff);
}


// Tell Kotlin which source is primary for locations from now on. Panning the map
// away elects 'manual' — GPS keeps recording, it just is not what the app is
// using — and returning to follow-me elects 'android' again.
//
// This replaces setLocationLoggingMode, which said the same thing by renaming
// rows to "gps-background", and with it goes the pendingLoggingSwitch promise
// that had to sequence the rename against the manual row it was racing. There
// is no race left to lose: the manual pan row carries its own election (see
// updateSpatialState), so it cannot be stamped with the era it ends.
export function setElectedLocationSource(source: 'android' | 'manual'): void {
	if (!TAURI) return;
	invoke('plugin:hillview|cmd', {command: 'set_elected_location_source', params: {source}})
		.catch(e => { console.error('Error invoking set_elected_location_source in Tauri:', e); });
}

// Update functions with selective reactivity
export async function updateSpatialState(updates: Partial<SpatialState>, source: 'gps' | 'map' = 'map', setTimestamp: boolean = true) {
	if (doLog) console.log(`Spatial: updateSpatialState called with updates ${JSON.stringify(updates)} from source ${source}, setTimestamp=${setTimestamp}`);
	let old = get(spatialState);
	// a move of the centre that names no photo is no longer that photo's position. Only a real move: the map echoes
	// its unchanged centre with every bounds/zoom report (Map.svelte onMapStateChange), e.g. right after a pick's fly
	const centerMoved = updates.center !== undefined &&
		(updates.center.lat !== old.center.lat || updates.center.lng !== old.center.lng);
	const photoUid = centerMoved && !updates.photoUid ? undefined : (updates.photoUid ?? old.photoUid);
	// Compare without `ts` so dedup still works when only the timestamp would change.
	const {ts: _oldTs, ...oldNoTs} = old;
	const {ts: _updTs, ...updatesNoTs} = updates;
	if (JSON.stringify(oldNoTs) === JSON.stringify({...oldNoTs, ...updatesNoTs, photoUid, source})) {
		//console.log('Spatial: No changes in spatial state, skipping update');
		return;
	}
	const nextTs = setTimestamp ? Date.now() : old.ts;
	spatialState.update(state => ({...state, ...updates, photoUid, source, ts: nextTs}));
	if (source !== 'gps' && TAURI)
	{
		const state = get(spatialState);
		try
		{
			// A manual pan IS the act of electing the map position, so the row
			// carries the election with it. Kotlin applies it before inserting,
			// which is what removed the old ordering hazard: this row can no
			// longer be stamped with the era it is ending.
			const table = toTableSource('map');
			await invoke('plugin:hillview|cmd', {command: 'update_location', params: {
				timestamp: Date.now(),
				latitude: state.center.lat,
				longitude: state.center.lng,
				source: table.source,
				detail: table.detail,
				elected: table.source
			}});
		}
		catch (e)
		{
			console.error('Error invoking update_location in Tauri:', e);
		}
	}
}

/*
The tracking tables speak a deliberately coarse vocabulary: `source` is the
elect-able identity (android | gps-kalman | manual) and `detail` is provenance
within it. The app's own bearing sources are finer — map, arrow_drag, url,
featured, photo_navigation — and they stay that way in bearingState, which
drives the UI and the EXIF bearing_source. They collapse to 'manual' only
here, at the boundary where a row is persisted, so that "re-query for the
elected source" stays a plain equality rather than a lookup table.

Every source reaches this function, including the ones Kotlin owns: it answers
"which source is elected" as well as "how is this row labelled", and car mode
electing gps-kalman is exactly the case that matters. Only the ROW WRITE is
gated, by kotlinOwnsSource above.

The web DeviceOrientation fallback DOES reach here (startCompassInternal drops
to it when the native sensor won't start, and WEB_DEVICE_ORIENTATION mode picks
it outright). It is still the phone's compass — the user elects "walking
compass", not an API — so it elects as `android`, with the API that produced it
kept as detail. The '-compass-' test mirrors how currentCompassHeading builds
these names in compass.svelte.ts; the two must move together.
*/
/*
Sources Kotlin writes to the tracking tables itself, so echoing them from here
would file a SECOND row for the same sample.

android*: the native sensor stream. gps-kalman: the composed car-mode heading,
written by feedLocationForHeadingFilter against the fix's own location.time —
whereas an echo from here is stamped Date.now() at event-delivery, so the two
land at different milliseconds and the composite key faithfully keeps both
instead of collapsing them. The frontend still owns the VALUE (it drives the
arrow and the stamp); it just isn't the one recording it.

Mirrored by is_sensor_bearing_source() in src-tauri/src/device_photos.rs, and
the two are meant to stay identical: together they say that a source we echo
into the table is one whose frontend value Rust trusts, and a source Kotlin
owns is one Rust looks up in the table instead. Change one, change the other.
*/
// Exported for mapState.test.ts — it is half of the one-rule-two-languages
// invariant above, and the test is where that invariant is written down.
export function kotlinOwnsSource(source: string): boolean {
	return source.startsWith('android') || source === 'gps-kalman';
}

export function toTableSource(source: string): {source: string; detail: string} {
	if (source === 'gps-kalman') return {source: 'gps-kalman', detail: ''};
	if (source.includes('-compass-')) return {source: 'android', detail: source};
	return {source: 'manual', detail: source};
}

// The elected bearing source last handed to Kotlin, so we only push on change.
let lastElectedBearingSource: string | null = null;

export function updateBearing(bearing: number, source: string = 'map', photoUid?: string, accuracy_level?: number | null, setTimestamp: boolean = true) {
	//console.log('🢄📍 updateBearing called:', bearing, source, accuracy_level);
	bearingState.update(state => ({
		...state,
		bearing,
		source,
		photoUid,
		accuracy_level,
		ts: setTimestamp ? Date.now() : state.ts,
	}));
	const table = toTableSource(source);
	// Whoever wrote the bearing last IS the elected source — that is what
	// bearingState.source has always meant here, and it gives the "not elected
	// while still starting up" rule for free: a stream that has produced no
	// reading has not called this function, so it cannot have been elected.
	// Pushed on change only; this runs at sensor rate, the election does not.
	if (table.source !== lastElectedBearingSource) {
		lastElectedBearingSource = table.source;
		if (TAURI) {
			invoke('plugin:hillview|cmd', {command: 'set_elected_bearing_source', params: {source: table.source}})
				.catch(err => console.error('🢄📍 Failed to set elected bearing source:', err));
		}
	}
	if (!kotlinOwnsSource(source) && TAURI) {
		invoke('plugin:hillview|cmd', {command: 'update_orientation', params: {
			timestamp: Date.now(),
			trueHeading: bearing,
			source: table.source,
			detail: table.detail,
			elected: table.source,
			accuracyLevel: accuracy_level
		}}).catch(err => console.error('🢄📍 Failed to update orientation:', err));
	}
}

export function updateBearingByDiff(diff: number, source?: string, accuracy_level?: number | null) {
	const current = get(bearingState);
	const newBearing = normalizeBearing(current.bearing + diff);
	updateBearing(newBearing, source ?? current.source, current.photoUid, accuracy_level ?? current.accuracy_level);
}


/*
// Calculate range from map center and bounds
export function calculateRange(center: LatLng, bounds: Bounds): number {
	if (!bounds) return 1000;

	// Calculate distance from center to edge of bounds
	const cornerDistance = center.distanceTo(bounds.top_left);
	const sideDistance = center.distanceTo(new LatLng(center.lat, bounds.bottom_right.lng));

	return Math.max(cornerDistance, sideDistance);
}*/

// Update bounds and recalculate range
/*export function updateBounds(bounds: Bounds) {
	const current = get(spatialState);
	const range = calculateRange(current.center, bounds);

	updateSpatialState({
		bounds,
		range
	});
}
*/
