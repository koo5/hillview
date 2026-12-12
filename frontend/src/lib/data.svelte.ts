import {get, writable, derived} from "svelte/store";
import {
	localStorageReadOnceSharedStore,
	localStorageSharedStore,
	staggeredLocalStorageSharedStore
} from './svelte-shared-store';
import {backendUrl} from './config';
import {MAX_DEBUG_MODES} from './constants';
import {auth} from './auth.svelte';
import {TAURI, BROWSER} from "$lib/tauri";
import {parsePhotoUidParts} from "$lib/urlUtilsServer";
// Import new mapState for legacy compatibility only
import {photoInFront, photoToLeft, photoToRight, photoUp, photoDown} from './mapState';
import {updateBearingWithPhoto} from './bearingTracking';
import {getSettings, updateSettings} from "$lib/settings";
import {worldModeAvailable} from "$lib/world";
import {terrainModeAvailable} from "$lib/terrainAvailability";

const doLog = false;


// Draggable split store for gallery/map split percentage (0-100, percentage for photo panel)
export let splitPercent = localStorageReadOnceSharedStore('splitPercent', 50);
/** the split gives the map nothing: it stays loaded but out of the loop, following nothing until it is shown again
 * (Map.svelte; the operator 12-10: leaflet left out of the loop at 100%) */
export const mapHidden = derived(splitPercent, (p) => p >= 100);
export type AppActivity = 'capture' | 'view' | 'lines' | 'terrain' | '3d' | 'search';

export interface Line {
	label: string;
	start: { lat: number; lng: number };
	end: { lat: number; lng: number };
	visible: boolean;
}

export let linesVisible = localStorageSharedStore('linesVisible', false);
export let lines = localStorageSharedStore<Line[]>('lines', []);




// Device source subtypes
export type subtype = 'hillview' | 'folder' | 'gallery';

// Source interface for compatibility
export interface Source {
	id: string;
	name: string;
	type: 'stream' | 'device' | 'panoramax';
	enabled: boolean;
	color: string;
	url?: string;
	path?: string;
	// Device-specific properties
	subtype?: subtype;
	// Mapillary-specific properties
	client_id?: string;
	backend_url?: string;
}

const baseSources: Source[] = ([
	{
		id: 'hillview',
		name: 'Hillview',
		type: 'stream',
		enabled: !import.meta.env.VITE_PICS_OFF,
		color: '#000',
		url: `${backendUrl}/hillview`
	},
	{
		id: 'mapillary',
		name: 'Mapillary',
		type: 'stream',
		enabled: false/*!import.meta.env.VITE_PICS_OFF*/,
		color: '#888',
		url: `${backendUrl}/mapillary`
	},
	{
		id: 'panoramax',
		name: 'Panoramax',
		type: 'panoramax',
		// On by default now that sources load independently: a slow or throttled
		// Panoramax no longer delays the Hillview/device markers.
		enabled: true,
		color: '#3a8',
		url: 'https://api.panoramax.xyz'
	}
// Mapillary is dev-only for now: outside dev mode the source does not exist at
// all, so no toggle, hotkey or ?photo= auto-enable can reach it (the backend
// stream also answers empty unless DEV_MODE).
] satisfies Source[]).filter(src => src.id !== 'mapillary' || import.meta.env.VITE_DEV_MODE === 'true');

const deviceSources: Source[] = TAURI ? [
	{
		id: 'device',
		name: 'Device',
		type: 'device',
		enabled: !import.meta.env.VITE_PICS_OFF,
		color: '#4ae24d',
		subtype: 'hillview'
	}
] : [];

/*console.log('🢄📸 Device sources configuration:', {
	TAURI,
	VITE_PICS_OFF: import.meta.env.VITE_PICS_OFF,
	deviceSourcesCount: deviceSources.length,
	deviceSourceEnabled: deviceSources.length > 0 ? deviceSources[0].enabled : 'N/A'
});*/

// Store source enabled states separately for persistence
const sourceStates = localStorageReadOnceSharedStore('sourceStates', {} as Record<string, boolean>);

// Create reactive sources store that combines base config with persisted states
export const sources = writable<Source[]>([...baseSources, ...deviceSources]);

// Initialize sources with persisted enabled states
sourceStates.subscribe(states => {
	sources.update(srcs => {
		return srcs.map(src => ({
			...src,
			enabled: states[src.id] !== undefined ? states[src.id] : src.enabled
		}));
	});
});

// Save enabled state changes to persistence
sources.subscribe(srcs => {
	const states = srcs.reduce((acc, src) => {
		acc[src.id] = src.enabled;
		return acc;
	}, {} as Record<string, boolean>);

	// Only update if states actually changed to avoid infinite loops
	const currentStates = get(sourceStates);
	if (JSON.stringify(states) !== JSON.stringify(currentStates)) {
		sourceStates.set(states);
	}
});

export let client_id = staggeredLocalStorageSharedStore('client_id', Math.random().toString(36));

// Camera overlay opacity store (0 = fully transparent, 5 = most opaque)
export let cameraOverlayOpacity = staggeredLocalStorageSharedStore('cameraOverlayOpacity', 3);

// Compass calibration view state (takes precedence over camera and gallery views)
export let showCalibrationView = writable(false);

// License identifiers stored on uploaded photos as `legal_rights`:
//   'full1'       — full rights granted to Hillview (the seed content, and a contributor's
//                   choice in the web edit form and in frontend2's settings); published
//                   as 'arr' with sharing off (all rights reserved PLUS the OSM mapping grant),
//                   or as 'panoramax' with sharing on
//   'ccbysa4+osm' — CC BY-SA 4.0 + OSM mapping grant, granted by the contributor at upload time
//   'panoramax_in' — CC BY-SA 4.0 + LO derivatives; published as 'panoramax'
// These stores hold the identifier string the user has consented to for a given upload path.
// null means "no license selected" — upload is blocked for that path.
export let autoUploadLicense = localStorageSharedStore<string | null>('autoUploadLicense', null);
export let manualUploadLicense = localStorageSharedStore<string | null>('manualUploadLicense', null);
// Browser-only contribution defaults. Every capture / manual upload snapshots
// its choice; changing these never edits an existing photo.
export const capturePanoramaxShare = localStorageSharedStore('capturePanoramaxShare', false);
export const manualPanoramaxShare = localStorageSharedStore('manualPanoramaxShare', false);

// Sync auto-upload license to Settings (bridges to Kotlin SharedPrefs on Android).
// Also: clearing the license disables auto-upload (can't upload without a license).
autoUploadLicense.subscribe(async value => {
	try {
		const current = await getSettings();
		const needsUpdate =
			current.auto_upload_license !== value ||
			(value === null && current.auto_upload_enabled);
		if (needsUpdate) {
			await updateSettings({
				auto_upload_license: value,
				...(value === null ? { auto_upload_enabled: false } : {})
			});
		}
	} catch (error) {
		console.error('Error syncing autoUploadLicense to settings:', error);
	}
});


// Separate persisted app settings from session-specific state
export let appSettings = localStorageReadOnceSharedStore('appSettings', {
	debug: 0,
	debug_enabled: false,
	activity: 'view' as AppActivity,
},500);

// Upgrade the activity saved by older builds before syncing it to the app.
if ((get(appSettings).activity as string) === 'world') {
	appSettings.update(settings => ({...settings, activity: '3d'}));
}

// Main app store with both persisted and session-specific fields
export let app = writable<{
	error: string | null;
	debug: number;
	debug_enabled: boolean;
	loading?: boolean;
	is_authenticated?: boolean;
	activity: AppActivity;
}>({
	error: null,
	debug: 0,
	debug_enabled: false,
	activity: 'view',
});

// A saved activity this build cannot show (its service is not configured: no button to leave it, an
// empty pane where the gallery was) opens as the photo view instead.
function availableActivity(activity: AppActivity): AppActivity {
	if (import.meta.env.VITE_PICS_OFF) return 'view';
	if (activity === '3d' && !worldModeAvailable) return 'view';
	if (activity === 'terrain' && !terrainModeAvailable) return 'view';
	return activity;
}

/** URL parameters use the same activity identifiers as the app state. */
export function parseActivityParam(value: string | null): AppActivity | null {
	switch (value) {
		case 'view':
		case '3d':
		case 'terrain':
		case 'lines':
		case 'capture':
		case 'search':
			return availableActivity(value);
		default:
			return null;
	}
}

// Sync persisted settings with main app store
appSettings.subscribe(settings => {
	const currentApp = get(app);
	// Only update if values have actually changed
	if (currentApp.debug != settings.debug ||
		currentApp.debug_enabled != settings.debug_enabled ||
		currentApp.activity != settings.activity) {
		app.update(a => ({
			...a,
			debug: settings.debug,
			debug_enabled: settings.debug_enabled,
			activity: availableActivity(settings.activity)
		}));
	}
});

// Also sync changes back to persisted settings when app store changes
app.subscribe(appState => {
	const currentSettings = get(appSettings);
	// Only update if values have actually changed
	if (((!isNaN(currentSettings.debug) && !isNaN(appState.debug)) && currentSettings.debug != appState.debug) ||
		currentSettings.debug_enabled != appState.debug_enabled ||
		currentSettings.activity != appState.activity) {
		console.log('🢄currentSettings.debug:', currentSettings.debug, 'appState.debug:', appState.debug, 'currentSettings.activity:', currentSettings.activity, 'appState.activity:', appState.activity);
		appSettings.update(settings => ({
			...settings,
			debug: appState.debug,
			debug_enabled: appState.debug_enabled,
			activity: appState.activity
		}));
	}
});

// Subscribe to auth store to keep app state in sync
auth.subscribe(authState => {
	app.update(a => ({
		...a,
		is_authenticated: authState.is_authenticated
	}));
});

// Core stores - now using simplified mapState
export let hillview_photos = writable<any[]>([]);
// Mapillary photos now handled by worker
// export let mapillary_photos = writable<Map<string, any>>(new Map());
// Unified Mapillary debug status store
export interface MapillaryDebugStatus {
	// Legacy fields (keep for compatibility)
	uncached_regions: number;
	is_streaming: boolean;
	total_live_photos: number;

	// New detailed status fields
	stream_phase: 'idle' | 'connecting' | 'receiving_cached' | 'receiving_live' | 'complete' | 'error';
	completed_regions: number;
	last_request_time?: number;
	last_response_time?: number;
	current_url?: string;
	last_error?: string;
	last_bounds?: {
		topLeftLat: number;
		topLeftLon: number;
		bottomRightLat: number;
		bottomRightLon: number;
	};
}

export let mapillary_cache_status = writable<MapillaryDebugStatus>({
	uncached_regions: 0,
	is_streaming: false,
	total_live_photos: 0,
	stream_phase: 'idle',
	completed_regions: 0
});

// Generic source loading status for all stream sources
export interface SourceLoadingStatus {
	[sourceId: string]: {
		is_loading: boolean;
		progress?: string;
		error?: string;
	};
}

export let sourceLoadingStatus = writable<SourceLoadingStatus>({});

// Derived store to check if any enabled source is loading
export const anySourceLoading = derived(
	[sources, sourceLoadingStatus],
	([sources, loadingStatus]) => {
		return sources.some(source => {
			if (!source.enabled) return false;
			return loadingStatus[source.id]?.is_loading || false;
		});
	}
);

let old_sources: Source[] = [];

sources.subscribe(async (s: Source[]) => {

	let old = JSON.parse(JSON.stringify(old_sources));
	old_sources = JSON.parse(JSON.stringify(s));

	//console.log('🢄sources changed: old vs new', old, s);

	const changedSources = s.filter((src, i) => {
		const oldSrc = old.find((o: Source) => o.id === src.id);
		return !oldSrc || oldSrc.enabled !== src.enabled;
	});

	if (changedSources.length > 0) {
		//console.log('🢄Source enabled states changed:', changedSources.map(s => ({id: s.id, enabled: s.enabled})));
	}
});

/**
 * Enables the source for a given photo uid if it's not already enabled
 * @param photoUid The photo uid in format "source-id"
 * @returns The source type that was enabled, or null if no action taken
 */
export function enableSourceForPhotoUid(photoUid: string): string | null {
	const sourceType = parsePhotoUidParts(photoUid)?.source;

	if (sourceType && (sourceType === 'hillview' || sourceType === 'mapillary' || sourceType === 'panoramax')) {
		console.log('🢄Attempting to enable source for photo:', sourceType);

		let wasEnabled = false;
		sources.update(srcs => {
			const updated = srcs.map(src => {
				if (src.id === sourceType && !src.enabled) {
					console.log(`🢄Auto-enabled source ${sourceType} for photo ${photoUid}`);
					wasEnabled = true;
					return {...src, enabled: true};
				}
				return src;
			});
			return updated;
		});

		return wasEnabled ? sourceType : null;
	}

	console.warn('🢄Invalid or unsupported photo uid format:', photoUid);
	return null;
}

// Navigation functions using new mapState
export async function turn_to_photo_to(dir: string) {
	const currentPhotoToLeft = get(photoToLeft);
	const currentPhotoToRight = get(photoToRight);
	const currentPhotoUp = get(photoUp);
	const currentPhotoDown = get(photoDown);

	/*console.log('🢄turn_to_photo_to:', dir, {
		hasPhotoToLeft: !!currentPhotoToLeft,
		hasPhotoToRight: !!currentPhotoToRight,
		hasPhotoUp: !!currentPhotoUp,
		hasPhotoDown: !!currentPhotoDown
	});*/

	if (dir === 'left' && currentPhotoToLeft) {
		console.log('🢄Turning to left photo:', currentPhotoToLeft.uid, 'bearing:', currentPhotoToLeft.bearing);
		updateBearingWithPhoto(currentPhotoToLeft, 'photo_navigation');
	} else if (dir === 'right' && currentPhotoToRight) {
		console.log('🢄Turning to right photo:', currentPhotoToRight.uid, 'bearing:', currentPhotoToRight.bearing);
		updateBearingWithPhoto(currentPhotoToRight, 'photo_navigation');
	} else if (dir === 'up' && currentPhotoUp) {
		console.log('🢄Turning to up photo:', currentPhotoUp.uid, 'bearing:', currentPhotoUp.bearing, 'pitch:', currentPhotoUp.pitch);
		updateBearingWithPhoto(currentPhotoUp, 'photo_navigation');
	} else if (dir === 'down' && currentPhotoDown) {
		console.log('🢄Turning to down photo:', currentPhotoDown.uid, 'bearing:', currentPhotoDown.bearing, 'pitch:', currentPhotoDown.pitch);
		updateBearingWithPhoto(currentPhotoDown, 'photo_navigation');
	} else {
		console.debug(`🢄No photo to ${dir} available`);
		const p = get(photoInFront);
		if (p) {
			console.debug('🢄Photo in front exists, updating bearing to it');
			updateBearingWithPhoto(p, 'photo_navigation');
		}
	}
}

// Debug modes constants

export function toggleDebug() {
	app.update(a => {
		const newDebug = ((a.debug || 0) + 1) % (MAX_DEBUG_MODES + 1);
		return {...a, debug: newDebug};
	});
	console.log(`Debug mode toggled to ${get(app).debug}`);
}

export function closeDebug() {
	app.update(a => ({...a, debug: 0}));
	console.log('🢄Debug mode closed');
}

export let mockCamera = localStorageSharedStore('mockCamera', false);
export let fakeCamera = localStorageSharedStore('fakeCamera', false);

// Power-saving mode, toggled from the capture UI, persisted. When active, GPS
// fixes move only the location marker (like background tracking) instead of the
// map — the map catches up once per capture, which also stamps the capture with
// the live GPS fix. Also lowers the camera preview frame rate and disables CSS
// animations/transitions (body.power-saving in app.css).
export let powerSaving = localStorageSharedStore('powerSaving', false);

// Effects only apply while actually capturing — leaving the capture activity
// restores normal behavior with the toggle still remembered for next time.
export const powerSavingActive = derived(
	[powerSaving, app],
	([$powerSaving, $app]) => $powerSaving && $app.activity === 'capture'
);

// Stop CSS animations/transitions globally while power saving (rule in app.css).
if (typeof document !== 'undefined') {
	powerSavingActive.subscribe(active => document.body.classList.toggle('power-saving', active));
}

// Debug: render anonymization object detections (bounding boxes) in the zoom view
export let showDetections = localStorageSharedStore('showDetections', false);

// Graduated terrain overlay in the zoom view: the fitted horizon line + peak
// labels a curator aligned in the enrichment workbench. Off by default — only
// a minority of photos have one, and it draws over the picture.
// on by default: a photo that carries a graduated overlay shows its horizon and
// labels unless the visitor turns them off (the choice persists per browser)
export let showTerrainOverlay = localStorageSharedStore('showTerrainOverlay', true);

// Hillview annotations in the zoom view: the drawn shapes and their label
// pills. On by default; turning them off also hides the draw/edit tools —
// you cannot edit what you cannot see. Persists per browser.
export let showAnnotations = localStorageSharedStore('showAnnotations', true);

// Metadata / EXIF info window, toggled with the 'i' key. A single flag drives two
// overlays at once: one over the map pane and one in the corner of the zoom view.
// Either window's 'x' button closes both. Persisted so the choice survives reloads.
export let showPhotoInfoWindow = localStorageSharedStore('showPhotoInfoWindow', false);

export function togglePhotoInfoWindow() {
	showPhotoInfoWindow.update(v => !v);
}

export let maxPhotosInArea = localStorageReadOnceSharedStore('maxPhotosInArea', 100);

export let frontendBusy = writable(0);


// The enabled set as it was when capture mode was entered, restored on exit.
let sourcesBeforeCapture: Record<string, boolean> | null = null;

/** The compile-time default for a source (what a fresh install enables). */
export function defaultSourceEnabled(id: string): boolean {
	return [...baseSources, ...deviceSources].find(s => s.id === id)?.enabled ?? false;
}

export function onAppActivityChange(newActivity: string) {
	if (newActivity === 'capture') {
		// Entering capture mode - disable all photo sources
		sourcesBeforeCapture = Object.fromEntries(get(sources).map(s => [s.id, s.enabled]));
		sources.update(srcs => {
			return srcs.map(src => ({
				...src,
				enabled: src.id === 'device' // Only enable device source
			}));
		});
		// Note: Location and compass are now handled by reactive statement
	} else {
		// Exiting capture mode - re-enable previously enabled sources.
		//
		// This is also called at startup (+layout) and when leaving the lines
		// editor, where nothing was remembered. Those calls used to force a
		// hillview-only set, silently discarding the persisted source choices
		// (and any default-on source) on every launch. Now: restore what capture
		// took away; otherwise leave the persisted set alone — unless it is
		// capture's device-only set (the app was killed mid-capture), in which
		// case fall back to the defaults.
		const remembered = sourcesBeforeCapture;
		sourcesBeforeCapture = null;
		sources.update(srcs => {
			const stuckInCaptureSet = srcs.every(src => src.id === 'device' || !src.enabled);
			if (!remembered && !stuckInCaptureSet) return srcs;
			return srcs.map(src => ({
				...src,
				enabled: remembered ? (remembered[src.id] ?? src.enabled) : defaultSourceEnabled(src.id)
			}));
		});
		/* previous behaviour:
		sources.update(srcs => {
			return srcs.map(src => ({
				...src,
				enabled: src.id === 'hillview'// || src.id === 'device'
			}));
		});
		*/
		// Note: Compass stopping is now handled by reactive statement
	}
}
