<script lang="ts">
	/**
	 * OpenSeadragonViewer.svelte
	 *
	 * Full-screen deep-zoom viewer powered by OpenSeadragon.
	 * When the photo has a DZI pyramid (sizes.full.pyramid), it is used for
	 * tile-based deep zoom so the viewer can show the image progressively
	 * without waiting for the full file to download.
	 *
	 * When no pyramid is available, the viewer falls back to a single full-size
	 * image as a Simple Image source so OpenSeadragon still provides pan/zoom.
	 *
	 * Annotorious is mounted on top of the viewer to allow users to create,
	 * view, and edit annotations.  Each edit supersedes the old annotation
	 * (creates a new DB row, marks the old one is_current=false) to preserve
	 * edit history.
	 *
	 * Labels: a transparent <canvas> overlays the OSD container and is redrawn
	 * on every viewport-change event.  An annotation's label is a slat rising
	 * from the top of its box — the placement, and the one layout pass, of the
	 * terrain overlay's peak labels, so the two kinds never cover each other
	 * and a crowded photo shows the labels that fit (more as the visitor zooms
	 * in) instead of a leader line per annotation.  See $lib/zoomLabels.
	 *
	 * Background close: clicking/tapping the black area outside the image
	 * closes the viewer (mirroring the original ZoomView behaviour).
	 */
	import { openExternalUrl, constructMapUrl, externalBaseUrl } from '$lib/urlUtils';
	import { sharePhoto as sharePhotoUtil, buildShareUrl, compactShareUrl } from '$lib/shareUtils';
	import QRCode from 'qrcode';
	import { togglePhotoRating, fetchPhotoRating, ratingShortcutFor, type Rating } from '$lib/photoActions';
	import type { PhotoData } from '$lib/sources';
	import { photoInFront, updateBearing, updateSpatialState } from '$lib/mapState';
	import { TAURI } from '$lib/tauri';
	import { track } from '$lib/analytics';
	import { onMount, onDestroy, type Snippet } from 'svelte';
	import OpenSeadragon from 'openseadragon';
	import { createOSDAnnotator } from '@annotorious/openseadragon';
	import {
		fetchAnnotations,
		createAnnotation,
		updateAnnotation,
		deleteAnnotation,
		hideAnnotation,
		targetToPixels,
		targetToNormalized,
		type AnnotationData,
	} from '$lib/annotationApi';
	import { isModerator } from '$lib/adminNotifications';
	import { Origin, UserSelectAction, type DrawingStyle } from '@annotorious/core';
	import { fetchDetections, type DetectedObject } from '$lib/detectionApi';
	import { showAnnotations, showDetections, showPhotoInfoWindow, showTerrainOverlay, togglePhotoInfoWindow } from '$lib/data.svelte.js';
	import {
		createOverlayProjector,
		effectiveFit,
		pickFromOverlay,
		fogBounds,
		skylineFromDepth,
		skylinePolylines,
		type OverlayLabel,
		type OverlaySkyline,
		type TerrainOverlay
	} from '$terrain/overlayFit';
	import {
		hitSkyLabel,
		labelEvidence,
		labelText,
		layoutSkyLabels,
		slatsOverlap,
		SKY_LABEL_ANGLE_DEG,
		type LabelClass,
		type SkyLabel,
		type SkyLabelInput
	} from '$terrain/peakLabels';
	import { paintSkyPills, SKY_PILL_PALETTE_PRINT } from '$terrain/labelPills';
	import {
		ANNOTATION_LABEL_LEADER,
		ANNOTATION_PILL_PALETTE,
		ANNOTATION_PILL_PALETTE_PRINT,
		annotationLabel,
		createNameIndex,
		labelMinScales,
		placeRailLabels,
		slatAnchor,
		slatMeetsAny,
		slatOnCanvas,
		spreadOrder,
		type ScreenRect
	} from '$lib/zoomLabels';
	import {
		fetchTerrainOverlay,
		loadOverlayDepth,
		overlayDepthReady,
		releaseOverlayDepth
	} from '$lib/terrainOverlayApi';
	import PhotoInfoWindow from './PhotoInfoWindow.svelte';
	import type { ZoomViewData } from '$lib/zoomView.svelte';
	import { zoomViewportBounds, type ZoomViewInitialBounds } from '$lib/zoomView.svelte';
	import { parseAnnotationBody, type BodyItem } from '$lib/utils/annotationBody';
	import { firstCoords, splitOnCoords } from '$lib/utils/coordParser';
	import { requireAuth } from './signInModal.svelte';
	import {
		showDropdownMenu,
		showDropdownMenuAt,
		closeDropdownMenu,
		toggleDropdownMenu,
		dropdownMenuState,
		type DropdownMenuItem,
	} from '$lib/components/dropdown-menu/dropdownMenu.svelte';
	import { Info, MapPin, MoreVertical, Mountain, Printer, Share, Tags } from 'lucide-svelte';
	import { constructUserProfileUrl } from '$lib/urlUtilsServer';
	import { myGoto } from '$lib/navigation.svelte';
	import { buildTileSource } from '$zoomview/tileSource';

	export let data: ZoomViewData;
	export let onClose: () => void;
	export let initialBounds: ZoomViewInitialBounds | null = null;

	let container: HTMLDivElement;
	let viewer: any = null;
	let annotator: any = null;
	let annotations: AnnotationData[] = [];

	// Anonymization detections (debug overlay toggle) — rendered as read-only
	// Annotorious annotations with ids prefixed so they never collide with
	// (or get persisted as) user annotations.
	const DETECTION_ID_PREFIX = 'hv-detection:';
	const isDetectionId = (id: unknown) => typeof id === 'string' && id.startsWith(DETECTION_ID_PREFIX);
	let detectionObjects: DetectedObject[] = [];
	let detectionsFetched = false;
	// Dimensions of the image the detector ran on (original full resolution).
	// The displayed image space (getImageDims) can be smaller — the 'full' web
	// variant is capped (8192px wide) — so detection coords must be rescaled.
	let detectionDims: { w: number; h: number } | null = null;
	type AnnotationMode = 'view' | 'draw' | 'edit';
	let annotationMode: AnnotationMode = 'view';
	let selectedAnnotation: AnnotationData | null = null;
	let editingAnnotation: AnnotationData | null = null;
	let editBody = '';
	let errorMessage = '';
	let errorTimeout: ReturnType<typeof setTimeout> | null = null;

	// Share state
	let shareMessage = '';
	let shareMessageError = false;
	let shareMessageTimeout: ReturnType<typeof setTimeout> | null = null;

	// Rating state for the zoomed photo. There are no on-screen like/dislike
	// buttons here, so '*' (like) / '&' (dislike) are confirmed with a toast.
	let userRating: Rating | null = null;
	let ratingPhotoId: string | null = null;
	let isRating = false;
	let ratingMessage = '';
	let ratingMessageTimeout: ReturnType<typeof setTimeout> | null = null;
	// Bumped on every photo change and rating action so a slow rating fetch
	// knows it has been superseded and won't clobber a fresher value.
	let ratingGen = 0;

	async function handleShare() {
		track('share');
		const photo = $photoInFront;
		if (!photo) return;
		const bounds = viewer?.viewport?.getBounds();
		const zoomViewBounds = bounds ? { x1: bounds.x, y1: bounds.y, x2: bounds.x + bounds.width, y2: bounds.y + bounds.height } : undefined;
		const result = await sharePhotoUtil(photo, zoomViewBounds);
		if (result.message) {
			shareMessage = result.message;
			shareMessageError = result.error;
			if (shareMessageTimeout) clearTimeout(shareMessageTimeout);
			shareMessageTimeout = setTimeout(() => {
				shareMessage = '';
				shareMessageError = false;
			}, result.error ? 3000 : 4000);
		}
	}

	// ---- print view ----
	//
	// A chrome-less rendering of the current view with a share-link QR in the
	// middle, meant for the browser's own Ctrl+P. Two things make printing
	// this viewer non-trivial, and both are handled by FREEZING rather than by
	// re-rendering at print time:
	//
	// - OSD resizes itself in its rAF loop, and our overlay canvases resize
	//   (which clears them) in a ResizeObserver with a rAF redraw behind it.
	//   Chromium snapshots the print layout somewhere in the middle of that,
	//   so the terrain line lands on a stale projection and the label canvas
	//   comes out blank. While printing (beforeprint→afterprint, or the whole
	//   time the print view is on) nothing resizes: the bitmaps keep their
	//   screen size and are merely CSS-scaled.
	// - That scale must be UNIFORM or the overlays drift off the photo, so
	//   the @media print layout below turns the overlay into a centred box
	//   with the screen container's aspect ratio (--print-ar). Bonus: what
	//   prints is exactly the current view, letterboxed onto the page.
	//
	// The OSD canvas is tainted by cross-origin tiles, so compositing the
	// layers into one image was never an option.
	let printMode = false;
	/** set for the duration of a browser print job (beforeprint→afterprint),
	 *  independently of the print view — plain Ctrl+P freezes too */
	let printingNow = false;
	const renderFrozen = () => printMode || printingNow;
	/** container aspect ratio, refreshed on resize; the print layout locks to it */
	let printAr = 1.5;
	let printShareUrl: string | null = null;
	let printQrCanvas: HTMLCanvasElement | null = null;
	let printPageStyle: HTMLStyleElement | null = null;
	let printGen = 0;
	// paper palette for the pills (black on white) and thicker leaders: a
	// stationary hairline over a photo is easy to miss on a sheet
	const PRINT_LEADER_WIDTH_MUL = 2;
	const PRINT_SKY_LEADER_WIDTH = 2.5;
	// the label scale the print view switches to (pills sized for paper, where
	// the whole view shrinks onto a page); the visitor's own value comes back
	// on exit
	const PRINT_LABEL_SCALE = 1.4;
	let printPrevLabelScale = 1;

	// The tab title is the photo's while the zoom view is open (so "Save as
	// PDF" from the print view gets a filename worth keeping); the page's
	// own title comes back on close. Captured on mount, applied reactively so
	// a photo change inside the open viewer follows.
	let pageTitleBefore: string | null = null;
	$: if (pageTitleBefore !== null) {
		document.title = `${data.title || data.description || data.filename} – Hillview`;
	}

	async function enterPrintMode() {
		if (printMode || !viewer?.viewport || !container) return;
		track('printView', { photo: data.photo_id ?? '' });
		closeDropdownMenu();
		if (annotationMode !== 'view') setAnnotationMode('view');
		clearViewSelection();
		annotator?.setSelected?.();

		printAr = container.offsetWidth / Math.max(1, container.offsetHeight);

		// freeze: no OSD refits, no canvas resizes, no panning away from the
		// view the QR is about to encode
		viewer.autoResize = false;
		viewer.setMouseNavEnabled(false);
		printMode = true;
		// the attribution is a licence obligation and must be on the paper —
		// the small-screen ⓘ collapse does not apply here
		attributionExpanded = true;
		installPrintPageStyle();
		// repaint the pills in the paper palette, at the paper scale (the
		// scale change alone also triggers onAnnotationScaleChanged)
		printPrevLabelScale = annotationScale;
		annotationScale = PRINT_LABEL_SCALE;
		lastDrawFingerprint = '';
		scheduleDrawLabels();
		scheduleDrawTerrain();

		const gen = ++printGen;
		const photo = $photoInFront;
		const b = viewer.viewport.getBounds();
		const bounds = { x1: b.x, y1: b.y, x2: b.x + b.width, y2: b.y + b.height };
		// no photo record (should not happen in this view) → the address bar
		// already carries the same view state. Id-only slug: fewer bytes,
		// sparser code (29×29 → 25×25 for a typical link).
		const url = photo ? await buildShareUrl(photo, bounds) : window.location.href;
		if (gen !== printGen || !printMode) return;
		printShareUrl = compactShareUrl(url);
	}

	function exitPrintMode() {
		if (!printMode) return;
		printGen++;
		printMode = false;
		printShareUrl = null;
		printPageStyle?.remove();
		printPageStyle = null;
		if (viewer) {
			viewer.autoResize = true;
			viewer.setMouseNavEnabled(true);
		}
		// the window may have changed size under the freeze; and the pills go
		// back to the screen palette and the visitor's scale either way
		annotationScale = printPrevLabelScale;
		lastDrawFingerprint = '';
		syncOverlayCanvasSizes();
		scheduleDrawLabels();
		scheduleDrawTerrain();
	}

	/** Orientation follows the view's aspect; Chrome's dialog then shows the
	 *  page the right way round without the visitor having to flip it. Injected
	 *  only while the print view is on: @page cannot be scoped by selector. */
	function installPrintPageStyle() {
		printPageStyle?.remove();
		printPageStyle = document.createElement('style');
		printPageStyle.dataset.testid = 'osd-print-page-style';
		printPageStyle.textContent = `@page { size: ${printAr >= 1 ? 'landscape' : 'portrait'}; }`;
		document.head.appendChild(printPageStyle);
	}

	$: if (printQrCanvas && printShareUrl) renderPrintQr(printQrCanvas, printShareUrl);

	function renderPrintQr(canvas: HTMLCanvasElement, url: string) {
		// A 1024px bitmap, displayed at the stylesheet's --qr size (a fraction
		// of the print box, so screen and paper match): the bitmap is what the
		// printer gets, and blurry module edges are what kills a scan.
		// Lowest error correction = fewest modules: the id-only /shared/ link
		// is a sparse 25×25 code, and even the long-URL fallback stays
		// readable as a code rather than a black square. The tile's padding
		// is the quiet zone, so no margin inside the bitmap.
		QRCode.toCanvas(canvas, url, { width: 1024, margin: 0, errorCorrectionLevel: 'L' })
			.then(() => {
				// the library pins its own inline px size; the stylesheet rules
				canvas.style.width = '';
				canvas.style.height = '';
			})
			.catch((e: unknown) => console.warn('[OSD] print QR render failed:', e));
	}

	// only the host is spelled out under the code: the slug (let alone the
	// long-URL fallback) is nothing anyone types off a sheet of paper, and a
	// wide text strip turns the tile into a slab
	$: printShareHost = printShareUrl ? printShareUrl.replace(/^https?:\/\//, '').split('/')[0] : '';
	// the hint strip (screen only) shows what the code encodes: the id-only
	// short link, or — when the mint was refused (photo not public, backend
	// unreachable, rate limit) — the long map URL, flagged, since that one
	// prints as a dense block
	$: printShareLinkText = printShareUrl ? printShareUrl.replace(/^https?:\/\//, '') : '';
	$: printShareIsLong = !!printShareUrl && !/\/shared\//.test(printShareUrl);

	// The overlay canvases' size in CSS pixels — the unit everything on them
	// is laid out, painted and hit-tested in — and the device pixels behind
	// each: the bitmaps are that much larger, and every draw starts by
	// scaling its context (overlayContext), so text is as sharp on a phone as
	// the DOM text beside it. Capped: past 3 the bitmap only costs memory.
	let overlayW = 0;
	let overlayH = 0;
	let overlayDpr = 1;

	/** A canvas's context, scaled so that drawing is in CSS pixels. */
	function overlayContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
		const ctx = canvas.getContext('2d');
		ctx?.setTransform(overlayDpr, 0, 0, overlayDpr, 0, 0);
		return ctx;
	}

	/** Overlay canvases track the container (setting width/height also
	 *  clears them, hence the redraws). A no-op while frozen — see above. */
	function syncOverlayCanvasSizes() {
		if (!labelCanvas || !container || renderFrozen()) return;
		overlayW = container.offsetWidth;
		overlayH = container.offsetHeight;
		overlayDpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
		labelCanvas.width  = Math.round(overlayW * overlayDpr);
		labelCanvas.height = Math.round(overlayH * overlayDpr);
		if (terrainCanvas) {
			terrainCanvas.width  = Math.round(overlayW * overlayDpr);
			terrainCanvas.height = Math.round(overlayH * overlayDpr);
		}
		// the bitmaps are blank now, whatever the size turned out to be: the
		// next draw must not take the layout for already painted
		lastDrawFingerprint = '';
		printAr = container.offsetWidth / Math.max(1, container.offsetHeight);
		scheduleDrawLabels();
		scheduleDrawTerrain();
	}

	function onBeforePrint() {
		printingNow = true;
		if (viewer) viewer.autoResize = false;
	}

	function onAfterPrint() {
		printingNow = false;
		if (printMode) return;
		if (viewer) viewer.autoResize = true;
		syncOverlayCanvasSizes();
	}

	function showRatingFeedback(message: string) {
		ratingMessage = message;
		if (ratingMessageTimeout) clearTimeout(ratingMessageTimeout);
		ratingMessageTimeout = setTimeout(() => { ratingMessage = ''; }, 2000);
	}

	// Keep the user's current rating in sync with the photo on display so the
	// first '*'/'&' toggles correctly instead of re-setting an existing rating.
	function syncRating(photo: PhotoData | null) {
		if (!photo) { userRating = null; ratingPhotoId = null; return; }
		if (photo.id === ratingPhotoId) return;
		ratingPhotoId = photo.id;
		userRating = null;
		const gen = ++ratingGen;
		fetchPhotoRating(photo).then((state) => {
			if (gen === ratingGen) userRating = state.userRating;
		});
	}
	$: syncRating($photoInFront);

	async function handleRatingKey(rating: Rating) {
		const photo = $photoInFront;
		if (!photo || isRating) return;
		if (!requireAuth()) return;
		isRating = true;
		const gen = ++ratingGen; // supersede any in-flight rating fetch
		try {
			const state = await togglePhotoRating(photo, rating, userRating);
			if (gen === ratingGen) userRating = state.userRating;
			showRatingFeedback(
				state.userRating === 'thumbs_up' ? 'Liked'
				: state.userRating === 'thumbs_down' ? 'Disliked'
				: rating === 'thumbs_up' ? 'Like removed'
				: 'Dislike removed'
			);
		} catch (err) {
			console.error('🢄 Error updating rating:', err);
			showRatingFeedback('Rating error');
		} finally {
			isRating = false;
		}
	}

	// Track the mobile keyboard height via the Visual Viewport API so the
	// edit panel stays visible above it.
	let keyboardOffset = 0;

	// Edit session state — captured when edit panel opens, used for revert on Cancel
	let originalW3cSnapshot: any = null;
	let originalDbId: string | null = null;

	// When a new shape is drawn, we hold the Annotorious annotation here until
	// the user confirms via the edit panel (Save) or discards (Cancel/Escape).
	let pendingNewAnnotation: any = null;

	// View-mode annotation context menu state. The menu opens on the shape
	// itself; menuAnchor is where it hangs from (bottom-centre of the shape).
	let viewSelectedAnnotation: AnnotationData | null = null;
	let viewSelectedGeometry: { x: number; y: number; w: number; h: number } | null = null;
	let menuAnchorX = 0;
	let menuAnchorY = 0;
	let textModalContent: string | null = null;
	let textModalOpenedAt = 0;

	/** Deep clone that preserves Date objects (structuredClone works here). */
	function deepClone<T>(obj: T): T {
		return structuredClone(obj);
	}

	// UI IDs whose next updateAnnotation event should be swallowed.
	// Populated by save/cancel before calling setSelected(), consumed
	// (one-shot) by the updateAnnotation handler.  Deterministic — no
	// timing assumptions about when Annotorious flushes the editor commit.
	const suppressedUiIds = new Set<string>();

	// Bidirectional mapping: Annotorious UI IDs ↔ server DB IDs
	const uiToDb = new Map<string, string>();
	const dbToUi = new Map<string, string>();

	/** Get the authoritative image dimensions for annotation coordinate conversion. */
	function getImageDims(): { w: number; h: number } {
		const p = data.pyramid;
		if (p?.width && p?.height) return { w: p.width, h: p.height };
		if (data.width && data.height) return { w: data.width, h: data.height };
		return { w: 1, h: 1 }; // fallback — annotations will pass through unchanged
	}
	function showError(msg: string) {
		errorMessage = msg;
		if (errorTimeout) clearTimeout(errorTimeout);
		errorTimeout = setTimeout(() => { errorMessage = ''; }, 5000);
	}
	/** Get the main (topmost) TiledImage — avoids multi-image viewport warnings. */
	function getMainTiledImage(): any | null {
		if (!viewer?.world) return null;
		const count = viewer.world.getItemCount();
		return count > 0 ? viewer.world.getItemAt(count - 1) : null;
	}

	/** Recompute the menu anchor from the annotation's image-space geometry. */
	function updateMenuAnchor() {
		if (!viewSelectedGeometry || !viewer?.viewport) return;
		const item = getMainTiledImage();
		if (!item) return;
		const g = viewSelectedGeometry;
		const imgX = g.x + g.w / 2;
		const imgY = g.y + g.h; // bottom edge
		const vpPt = item.imageToViewportCoordinates(imgX, imgY);
		const scPt = viewer.viewport.viewportToViewerElementCoordinates(vpPt);
		menuAnchorX = scPt.x;
		menuAnchorY = scPt.y + 4; // slight offset below shape
	}

	/** Clear view-mode selection state and close any open menu (`keepMenu`:
	 *  the menu up is not the selection's — see pressOnLabel). */
	function clearViewSelection(keepMenu = false) {
		// the selected annotation's label shows even where it lost its place
		// in the layout; the selection going takes that label with it
		if (viewSelectedAnnotation) scheduleDrawLabels();
		viewSelectedAnnotation = null;
		viewSelectedGeometry = null;
		textModalContent = null;
		if (!keepMenu) closeDropdownMenu();
	}

	/** Map URL for a coordinate pair from an annotation body (see
	 *  $lib/utils/coordParser for the accepted formats). Absolute, because it is
	 *  always opened outside this view. Fixed zoom rather than the current map
	 *  zoom — the target is a landmark somewhere off in the distance, so what
	 *  the user was looking at here says nothing about how close they want it. */
	const COORDS_MAP_ZOOM = 16;
	function coordsMapUrl(lat: number, lon: number): string {
		return constructMapUrl({ lat, lon, zoom: COORDS_MAP_ZOOM, baseUrl: externalBaseUrl() });
	}

	/** Open a body coordinate on the map in a new tab (web) or the system
	 *  browser (Tauri) — deliberately NOT an in-app route change: the zoomview
	 *  is a modal over whatever the user was doing, and navigating away from it
	 *  leaves them with no sane way back. */
	function goToCoords(label: string, lat: number, lon: number) {
		track('annotationCoords', {coords: label, photo: data.photo_id ?? ''});
		closeDropdownMenu();
		openExternalUrl(coordsMapUrl(lat, lon));
	}

	/** Coordinate link in the text modal. Modified clicks (ctrl/meta/shift,
	 *  middle) fall through to the anchor so the browser opens them its own way. */
	function handleCoordLinkClick(e: MouseEvent, label: string, lat: number, lon: number) {
		if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
		e.preventDefault();
		goToCoords(label, lat, lon);
	}

	/** Plain click on the terrain pick's coordinates — split by platform.
	 *
	 *  Web: a fresh tab, like the annotation coord links. The in-app
	 *  alternative moves the map through the store, which the browser never
	 *  sees (the map page mirrors ALL its state to the URL via replaceState,
	 *  so no history entry exists to come Back to) — the photo would simply
	 *  be gone. A new tab keeps the photo tab and its history intact. When
	 *  the map ever gains shallow-routing history (pushState), this can
	 *  become an in-app navigation again.
	 *
	 *  Tauri: keep the in-app close+move. The WebView has no tabs — an
	 *  external open would bounce the user into the system browser at the
	 *  PUBLIC site (externalBaseUrl), losing app and session both, which is
	 *  strictly worse than the history loss. Mechanism: the live map ignores
	 *  ?lat= after init (Map.svelte reads URL params only in afterInit), so
	 *  the store is what moves it — Map both subscribes to spatialState and
	 *  mounts at its center. The URL follows via onSpatialStateChange. */
	function handleTerrainPickClick(e: MouseEvent) {
		if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
		e.preventDefault();
		if (!terrainPick) return;
		track('terrainPickMap', {photo: data.photo_id ?? ''});
		if (!TAURI) {
			openExternalUrl(terrainPickMapUrl(terrainPick));
			return;
		}
		const { lat, lon, azimuth_deg } = terrainPick;
		onClose();
		updateSpatialState({ center: { lat, lng: lon }, zoom: COORDS_MAP_ZOOM });
		// carry the picked column's bearing too, same as the anchor's URL does
		updateBearing(Math.round(azimuth_deg * 10) / 10);
		if (window.location.pathname !== '/') myGoto('/');
	}

	/** Map URL for the terrain pick: the annotation-coords URL plus the picked
	 *  column's true bearing, so the map opens facing the way the photo looks. */
	function terrainPickMapUrl(p: { lat: number; lon: number; azimuth_deg: number }): string {
		return constructMapUrl({
			lat: p.lat,
			lon: p.lon,
			zoom: COORDS_MAP_ZOOM,
			bearing: Math.round(p.azimuth_deg * 10) / 10,
			baseUrl: externalBaseUrl()
		});
	}

	/** Build dropdown menu items for the selected annotation. */
	function buildAnnotationMenuItems(ann: AnnotationData): DropdownMenuItem[] {
		const items: DropdownMenuItem[] = [];
		const annProps = {annotation: ann.id, photo: data.photo_id ?? ''};
		const trackItem = (label: string) => track('annotationMenuItem:' + label, annProps);

		// @username link
		if (ann.owner_username) {
			items.push({
				id: 'annotation-menu-user',
				label: `@${ann.owner_username}`,
				onclick: () => {
					trackItem('@' + ann.owner_username);
					closeDropdownMenu();
					onClose();
					myGoto(constructUserProfileUrl(ann.user_id));
				},
				testId: 'annotation-menu-user',
			});
		}

		// Parse body into structured items
		const bodyItems = ann.body ? parseAnnotationBody(ann.body) : [];
		if (bodyItems.length > 0 && ann.owner_username) {
			items.push({ type: 'divider' });
		}

		// Go-to-map item for a coordinate pair found in the body
		const pushCoordsItem = (label: string, lat: number, lon: number, i: number) => {
			items.push({
				id: `annotation-menu-coords-${i}`,
				label,
				icon: MapPin,
				url: coordsMapUrl(lat, lon),   // renders as <a> so ctrl/middle-click work
				onclick: () => goToCoords(label, lat, lon),   // goToCoords tracks
				testId: `annotation-menu-coords-${i}`,
			});
		};

		for (let i = 0; i < bodyItems.length; i++) {
			const item = bodyItems[i];
			if (item.type === 'coords') {
				pushCoordsItem(item.value, item.lat, item.lon, i);
				continue;
			}
			if (item.type === 'url') {
				items.push({
					id: `annotation-menu-body-${i}`,
					label: item.display,
					onclick: () => {
						trackItem(item.display);
						closeDropdownMenu();
						openExternalUrl(item.value);
					},
					testId: `annotation-menu-body-${i}`,
				});
			} else {
				const text = item.value;
				const label = text.length > 30 ? text.slice(0, 30) + '\u2026' : text;
				items.push({
					id: `annotation-menu-body-${i}`,
					label,
					onclick: () => {
						trackItem(label);
						closeDropdownMenu();
						textModalContent = text;
						textModalOpenedAt = Date.now();
					},
					testId: `annotation-menu-body-${i}`,
				});
			}
			// Coords embedded in a text/URL segment ("Je\u0161t\u011bd 50.732N, 15.008E",
			// maps links) \u2014 parse_body extracts these from any segment, so give
			// them a go-to-map item too.
			const c = firstCoords(item.value);
			if (c) pushCoordsItem(c.text, c.lat, c.lon, i);
		}

		return items;
	}

	/** Show annotation context menu when a label pill is clicked. */
	function handleLabelClick(e: MouseEvent, pill: AnnotationPill) {
		if (annotationMode !== 'view' || !pill.id) return;
		const ann = annotations.find(a => a.id === pill.id);
		if (!ann) return;
		const items = buildAnnotationMenuItems(ann);
		const target = e.currentTarget as HTMLElement;
		showDropdownMenu(items, target, {
			placement: 'below-left',
			testId: 'annotation-context-menu',
		});
	}

	/** Handle label click detected via OSD canvas-click hit-testing.
	 *  Used instead of button onclick since labels have pointer-events: none
	 *  to let touch events pass through to OSD for pinch-zoom. */
	// A press that begins on a label belongs to the label. Slats lie over the
	// photo, often over another annotation's box, and annotorious would select
	// that box from the same tap — two menus for one tap, the wrong one last.
	// Its select action is a function asked per click, after this pointerdown
	// (capture phase), so the box under a label is simply not selectable for
	// the length of that press.
	let pressOnLabel = false;
	function onLabelPress(e: PointerEvent) {
		if (!container) return;
		const box = container.getBoundingClientRect();
		pressOnLabel =
			annotationMode === 'view' &&
			!!hitSkyLabel(annotationPills, e.clientX - box.left, e.clientY - box.top, 4 * annotationScale);
	}

	function handleCanvasLabelClick(pill: AnnotationPill) {
		if (!pill.id) return;
		const ann = annotations.find(a => a.id === pill.id);
		if (!ann) return;
		const items = buildAnnotationMenuItems(ann);
		const containerRect = container.getBoundingClientRect();
		// The menu hangs from the slat's origin, the end nearest its box.
		// Opened after this event, not in it: canvas-click is raised from the
		// pointerup, and the dropdown closes itself on any pointerup outside
		// it — opened here it is gone again before it was ever seen.
		setTimeout(() => {
			showDropdownMenuAt(items, containerRect.left + pill.ox, containerRect.top + pill.oy + 4, {
				anchor: 'top-left',
				testId: 'annotation-context-menu',
			});
		}, 0);
	}

	/** Open the context menu for the view-selected annotation, hanging from the
	 *  bottom of its shape. Called straight from selection — clicking a shape
	 *  shows the menu, there is no intermediate "..." button to hunt for. */
	function openViewAnnotationMenu() {
		track('annotationMenu');
		if (!viewSelectedAnnotation || !container) return;
		const items = buildAnnotationMenuItems(viewSelectedAnnotation);
		const containerRect = container.getBoundingClientRect();
		showDropdownMenuAt(items, containerRect.left + menuAnchorX, containerRect.top + menuAnchorY, {
			anchor: 'top-left',
			testId: 'annotation-context-menu',
		});
	}

	let isLoading = true;
	let labelCanvas: HTMLCanvasElement | null = null;
	let resizeObserver: ResizeObserver | null = null;
	// The bottom strip (label count, title, terrain attribution).
	let bottomChromeEl: HTMLDivElement | null = null;
	// the print view's QR tile: no label runs under it (see ensureLabelLayout)
	let printQrEl: HTMLDivElement | null = null;
	// the top chrome the labels keep out from under (see ensureLabelLayout)
	let toolbarEl: HTMLDivElement | null = null;
	let closeBtnEl: HTMLButtonElement | null = null;
	// Small screens collapse the attribution behind an ⓘ toggle (desktop
	// ignores this — the media query only applies the collapsed class there).
	// Resets per zoomview open, so a phone always starts collapsed.
	let attributionExpanded = false;

	// ---- graduated terrain overlay (horizon line + peak labels) ----
	// The document is a few KB and draws everything. Its depth buffer is a few
	// hundred KB and is ONLY needed to answer "what is that?" for an arbitrary
	// pixel, so it loads on the first click, not with the overlay.
	let terrainOverlay: TerrainOverlay | null = null;
	let terrainCanvas: HTMLCanvasElement | null = null;
	let terrainFetchedFor: string | null = null;
	let terrainPick: {
		lat: number;
		lon: number;
		distance_m: number;
		/** true bearing of the picked depth column — rides into the map link */
		azimuth_deg: number;
		imgX: number;
		imgY: number;
	} | null = null;
	let terrainPickBusy = false;
	/** where to put the pick readout, in canvas px — updated by every terrain
	 * redraw so the card tracks the marker */
	let terrainPickScreen: { x: number; y: number } | null = null;
	let terrainPickCopied = false;
	// fog: the visibility the viewer shows. null = the fit's default (the
	// baked skyline is cut there, no depth needed). Any other value filters
	// the labels by distance and, for the horizon, recomputes the skyline
	// from the depth blob — the same math the bench uses live.
	let terrainFogKm: number | null = null;
	let fogSkyline: { km: number; skyline: OverlaySkyline } | null = null;
	let fogSkylineLoading = false;
	let fogSkylineFailed: number | null = null; // the km a recompute failed for — no retry loop
	// label pills currently on screen (for tap → evidence) and the tapped one
	let terrainPills: (SkyLabel & { kind?: string; cls?: LabelClass; facts: OverlayLabel })[] = [];
	let terrainLabelInfo: { name: string; cls: LabelClass; evidence: string; x: number; y: number } | null = null;

	/**
	 * Load the overlay for the current photo, clearing the previous photo's
	 * first. Both halves live here rather than in separate reactive blocks:
	 * split across two, whichever Svelte happened to run first would decide
	 * whether the old horizon got cleared at all.
	 */
	async function loadTerrainOverlay() {
		const photoId = data.photo_id;
		if (!photoId || terrainFetchedFor === photoId) return;
		terrainFetchedFor = photoId;
		terrainOverlay = null;
		terrainPick = null;
		terrainLabelInfo = null;
		terrainFogKm = null;
		fogSkyline = null;
		fogSkylineFailed = null;
		releaseOverlayDepth();
		scheduleDrawTerrain();
		try {
			const res = await fetchTerrainOverlay(photoId);
			// a slow response for a photo the user already left must not paint
			// its horizon over the next one
			if (terrainFetchedFor !== photoId) return;
			terrainOverlay = res.terrain_overlay;
			scheduleDrawTerrain();
		} catch (e) {
			console.warn('[OSD] Could not load terrain overlay:', e);
			if (terrainFetchedFor === photoId) terrainOverlay = null;
		}
	}

	// Probed for every photo, not gated on the toggle: the response is a few
	// KB (and `null` for the majority of photos), and it is what decides
	// whether the display menu offers the overlay at all — gating the fetch on
	// the toggle would make the toggle undiscoverable.
	$: if (data.photo_id) {
		loadTerrainOverlay();
	}
	$: {
		void $showTerrainOverlay;
		scheduleDrawTerrain();
	}

	async function loadAnnotations() {
		if (!data.photo_id) return;
		//console.log('[OSD] Loading annotations for photo:', data.photo_id);
		try {
			annotations = await fetchAnnotations(data.photo_id);
			//console.log('[OSD] Fetched annotations:', annotations.length, annotations);
			syncAnnotationsToViewer();
		} catch (e) {
			console.error('[OSD] Failed to load annotations:', e);
			showError('Failed to load annotations');
		}
	}

	/** Human-readable label for a detection, e.g. "person 83% s1" or "manual".
	 *  Sub-threshold boxes are marked: they are recorded but were left visible,
	 *  and only the owner and moderators are served them at all. */
	function detectionLabel(obj: DetectedObject): string {
		const name = obj.class_name ?? 'manual';
		const conf = typeof obj.confidence === 'number' ? ` ${(obj.confidence * 100).toFixed(0)}%` : '';
		const scale = typeof obj.scale === 'number' ? ` s${obj.scale}` : '';
		const kept = obj.blurred === false ? ' unblurred' : '';
		return `${name}${conf}${scale}${kept}`;
	}

	/** Scale factors from detection space (original full-res pixels) into the
	 *  annotator's working space (the displayed image, via getImageDims).
	 *  These differ when the photo is shown without a DZI pyramid: the 'full'
	 *  web variant is width-capped, while detections are at original res. */
	function detectionScaleFactors(): { fx: number; fy: number } {
		const dims = getImageDims();
		if (!detectionDims?.w || !detectionDims?.h || dims.w <= 1) return { fx: 1, fy: 1 };
		return { fx: dims.w / detectionDims.w, fy: dims.h / detectionDims.h };
	}

	function detectionToW3c(obj: DetectedObject, i: number, fx: number, fy: number) {
		const { x1, y1, x2, y2 } = obj.bbox;
		return {
			'@context': 'http://www.w3.org/ns/anno.jsonld',
			id: `${DETECTION_ID_PREFIX}${i}`,
			type: 'Annotation',
			body: [{ type: 'TextualBody', value: detectionLabel(obj), purpose: 'commenting' }],
			target: {
				selector: {
					type: 'FragmentSelector',
					conformsTo: 'http://www.w3.org/TR/media-frags/',
					value: `xywh=pixel:${x1 * fx},${y1 * fy},${(x2 - x1) * fx},${(y2 - y1) * fy}`,
				},
			},
		};
	}

	async function loadDetections() {
		if (!data.photo_id || detectionsFetched) return;
		detectionsFetched = true;
		try {
			const res = await fetchDetections(data.photo_id);
			detectionObjects = res.detected_objects?.objects ?? [];
			detectionDims = res.width && res.height ? { w: res.width, h: res.height } : null;
			console.log('[OSD] Loaded detections:', detectionObjects.length, 'detection space:', detectionDims);
		} catch (e) {
			console.warn('[OSD] Failed to load detections:', e);
			detectionObjects = [];
		}
		syncDetectionsToViewer();
	}

	/** Add/remove detection annotations in the annotator to match the toggle. */
	function syncDetectionsToViewer() {
		if (!annotator) return;
		try {
			for (const a of annotator.getAnnotations()) {
				if (isDetectionId(a.id)) annotator.removeAnnotation(a.id);
			}
			if ($showDetections) {
				const { fx, fy } = detectionScaleFactors();
				detectionObjects.forEach((obj, i) => {
					annotator.addAnnotation(detectionToW3c(obj, i, fx, fy));
				});
			}
		} catch (e) {
			console.warn('[OSD] Could not sync detections to viewer:', e);
		}
		rebuildParsedAnnotations();
		scheduleDrawLabels();
	}

	// React to the debug-overlay toggle (and to the annotator becoming ready)
	$: if (annotator) {
		if ($showDetections && !detectionsFetched) {
			loadDetections();
		} else {
			syncDetectionsToViewer();
		}
	}

	// React to the annotations toggle the same way: a hidden layer is synced
	// as an empty one, which also empties the label pills and the id maps.
	$: if (annotator) {
		void $showAnnotations;
		syncAnnotationsToViewer();
	}

	/** Toolbar toggle for the hillview annotation layer. Hiding it first
	 *  drops back to view mode and closes any open selection — the draw/edit
	 *  tools disappear with the layer, and nothing may keep editing what the
	 *  visitor can no longer see. */
	function toggleAnnotations() {
		if ($showAnnotations) {
			if (annotationMode !== 'view') setAnnotationMode('view');
			clearViewSelection();
		}
		showAnnotations.update((v) => !v);
	}

	function syncAnnotationsToViewer() {
		if (!annotator) {
			console.warn('[OSD] syncAnnotationsToViewer: annotator not ready');
			return;
		}
		const dims = getImageDims();
		// Hidden layer = empty layer: the annotator, the id maps and (via
		// syncDetectionsToViewer → rebuildParsedAnnotations) the label pills
		// all derive from `source`, so one gate covers every surface.
		const source = $showAnnotations ? annotations : [];
		const w3cAnnotations = source
			.filter((a) => a.target)
			.map((a) => toW3cAnnotation(a, dims.w, dims.h));
		//console.log('[OSD] Syncing annotations to viewer:', w3cAnnotations.length, w3cAnnotations);
		try {
			annotator.setAnnotations(w3cAnnotations);
		} catch (e) {
			console.warn('[OSD] Could not sync annotations to viewer:', e);
		}
		// On initial load, UI IDs = DB IDs (1:1)
		uiToDb.clear();
		dbToUi.clear();
		for (const a of source) {
			if (!a.target) continue;
			uiToDb.set(a.id, a.id);
			dbToUi.set(a.id, a.id);
		}
		// setAnnotations() above wiped any detection overlays — re-add them.
		// syncDetectionsToViewer also rebuilds parsed annotations + labels.
		syncDetectionsToViewer();
	}

	/**
	 * Compute the lowest DZI level whose image is at least tile_size pixels
	 * on its longest side.  Levels below this are single sub-tile images —
	 * fetching them is wasteful (one HTTP request each for a tiny image that
	 * OSD never even displays at normal zoom).
	 */
	// Tile-source construction lives in $zoomview/tileSource (extracted for
	// reuse by the enrichment workbench; unit-tested there).

	// Pre-parsed annotation data for the label layout — rebuilt only when annotations change
	interface ParsedAnnotation {
		dbId: string;
		/** what the pill shows (the first text segment, shortened) … */
		label: string;
		/** … and the same unshortened */
		full: string;
		/** "?": a box without a name yet — the last to get room for a label */
		placeholder: boolean;
		detection: boolean;
		// Image-space box
		x0: number;
		y0: number;
		x1: number;
		y1: number;
	}
	let parsedAnnotations: ParsedAnnotation[] = [];
	// The order labels claim room in (indices into parsedAnnotations): named
	// annotations spread evenly over the photo, then detections; the "?"
	// boxes queue separately, behind the terrain labels. It depends on the
	// annotations alone, never on the view, so neither panning nor zooming
	// reshuffles it.
	let labelOrderNamed: number[] = [];
	let labelOrderPlaceholders: number[] = [];
	/** "does an annotation already say this name, here?" — the terrain label
	 *  an annotation repeats is not shown */
	let annotationNamedAt: (name: string, x: number, tolerance: number) => boolean = () => false;

	function rankParsedAnnotations() {
		const spread = (keep: (p: ParsedAnnotation) => boolean) => {
			const idx = parsedAnnotations.map((_, i) => i).filter((i) => keep(parsedAnnotations[i]));
			return spreadOrder(
				idx.map((i) => {
					const p = parsedAnnotations[i];
					return { x: (p.x0 + p.x1) / 2, y: (p.y0 + p.y1) / 2, weight: (p.x1 - p.x0) * (p.y1 - p.y0) };
				})
			).map((j) => idx[j]);
		};
		labelOrderNamed = [
			...spread((p) => !p.detection && !p.placeholder),
			...spread((p) => p.detection)
		];
		labelOrderPlaceholders = spread((p) => !p.detection && p.placeholder);
		annotationNamedAt = createNameIndex(
			parsedAnnotations
				.filter((p) => !p.detection && !p.placeholder)
				.map((p) => ({ name: p.full, x0: p.x0, x1: p.x1 }))
		);
	}

	function rebuildParsedAnnotations() {
		const dims = getImageDims();
		parsedAnnotations = [];
		for (const ann of $showAnnotations ? annotations : []) {
			const label = annotationLabel(ann.body);
			if (!label) continue;

			const raw = ann.target as any;
			const selector = Array.isArray(raw?.selector) ? raw.selector[0] : raw?.selector;

			// Coords are [0,1] normalized — multiply by image dims for OSD pixel space
			let sx: number, sy: number, sw: number, sh: number;
			if (selector?.type === 'RECTANGLE' && selector.geometry) {
				const g = selector.geometry;
				sx = g.x * dims.w; sy = g.y * dims.h; sw = g.w * dims.w; sh = g.h * dims.h;
			} else if (typeof selector?.value === 'string') {
				const match = selector.value.match(/xywh=pixel:([\d.e+-]+),([\d.e+-]+),([\d.e+-]+),([\d.e+-]+)/);
				if (!match) continue;
				[, sx, sy, sw, sh] = match.map((v: string) => Number(v));
				sx *= dims.w; sy *= dims.h; sw *= dims.w; sh *= dims.h;
			} else {
				continue;
			}
			parsedAnnotations.push({ dbId: ann.id, ...label, detection: false, x0: sx, y0: sy, x1: sx + sw, y1: sy + sh });
		}
		// Detection bboxes are pixel coords in detection space — rescale into
		// the displayed image space (same conversion as the rectangles)
		if ($showDetections) {
			const { fx, fy } = detectionScaleFactors();
			for (let i = 0; i < detectionObjects.length; i++) {
				const b = detectionObjects[i].bbox;
				const label = detectionLabel(detectionObjects[i]);
				parsedAnnotations.push({
					dbId: DETECTION_ID_PREFIX + i,
					label,
					full: label,
					placeholder: false,
					detection: true,
					x0: b.x1 * fx,
					y0: b.y1 * fy,
					x1: b.x2 * fx,
					y1: b.y2 * fy,
				});
			}
		}
		rankParsedAnnotations();
		lastDrawFingerprint = '';
		console.log('[OSD] rebuildParsedAnnotations:', parsedAnnotations.length, 'labels');
	}

	let drawLabelsRaf = 0;

	function scheduleDrawLabels() {
		if (!drawLabelsRaf) {
			drawLabelsRaf = requestAnimationFrame(() => {
				drawLabelsRaf = 0;
				drawLabelsNow();
				if (viewSelectedAnnotation) updateMenuAnchor();
			});
		}
	}

	// Re-lay the labels when the terrain overlay comes, goes or is replaced
	// by another photo's: its labels share the one layout with the
	// annotations', and neither change moves the view.
	$: if (labelCanvas) {
		void $showTerrainOverlay; void terrainOverlay;
		lastDrawFingerprint = '';
		scheduleDrawLabels();
	}

	// Debounced viewport bounds emission for URL sync
	let viewportBoundsTimeout: ReturnType<typeof setTimeout> | null = null;
	let initialBoundsApplied = false;

	function emitViewportBounds() {
		if (viewportBoundsTimeout) clearTimeout(viewportBoundsTimeout);
		viewportBoundsTimeout = setTimeout(() => {
			viewportBoundsTimeout = null;
			if (!viewer?.viewport) return;
			const bounds = viewer.viewport.getBounds();
			const vp = {
				x1: bounds.x,
				y1: bounds.y,
				x2: bounds.x + bounds.width,
				y2: bounds.y + bounds.height
			};
			zoomViewportBounds.set(vp);
			track('zoomViewPan', {id: data.photo_id ?? '', ...vp});
		}, 500);
	}

	function applyInitialBounds() {
		if (initialBoundsApplied || !initialBounds || !viewer?.viewport) return;
		initialBoundsApplied = true;
		const rect = new OpenSeadragon.Rect(
			initialBounds.x1,
			initialBounds.y1,
			initialBounds.x2 - initialBounds.x1,
			initialBounds.y2 - initialBounds.y1
		);
		viewer.viewport.fitBounds(rect, true);
		console.log('[OSD] Applied initial viewport bounds from URL:', initialBounds);
	}

	// Whether the initial tileSources used the fallback thumbnail
	let usingFallback = false;

	/**
	 * Animate a TiledImage's opacity from 0 → 1 over `duration` ms.
	 * Resolves when the animation completes.
	 */
	function fadeInItem(item: any, duration = 300): Promise<void> {
		return new Promise((resolve) => {
			const start = performance.now();
			item.setOpacity(0);
			function step(now: number) {
				const t = Math.min((now - start) / duration, 1);
				item.setOpacity(t);
				if (t < 1) {
					requestAnimationFrame(step);
				} else {
					resolve();
				}
			}
			requestAnimationFrame(step);
		});
	}

	// Fingerprint of last drawn state — skip redraw if nothing changed
	let lastDrawFingerprint = '';

	import { LABEL_PAD, LABEL_PILL_H } from '$zoomview/labelLayout';
	import { toW3cAnnotation } from '$zoomview/annotationTargets';
	import { OSD_VIEWER_DEFAULTS, initialSourceFor, swapInMainSource } from '$zoomview/viewerInit';

	const BASE_LABEL_FONT_SIZE = 12;
	const LABEL_FONT_FAMILY = 'system-ui,sans-serif';
	const BASE_LEADER_WIDTH = 1.5;
	const BASE_ANNOTATION_STROKE_WIDTH = 1.5;
	// a terrain label repeats an annotation when it carries the same name
	// within this fraction of the image width of the annotation's box
	const SAME_NAME_REACH = 0.01;
	// the annotation look of the shared slat painter is ANNOTATION_PILL_PALETTE
	// ($lib/zoomLabels, shared with the admin graduation viewer): green like
	// the boxes; a detection's pill brings its own red (see getAnnotatorStyle)
	const DETECTION_LABEL_STROKE = 'rgba(255,51,51,0.9)';
	/** zoom factor per wheel notch with Shift held (plain wheel: zoomPerScroll) */
	const FINE_ZOOM_PER_SCROLL = 1.15;
	// terrain slats at scale 1 (see paintSkyPills / layoutSkyLabels)
	const TERRAIN_LABEL_FONT_PX = 11;
	const TERRAIN_LABEL_PAD_PX = 6;
	const TERRAIN_LABEL_PILL_H = 18;
	const TERRAIN_LABEL_LEADER = 14;
	const TERRAIN_LABEL_GAP = 3;
	let annotationScale = 1;
	let lastAppliedAnnotationScale = annotationScale;
	const DISPLAY_MENU_TEST_ID = 'osd-display-menu';
	let displayMenuBtnEl: HTMLButtonElement | null = null;
	$: displayMenuOpen = $dropdownMenuState.visible && $dropdownMenuState.testId === DISPLAY_MENU_TEST_ID;

	const scaled = () => {
		const scale = annotationScale;
		return {
			scale,
			strokeWidth: BASE_ANNOTATION_STROKE_WIDTH * scale,
		};
	};

	function getAnnotatorStyle(): (annotation: any) => DrawingStyle {
		const strokeWidth = scaled().strokeWidth;
		return (annotation: any) =>
			isDetectionId(annotation?.id)
				? {
					fill: '#ff3333',
					fillOpacity: 0.08,
					stroke: '#ff3333',
					strokeWidth,
					strokeOpacity: 0.9,
				}
				: {
					fill: '#00ff00',
					fillOpacity: 0.04,
					stroke: '#00ff00',
					strokeWidth,
					strokeOpacity: 0.6,
				};
	}

	function applyAnnotatorScaleStyle() {
		if (!annotator) return;
		annotator.setStyle(getAnnotatorStyle());
	}

	function onAnnotationScaleChanged() {
		applyAnnotatorScaleStyle();
		lastDrawFingerprint = '';
		scheduleDrawLabels();
		scheduleDrawTerrain(); // the terrain slats scale with it too
	}

	$: if (annotationScale !== lastAppliedAnnotationScale) {
		lastAppliedAnnotationScale = annotationScale;
		onAnnotationScaleChanged();
	}

	/** Build the display/actions menu (share + annotation scale).
	 *  The scale slider snippet is declared in markup, so it's passed in from
	 *  the click handler where it's in lexical scope. */
	function buildDisplayMenuItems(scaleSnippet: Snippet, fogSnippet: Snippet): DropdownMenuItem[] {
		const items: DropdownMenuItem[] = [];
		if ($photoInFront) {
			items.push({
				id: 'share',
				label: 'Share photo',
				icon: Share,
				testId: 'osd-share',
				onclick: handleShare,
			});
			// web only: the Android webview has no print dialog to hand over to
			if (!TAURI) {
				items.push({
					id: 'print',
					label: 'Print view',
					icon: Printer,
					testId: 'osd-print-view',
					onclick: enterPrintMode,
				});
			}
			items.push({ type: 'divider' });
		}
		items.push({ type: 'custom', id: 'annotation-scale', render: scaleSnippet });
		// (the terrain overlay toggle is a first-class toolbar button; its
		// visibility slider lives here, next to the other display knobs)
		if (terrainOverlay && $showTerrainOverlay) {
			items.push({ type: 'divider' });
			items.push({ type: 'custom', id: 'terrain-fog', render: fogSnippet });
		}
		return items;
	}

	/** Toggle the display/actions menu from the toolbar menu button. */
	function toggleDisplayMenu(scaleSnippet: Snippet, fogSnippet: Snippet) {
		track('displayMenu');
		if (!displayMenuBtnEl) return;
		toggleDropdownMenu(buildDisplayMenuItems(scaleSnippet, fogSnippet), displayMenuBtnEl, {
			placement: 'below-left',
			testId: DISPLAY_MENU_TEST_ID,
		});
	}

	// ---- one label layout for annotations and terrain labels ----
	//
	// Both kinds are slats rising from their anchors (layoutSkyLabels), placed
	// in ONE pass so neither is drawn across the other: named annotations
	// first (the visitor's own content), then the terrain overlay's labels,
	// then "?" boxes. A label that does not fit is not shown — its box still
	// is, and still opens its menu — and gets its turn when the visitor zooms
	// in. Nothing is culled against the canvas before placing, so which labels
	// show depends on the zoom alone: panning slides them, it never swaps them.
	type LabelCandidate = SkyLabelInput & {
		src: 'annotation' | 'terrain';
		/** annotation: unshortened text, own outline colour, box on screen,
		 *  a `?` nobody has named yet */
		full?: string;
		stroke?: string;
		boxVisible?: boolean;
		placeholder?: boolean;
		detection?: boolean;
		/** annotation: its box on screen; and whether the view has moved the
		 *  label off its plain anchor (slid down a box, hung under one) */
		rect?: ScreenRect;
		slid?: boolean;
		/** the label's plain anchor in image pixels (an annotation's: the
		 *  top-centre of its box, wherever the view has slid the slat to) */
		ix: number;
		iy: number;
		/** terrain: what the label claims */
		kind?: string;
		cls?: LabelClass;
		facts?: OverlayLabel;
	};
	type AnnotationPill = SkyLabel &
		LabelCandidate & {
			/** shown although it lost its place: the hovered / selected annotation */
			forced?: boolean;
			/** found its place off the photo, in the band above or below it */
			rail?: 'top' | 'bottom';
		};
	// from which zoom each label shows (labelMinScales), for the candidate
	// list it was worked out for
	let minScaleCache: { key: string; scales: number[] } = { key: '', scales: [] };
	let annotationPills: AnnotationPill[] = [];
	// annotations whose box is on screen, and how many of them got no label
	let visibleAnnotationCount = 0;
	let hiddenLabelCount = 0;
	/** the annotation under the mouse: its label shows even where it lost its place */
	let hoveredLabelId: string | null = null;
	/** the annotation picked from the list of hidden names: its label shows
	 *  until the next tap, wherever the layout stands */
	let focusedLabelId: string | null = null;
	/** the names in view the layout had no room for (the count's list) */
	let hiddenLabelList: { id: string; label: string }[] = [];
	let hiddenLabelMenu: { id: string; label: string }[] = [];
	let hiddenChipEl: HTMLButtonElement | null = null;
	// bumped by every new layout; each canvas remembers the one it painted
	let layoutSeq = 0;
	let paintedLabelSeq = -1;
	let paintedTerrainSeq = -1;

	// measureText is the expensive part of a layout and the answers never
	// change: one per (font, text)
	const textWidths = new Map<string, number>();
	function labelTextWidth(ctx: CanvasRenderingContext2D, font: string, text: string): number {
		const key = `${font}\n${text}`;
		let w = textWidths.get(key);
		if (w === undefined) {
			if (textWidths.size > 5000) textWidths.clear();
			ctx.font = font;
			w = ctx.measureText(text).width;
			textWidths.set(key, w);
		}
		return w;
	}

	/** Lay out every label for the current view — unless that view is already
	 *  laid out (lastDrawFingerprint, which whatever changes the labels
	 *  without moving the view clears). */
	function ensureLabelLayout() {
		if (!labelCanvas || !viewer?.viewport) return;
		const ctx = labelCanvas.getContext('2d');
		const item = getMainTiledImage();
		const size = item?.getContentSize();
		if (!ctx || !item || !size?.x || !size?.y) return;
		const W = overlayW;
		const H = overlayH;
		const to = imageToScreenAffine(item);
		const k = annotationScale;
		const terrain = $showTerrainOverlay ? terrainOverlay : null;
		const forced = [hoveredLabelId, viewSelectedAnnotation?.id, focusedLabelId].filter((id): id is string => !!id);
		// what sits on top of the photo's upper edge: the toolbar and the
		// close button, as spans of the canvas with the height they cover
		const box = container?.getBoundingClientRect();
		const topChrome = box
			? [toolbarEl, closeBtnEl].flatMap((el) => {
					const r = el?.getBoundingClientRect();
					return r && r.width > 0
						? [{ x0: r.left - box.left, x1: r.right - box.left, bottom: r.bottom - box.top }]
						: [];
				})
			: [];
		// what a label placed in the bands must not cover: that chrome, the
		// title and the notices at the bottom, and on the print sheet the QR
		// tile — which is the one thing no label at all may run under
		const screenRect = (el: Element | null | undefined): ScreenRect[] => {
			const r = box && el?.getBoundingClientRect();
			return r && box && r.width > 0 && r.height > 0
				? [{ x0: r.left - box.left, y0: r.top - box.top, x1: r.right - box.left, y1: r.bottom - box.top }]
				: [];
		};
		const qrTile = printMode ? screenRect(printQrEl) : [];
		const keepClear: ScreenRect[] = [
			...topChrome.map((c) => ({ x0: c.x0, y0: 0, x1: c.x1, y1: c.bottom })),
			...Array.from(bottomChromeEl?.children ?? []).flatMap(screenRect),
			...qrTile
		];

		// the view (where two opposite image corners land), and everything
		// else a layout depends on that can change under an unmoved view
		const fp = [
			W,
			H,
			k,
			printMode ? 1 : 0,
			to.x(0, 0).toFixed(2),
			to.y(0, 0).toFixed(2),
			to.x(size.x, size.y).toFixed(2),
			to.y(size.x, size.y).toFixed(2),
			terrain ? `fog${terrainFogKm ?? ''}` : '',
			forced.join(','),
			keepClear.map((c) => [c.x0, c.y0, c.x1, c.y1].map(Math.round).join(':')).join(',')
		].join('|');
		if (fp === lastDrawFingerprint) return;
		lastDrawFingerprint = fp;

		const angle = (SKY_LABEL_ANGLE_DEG * Math.PI) / 180;
		const sin = Math.sin(angle);
		const cos = Math.cos(angle);
		const annotationFont = `bold ${BASE_LABEL_FONT_SIZE * k}px ${LABEL_FONT_FAMILY}`;
		const annotationPillH = LABEL_PILL_H * k;
		const annotationLeader = ANNOTATION_LABEL_LEADER * k;
		const annotationCandidate = (idx: number): LabelCandidate => {
			const p = parsedAnnotations[idx];
			const ax = to.x(p.x0, p.y0);
			const ay = to.y(p.x0, p.y0);
			const bx = to.x(p.x1, p.y1);
			const by = to.y(p.x1, p.y1);
			const pillW = labelTextWidth(ctx, annotationFont, p.label) + LABEL_PAD * 2 * k;
			// the highest anchor whose whole slat still fits under the canvas
			// top: a box up there carries its label inside itself
			const minY = annotationLeader + pillW * sin + annotationPillH * cos + 2;
			const rect = { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) };
			let anchor = slatAnchor(rect, W, H, minY);
			// … and under the toolbar or the close button, where the slat would
			// rise into one: the same slide, by that much more. A box too
			// short to slide in hangs its label below itself (anchor.drop).
			const pad = 4 * k;
			const under = topChrome
				.filter((c) => anchor.cx + pillW * cos > c.x0 - pad && anchor.cx - annotationPillH * sin < c.x1 + pad)
				.reduce((m, c) => Math.max(m, c.bottom + pad), 0);
			if (under > 0 && anchor.visible) anchor = slatAnchor(rect, W, H, minY + under);
			return {
				src: 'annotation',
				id: p.dbId,
				label: p.label,
				full: p.full,
				cx: anchor.cx,
				cy: anchor.cy,
				pillW,
				pillH: annotationPillH,
				// negative where the label hangs: the slat then starts below
				// its anchor, and the leader runs down to it
				leader: annotationLeader - anchor.drop,
				stroke: p.detection ? DETECTION_LABEL_STROKE : undefined,
				boxVisible: anchor.visible,
				placeholder: p.placeholder,
				detection: p.detection,
				rect,
				slid:
					anchor.visible &&
					(anchor.drop > 0 || Math.abs(anchor.cy - rect.y0) > 0.01 || Math.abs(anchor.cx - (rect.x0 + rect.x1) / 2) > 0.01),
				ix: (p.x0 + p.x1) / 2,
				iy: p.y0
			};
		};

		const candidates: LabelCandidate[] = labelOrderNamed.map(annotationCandidate);
		if (terrain) {
			// the fit is scale-invariant, so the image's own pixel space is as
			// valid a box as the bench's contain-fitted one (see drawTerrainNow)
			const proj = createOverlayProjector(effectiveFit(terrain), size.x, size.y);
			const terrainFont = `${TERRAIN_LABEL_FONT_PX * k}px system-ui, sans-serif`;
			const fogKm = terrainFogKm ?? fogBounds(terrain).defaultKm;
			const fogM = fogKm !== null ? fogKm * 1000 : Infinity;
			const sameSpot = size.x * SAME_NAME_REACH;
			for (const m of terrain.labels ?? []) {
				// labels are baked out to the document's max range; the fog cuts them
				if (m.distance_m > fogM) continue;
				const pt = proj.projectAzimuth(m.azimuth_deg, m.elev_deg);
				if (!pt) continue;
				// an annotation already names it, right here: the visitor's
				// label stands, the computed one would only repeat it
				if (annotationNamedAt(m.name, pt.x, sameSpot)) continue;
				const label = labelText(m, { km: true });
				candidates.push({
					src: 'terrain',
					label,
					cx: to.x(pt.x, pt.y),
					cy: to.y(pt.x, pt.y),
					pillW: Math.ceil(labelTextWidth(ctx, terrainFont, label)) + TERRAIN_LABEL_PAD_PX * 2 * k,
					kind: m.kind,
					cls: m.class ?? 'mass',
					facts: m,
					ix: pt.x,
					iy: pt.y
				});
			}
		}
		for (const idx of labelOrderPlaceholders) candidates.push(annotationCandidate(idx));

		const gap = TERRAIN_LABEL_GAP * k;
		const terrainPillH = TERRAIN_LABEL_PILL_H * k;
		const terrainLeader = TERRAIN_LABEL_LEADER * k;
		// Zooming in must only ever add labels. Placed greedily at every zoom
		// a label can vanish on the way in (its neighbour appears and takes
		// its room); so each label shows from its own scale on, the one from
		// which nothing before it covers it any more (labelMinScales). The
		// scales depend on the labels alone, not on the view: worked out once
		// per set of labels. With the photo rotated on screen the slats'
		// geometry is another, and the plain greedy layout stands in.
		const scale = to.x(1, 0) - to.x(0, 0);
		const upright = scale > 0 && Math.abs(to.y(1, 0) - to.y(0, 0)) < 1e-9 * scale;
		let due = candidates;
		if (upright) {
			let h = candidates.length;
			for (const c of candidates) {
				h = (Math.imul(h, 31) + Math.round(c.ix * 4)) | 0;
				h = (Math.imul(h, 31) + Math.round(c.iy * 4)) | 0;
				h = (Math.imul(h, 31) + Math.round(c.pillW * 4) + (c.src === 'annotation' ? 1 : 0)) | 0;
			}
			const key = `${candidates.length}|${h}|${k}`;
			if (minScaleCache.key !== key) {
				minScaleCache = {
					key,
					scales: labelMinScales(
						candidates.map((c) => ({
							x: c.ix,
							y: c.iy,
							pillW: c.pillW,
							// the label's nominal slat: where the view has slid one
							// (c.leader) is this frame's business, not the ranking's
							pillH: c.src === 'annotation' ? annotationPillH : terrainPillH,
							leader: c.src === 'annotation' ? annotationLeader : terrainLeader
						})),
						gap,
						SKY_LABEL_ANGLE_DEG
					)
				};
			}
			const scales = minScaleCache.scales;
			due = candidates.filter((_, i) => scale >= scales[i]);
		}
		// on the print sheet nothing runs under the QR tile: a label that
		// would is left out here (and may still find a place in a band)
		if (qrTile.length) {
			due = due.filter(
				(c) =>
					!slatMeetsAny(
						{ ...c, pillH: c.pillH ?? terrainPillH, angle, ox: c.cx, oy: c.cy - (c.leader ?? terrainLeader) },
						qrTile
					)
			);
		}

		// The labels on their plain anchors are clear of each other by
		// construction (above). One the view has slid somewhere else — down a
		// box whose top is off screen, under a box too short for it — is not
		// part of that bargain: its plain place has left the screen and it
		// stays as a courtesy. So those go second, and take what room is left:
		// each tries its place, then further down its box, a slat's pitch at
		// a time. Zoomed into a tall box, its name is still there to be read.
		const slidOnes = upright ? due.filter((c) => c.slid) : [];
		const placed: (LabelCandidate & SkyLabel & { rail?: 'top' | 'bottom' })[] = layoutSkyLabels(
			upright ? due.filter((c) => !c.slid) : due,
			W,
			H,
			{ pillH: terrainPillH, leader: terrainLeader, gap, cull: false }
		);
		const pitch = (annotationPillH + gap) / cos + 1;
		for (const c of slidOnes) {
			const hangs = (c.leader ?? annotationLeader) < annotationLeader;
			for (let n = 0; n < 8; n++) {
				const cy = c.cy + n * pitch;
				if (n > 0 && (hangs || !c.rect || cy > c.rect.y1)) break;
				const slat = { ...c, cy, pillH: annotationPillH, angle, ox: c.cx, oy: cy - (c.leader ?? annotationLeader) };
				if (placed.some((p) => slatsOverlap(p, slat, gap)) || slatMeetsAny(slat, qrTile)) continue;
				placed.push(slat);
				break;
			}
		}

		// Rails: a panorama fitted to the window is a strip of photo between
		// two empty bands. The names that found no room on the photo are
		// offered the bands (placeRailLabels) — the visitor's own names only,
		// in their order of priority; a `?`, a detection or a computed terrain
		// label has no business out there.
		if (upright) {
			const photoTop = to.y(0, 0);
			const photoBottom = to.y(0, size.y);
			if (photoTop > annotationPillH * 2 || H - photoBottom > annotationPillH * 2) {
				const has = new Set(placed.map((p) => p.id));
				const waiting = candidates.filter(
					(c): c is LabelCandidate & { rect: ScreenRect } =>
						c.src === 'annotation' && !c.placeholder && !c.detection && !!c.rect && !has.has(c.id)
				);
				placed.push(
					...placeRailLabels(waiting, placed, { photoTop, photoBottom, top: 2, bottom: H - 2 }, {
						pillH: annotationPillH,
						gap,
						angleDeg: SKY_LABEL_ANGLE_DEG,
						avoid: keepClear
					})
				);
			}
		}

		// what is on screen goes to the painters; an off-screen slat only took
		// part so that the result does not depend on the pan
		const labelled = new Set<string>();
		const annotationShown: AnnotationPill[] = [];
		const terrainShown: typeof terrainPills = [];
		for (const p of placed) {
			if (p.src === 'annotation' && p.id) labelled.add(p.id);
			if (!slatOnCanvas(p, W, H)) continue;
			if (p.src === 'annotation') annotationShown.push(p);
			else terrainShown.push(p as (typeof terrainPills)[number]);
		}
		// A `?` is the last thing to show: while a name in view is still
		// waiting for room, no placeholder is drawn — a screen of question
		// marks beside unlabelled landmarks reads as if nothing were known.
		// (They still take part in the layout, last, so they cost nobody a
		// place; and this is the one thing a pan can switch, as the unnamed
		// box that was holding them back leaves the view.)
		const nameWaiting = candidates.some(
			(c) => c.src === 'annotation' && !c.placeholder && c.boxVisible && !!c.id && !labelled.has(c.id)
		);
		if (nameWaiting) {
			for (let i = annotationShown.length - 1; i >= 0; i--) {
				if (annotationShown[i].placeholder) annotationShown.splice(i, 1);
			}
			for (const c of candidates) if (c.placeholder && c.id) labelled.delete(c.id);
		}
		let visible = 0;
		let hidden = 0;
		const hiddenNames: { id: string; label: string }[] = [];
		// "in view" is the box or its label: a slat can reach onto the screen
		// from a box just off it, and the count must agree with the picture
		const slatInView = new Set(annotationShown.map((p) => p.id));
		for (const c of candidates) {
			if (c.src !== 'annotation' || !c.id) continue;
			if (!c.boxVisible && !slatInView.has(c.id)) continue;
			// the count is of names: a `?` without its pill is no label lost
			if (!c.placeholder) visible++;
			if (labelled.has(c.id)) continue;
			// counted as hidden even while the pointer reveals it: the count
			// says what the layout had room for, and must not flicker on hover
			if (!c.placeholder) {
				hidden++;
				hiddenNames.push({ id: c.id, label: c.full ?? c.label });
			}
			if (forced.includes(c.id)) {
				annotationShown.push({
					...c,
					pillH: c.pillH ?? annotationPillH,
					angle,
					ox: c.cx,
					oy: c.cy - (c.leader ?? annotationLeader),
					forced: true
				});
			}
		}
		annotationPills = annotationShown;
		terrainPills = terrainShown;
		hiddenLabelList = hiddenNames;
		if (visible !== visibleAnnotationCount) visibleAnnotationCount = visible;
		if (hidden !== hiddenLabelCount) hiddenLabelCount = hidden;
		layoutSeq++;
	}

	function drawLabelsNow() {
		if (!labelCanvas || !viewer?.viewport) return;
		ensureLabelLayout();
		// the terrain canvas paints from the same layout: an annotation that
		// moved may have freed, or taken, a terrain label's place
		if (paintedTerrainSeq !== layoutSeq) scheduleDrawTerrain();
		if (paintedLabelSeq === layoutSeq) return;
		paintedLabelSeq = layoutSeq;

		const ctx = overlayContext(labelCanvas);
		if (!ctx) return;
		const k = annotationScale;
		ctx.clearRect(0, 0, overlayW, overlayH);
		ctx.font = `bold ${BASE_LABEL_FONT_SIZE * k}px ${LABEL_FONT_FAMILY}`;
		// Painting is the terrain slats' own painter ($terrain/labelPills),
		// with the annotation look: no anchor dot (the box is the marker), the
		// leader starting on the box's edge, an outline in the box's colour.
		// On paper every pill is black on white — the colours are a screen thing.
		// A rail label's long leader is not drawn here but on the canvas
		// below (drawTerrainNow), under the terrain slats it crosses; this
		// canvas gets its pill, with nothing left of the leader.
		paintSkyPills(
			ctx,
			annotationPills.map((p) => ({
				...p,
				...(p.rail ? { cx: p.ox, cy: p.oy } : {}),
				...(printMode ? { stroke: undefined } : {})
			})),
			{
				scale: k,
				anchorDot: false,
				leaderLift: 0,
				leaderWidth: printMode ? BASE_LEADER_WIDTH * PRINT_LEADER_WIDTH_MUL : BASE_LEADER_WIDTH,
				palette: printMode ? ANNOTATION_PILL_PALETTE_PRINT : ANNOTATION_PILL_PALETTE
			}
		);

		// Expose resolved label state for Playwright tests
		if (typeof window !== 'undefined') {
			(window as any).__labelDebugCmds = annotationPills;
			(window as any).__labelDebugTerrainCmds = terrainPills;
			(window as any).__labelDebugStats = {
				visible: visibleAnnotationCount,
				hidden: hiddenLabelCount,
				terrain: terrainPills.length,
				rail: annotationPills.filter((p) => p.rail).length,
				hiddenIds: hiddenLabelList.map((h) => h.id)
			};
		}
	}

	/** The annotation under the mouse (the smallest box, where boxes nest)
	 *  shows its label even where the layout had no room for it. */
	function onLabelHover(e: PointerEvent) {
		if (e.pointerType !== 'mouse' || !viewer?.viewport || !container) return;
		const item = getMainTiledImage();
		if (!item) return;
		const box = container.getBoundingClientRect();
		const img = item.viewportToImageCoordinates(
			viewer.viewport.viewerElementToViewportCoordinates(
				new OpenSeadragon.Point(e.clientX - box.left, e.clientY - box.top)
			)
		);
		let hit: ParsedAnnotation | null = null;
		let hitArea = Infinity;
		for (const p of parsedAnnotations) {
			if (img.x < p.x0 || img.x > p.x1 || img.y < p.y0 || img.y > p.y1) continue;
			const area = (p.x1 - p.x0) * (p.y1 - p.y0);
			if (area < hitArea) {
				hit = p;
				hitArea = area;
			}
		}
		setHoveredLabel(hit?.dbId ?? null);
	}

	function clearLabelHover() {
		setHoveredLabel(null);
	}

	/** The count is a button: it lists the names that did not fit, as they
	 *  stand now. Touch has no hover, so this is its way to the rest. */
	function openHiddenLabels(list: Snippet<[{ close: () => void }]>) {
		if (!hiddenChipEl) return;
		track('hiddenLabels');
		hiddenLabelMenu = [...hiddenLabelList].sort((a, b) => a.label.localeCompare(b.label));
		toggleDropdownMenu(
			[
				{ type: 'header', label: 'Labels not shown here' },
				{ type: 'custom', id: 'hidden-labels', render: list }
			],
			hiddenChipEl,
			{ placement: 'above-left', testId: 'osd-hidden-labels-menu' }
		);
	}

	/** Go to an annotation and show its label: close enough to see what it
	 *  marks (the photo's own pixels, or the whole box with room around it if
	 *  that is larger), never further out than the view already is. */
	function focusAnnotation(id: string) {
		const p = parsedAnnotations.find((a) => a.dbId === id);
		const item = getMainTiledImage();
		if (!p || !item || !viewer?.viewport || !container) return;
		focusedLabelId = id;
		const cx = (p.x0 + p.x1) / 2;
		const cy = (p.y0 + p.y1) / 2;
		const w = Math.max((p.x1 - p.x0) * 4, container.offsetWidth);
		const h = Math.max((p.y1 - p.y0) * 3, container.offsetHeight);
		const now = item.viewportToImageRectangle(viewer.viewport.getBounds());
		if (now.width <= w || now.height <= h) {
			viewer.viewport.panTo(item.imageToViewportCoordinates(cx, cy));
		} else {
			viewer.viewport.fitBoundsWithConstraints(item.imageToViewportRectangle(cx - w / 2, cy - h / 2, w, h));
		}
		scheduleDrawLabels();
	}

	function setHoveredLabel(id: string | null) {
		if (id === hoveredLabelId) return;
		hoveredLabelId = id;
		scheduleDrawLabels();
	}

	let drawTerrainRaf = 0;

	function scheduleDrawTerrain() {
		if (!drawTerrainRaf) {
			drawTerrainRaf = requestAnimationFrame(() => {
				drawTerrainRaf = 0;
				drawTerrainNow();
			});
		}
	}

	/**
	 * The image→screen mapping as a plain affine, sampled from OSD once per
	 * frame instead of per point: converting 4000 skyline vertices through
	 * imageToViewportCoordinates every frame would be the whole frame budget.
	 * Three probes capture translation, scale AND rotation exactly, because
	 * the underlying transform is affine.
	 */
	function imageToScreenAffine(item: any) {
		const conv = (x: number, y: number) =>
			viewer.viewport.viewportToViewerElementCoordinates(
				item.imageToViewportCoordinates(x, y)
			);
		const o = conv(0, 0);
		const ex = conv(1, 0);
		const ey = conv(0, 1);
		return {
			x: (ix: number, iy: number) => o.x + ix * (ex.x - o.x) + iy * (ey.x - o.x),
			y: (ix: number, iy: number) => o.y + ix * (ex.y - o.y) + iy * (ey.y - o.y)
		};
	}

	function drawTerrainNow() {
		if (!terrainCanvas) return;
		const ctx = overlayContext(terrainCanvas);
		if (!ctx) return;
		const W = overlayW;
		const H = overlayH;
		ctx.clearRect(0, 0, W, H);
		// the labels of both kinds come out of one layout; if this draw is
		// the one that renewed it (the fog moved), the annotation canvas is
		// stale too
		ensureLabelLayout();
		paintedTerrainSeq = layoutSeq;
		if (paintedLabelSeq !== layoutSeq) scheduleDrawLabels();
		// the long leaders of the labels out in the bands (rails): on this
		// canvas, first, so that every slat of either kind lies over them —
		// thin and dim, they cross the photo and should not pull at the eye
		const railPills = annotationPills.filter((p) => p.rail);
		if (railPills.length) {
			ctx.strokeStyle = printMode ? 'rgba(0,0,0,0.5)' : 'rgba(255,255,255,0.45)';
			ctx.lineWidth = Math.max(1, annotationScale * 0.75);
			ctx.beginPath();
			for (const p of railPills) {
				ctx.moveTo(p.cx, p.cy);
				ctx.lineTo(p.ox, p.oy);
			}
			ctx.stroke();
		}
		if (!$showTerrainOverlay || !terrainOverlay || !viewer?.viewport) return;
		const item = getMainTiledImage();
		if (!item) return;
		const size = item.getContentSize();
		if (!size?.x || !size?.y) return;

		const fit = effectiveFit(terrainOverlay);
		// the fit is scale-invariant, so the image's own pixel space is as
		// valid a box as the bench's contain-fitted one — same curve either way
		const proj = createOverlayProjector(fit, size.x, size.y);
		const to = imageToScreenAffine(item);

		// horizon: the baked skyline at the fit's default visibility, or — when
		// the visitor moved the fog — one recomputed from the depth blob at
		// that cutoff (kept until the fog changes again). Stroked as separate
		// runs so sky gaps break the line instead of being bridged by a chord.
		const bakedFog = fogBounds(terrainOverlay).defaultKm;
		const useBaked = terrainFogKm === null || (bakedFog !== null && Math.abs(terrainFogKm - bakedFog) < 0.05);
		let skyline = terrainOverlay.skyline;
		if (!useBaked && terrainFogKm !== null) {
			if (fogSkyline && Math.abs(fogSkyline.km - terrainFogKm) < 0.05) skyline = fogSkyline.skyline;
			else if (fogSkylineFailed === null || Math.abs(fogSkylineFailed - terrainFogKm) >= 0.05)
				void ensureFogSkyline(terrainFogKm); // draws baked meanwhile, redraws when ready
		}
		const runs = skylinePolylines(skyline, proj, fit);
		for (const [width, color] of [
			[4, 'rgba(0,0,0,0.55)'],
			[1.8, 'rgba(255,220,50,0.95)']
		] as [number, string][]) {
			ctx.lineWidth = width;
			ctx.strokeStyle = color;
			ctx.beginPath();
			for (const run of runs) {
				let pen = false;
				for (const p of run) {
					const sx = to.x(p.x, p.y);
					const sy = to.y(p.x, p.y);
					// cull generously: a vertex just off-canvas still anchors
					// the segment that crosses it
					if (sx < -W || sx > 2 * W || sy < -H || sy > 2 * H) {
						pen = false;
						continue;
					}
					if (pen) ctx.lineTo(sx, sy);
					else ctx.moveTo(sx, sy);
					pen = true;
				}
			}
			ctx.stroke();
		}

		// peak labels: sky-anchored pills above their summits, laid out in
		// screen space by the same layouter the bench and terrain viewer use —
		// here in one pass with the annotation labels (ensureLabelLayout, which
		// filled terrainPills above); what a label CLAIMS decides its text
		// (summit → name + OSM elevation, mass → name, direction → name,
		// painted dim). Tap a pill for the evidence behind it.
		// terrain labels honour the same "Label scale" slider as annotations:
		// every length is a base × the scale, and the layouter's slat pitch
		// follows automatically (it is derived from the pill height), so
		// bigger labels simply thin themselves out
		const k = annotationScale;
		ctx.font = `${TERRAIN_LABEL_FONT_PX * k}px system-ui, sans-serif`;
		ctx.textBaseline = 'middle';
		paintSkyPills(ctx, terrainPills, printMode
			? { scale: k, leaderWidth: PRINT_SKY_LEADER_WIDTH, palette: SKY_PILL_PALETTE_PRINT }
			: { scale: k });

		// the answer to the last click: a marker where the user asked, with
		// its coordinates
		if (terrainPick) {
			const sx = to.x(terrainPick.imgX, terrainPick.imgY);
			const sy = to.y(terrainPick.imgX, terrainPick.imgY);
			ctx.beginPath();
			ctx.arc(sx, sy, 6 * k, 0, Math.PI * 2);
			ctx.strokeStyle = 'rgba(0,0,0,0.7)';
			ctx.lineWidth = 3 * k;
			ctx.stroke();
			ctx.strokeStyle = 'rgba(120,220,255,0.98)';
			ctx.lineWidth = 1.6 * k;
			ctx.stroke();
			// the readout itself is DOM, not canvas: it carries a link to the
			// map and a copy button, and canvas text cannot be clicked. It
			// rides here so it follows the marker on every pan and zoom.
			terrainPickScreen = { x: sx, y: sy + 10 * k };
		} else {
			terrainPickScreen = null;
		}
	}

	/** Recompute the skyline at `km` from the depth blob (fetched on first
	 * need, the same bytes the click-back uses) and redraw. */
	async function ensureFogSkyline(km: number) {
		const ov = terrainOverlay;
		const ref = ov?.depth;
		if (!ov || !ref || fogSkylineLoading) return;
		fogSkylineLoading = true;
		terrainPickBusy = !overlayDepthReady(ref.url);
		scheduleDrawTerrain();
		try {
			const depth = await loadOverlayDepth(ref.url, ref);
			if (terrainOverlay !== ov) return; // photo changed meanwhile
			const elev = skylineFromDepth(ref, depth, km * 1000);
			const stepAz = ref.az_step_deg ?? (ref.width > 1 ? (((ref.az_end - ref.az_start) % 360) + 360) % 360 / (ref.width - 1) : 0);
			fogSkyline = { km, skyline: { az_start: ref.az_start, az_step: stepAz, elev_deg: elev } };
			fogSkylineFailed = null;
		} catch (e) {
			console.warn('[OSD] fog skyline failed:', e);
			fogSkylineFailed = km; // keep drawing the baked skyline; no retry until the fog changes
		} finally {
			fogSkylineLoading = false;
			terrainPickBusy = false;
			scheduleDrawTerrain();
		}
	}

	async function copyTerrainPick() {
		if (!terrainPick) return;
		const text = `${terrainPick.lat.toFixed(5)}, ${terrainPick.lon.toFixed(5)}`;
		try {
			await navigator.clipboard.writeText(text);
			terrainPickCopied = true;
			setTimeout(() => (terrainPickCopied = false), 1500);
		} catch {
			/* clipboard blocked (insecure origin, permission) — the link still works */
		}
	}

	function setTerrainFog(km: number | null) {
		terrainFogKm = km;
		scheduleDrawTerrain();
	}

	/** True when an image-space point lands inside a visible hillview
	 *  annotation's rectangle. Reads the annotator's own layer, so it agrees
	 *  with what annotorious will select from the same click — and it is
	 *  empty when the annotations toggle is off. Detections don't count:
	 *  they are not selectable, so they open no menu and must not eat the
	 *  terrain click. */
	function annotationAt(imgX: number, imgY: number): boolean {
		if (!annotator) return false;
		try {
			for (const a of annotator.getAnnotations()) {
				if (isDetectionId(a.id)) continue;
				const sel = (a as any).target?.selector;
				const rawSel = Array.isArray(sel) ? sel[0] : sel;
				const g = rawSel?.type === 'RECTANGLE' ? rawSel.geometry : null;
				if (g && imgX >= g.x && imgX <= g.x + g.w && imgY >= g.y && imgY <= g.y + g.h) return true;
			}
		} catch {
			/* annotator mid-teardown */
		}
		return false;
	}

	/**
	 * Click-anywhere → coordinates. The depth buffer is fetched here, on the
	 * first ask, because it is two orders of magnitude heavier than everything
	 * else the overlay needs and most viewers never click at all.
	 */
	async function pickTerrainAt(imgX: number, imgY: number) {
		const ref = terrainOverlay?.depth;
		if (!terrainOverlay || !ref || terrainPickBusy) return;
		const item = getMainTiledImage();
		const size = item?.getContentSize();
		if (!size?.x || !size?.y) return;
		terrainPickBusy = !overlayDepthReady(ref.url);
		scheduleDrawTerrain();
		try {
			const depth = await loadOverlayDepth(ref.url, ref);
			const pick = pickFromOverlay(terrainOverlay, depth, imgX, imgY, size.x, size.y);
			terrainPickCopied = false;
			terrainPick = pick
				? {
						lat: pick.lat,
						lon: pick.lon,
						distance_m: pick.distance_m,
						azimuth_deg: pick.azimuth_deg,
						imgX,
						imgY
					}
				: null;
		} catch (e) {
			console.warn('[OSD] terrain pick failed:', e);
			terrainPick = null;
		} finally {
			terrainPickBusy = false;
			scheduleDrawTerrain();
		}
	}

	onMount(async () => {
		/*const [OSD, { createOSDAnnotator }] = await Promise.all([
			import('openseadragon'),
			import('@annotorious/openseadragon'),
		]);
		const OpenSeadragon = OSD.default ?? OSD;*/


		// If we have a fallback thumbnail (likely browser-cached), show it
		// immediately while the main source (DZI or full-size) loads.
		// Source selection + swap logic live in $zoomview/viewerInit
		// (extracted for reuse by the enrichment workbench; behavior pinned
		// by unit tests there).
		console.log('[OSD] fallback_url:', JSON.stringify(data.fallback_url), 'main url:', JSON.stringify(data.url));
		// lets the print stylesheet hide the page underneath (see @media print)
		document.body.classList.add('hv-zoomview-open');
		pageTitleBefore = document.title;
		const initial = initialSourceFor(data.fallback_url, data.pyramid, data.url);
		usingFallback = initial.usingFallback;

		viewer = new OpenSeadragon.Viewer({
			...OSD_VIEWER_DEFAULTS,
			element: container,
			tileSources: initial.source
			//debugMode: true
		});

		viewer.addHandler('open', () => {
			console.log('[OSD] open event fired, usingFallback:', usingFallback, 'itemCount:', viewer.world.getItemCount());
			// Real source loaded directly, or fallback thumbnail loaded (from
			// browser cache) — either way, dismiss the spinner
			isLoading = false;
			applyInitialBounds();
			if (!usingFallback) return;
			swapInMainSource(viewer, buildTileSource(data.pyramid, data.url));
		});

		viewer.addHandler('open-failed', (event: any) => {
			console.error('[OSD] open-failed event:', event);
			isLoading = false;
			errorMessage = 'Failed to load image';
			throw new Error(`[OSD] open-failed: ${event?.message || event?.source || JSON.stringify(event)}`);
		});

		// Mount Annotorious on the OSD viewer
		// Drawing starts disabled; the toolbar toggle enables it for authenticated users.
		annotator = createOSDAnnotator(viewer, {
			drawingEnabled: false,
			// Detections are read-only overlays — never selectable
			userSelectAction: (a: any) => isDetectionId(a?.id) || pressOnLabel ? UserSelectAction.NONE : UserSelectAction.SELECT,
			style: getAnnotatorStyle(),
			drawingMode: 'drag'
		});

		// Direct store observer: catches geometry changes during drag (the
		// updateAnnotation event only fires for body changes or on deselect).
		// This keeps the labels tracking the shape in real time.
		annotator.state.store.observe(({ changes }: any) => {
			const updated = changes.updated;
			if (!updated?.length) return;
			let changed = false;
			for (const { newValue } of updated) {
				const sel = newValue.target?.selector;
				if (sel?.type !== 'RECTANGLE' || !sel.geometry) continue;
				const dbId = uiToDb.get(newValue.id);
				if (!dbId) continue;
				const idx = parsedAnnotations.findIndex((p) => p.dbId === dbId);
				if (idx < 0) continue;
				const g = sel.geometry;
				parsedAnnotations[idx] = {
					...parsedAnnotations[idx],
					x0: g.x,
					y0: g.y,
					x1: g.x + g.w,
					y1: g.y + g.h,
				};
				changed = true;
			}
			if (changed) {
				lastDrawFingerprint = '';
				scheduleDrawLabels();
			}
		});

		// When the user finishes drawing a shape, open the edit panel for labelling.
		annotator.on('createAnnotation', (annotation: any) => {
			track('annotationCreate', {photo: data.photo_id ?? ''});
			console.log('[OSD] createAnnotation event — uiId:', annotation.id, 'target:', annotation.target);
			const textBody =
				(annotation.body?.find((b: any) => b.purpose === 'commenting')?.value) ?? '';
			// Park the annotation and open the edit panel so the user can type a label.
			pendingNewAnnotation = annotation;
			editBody = textBody || '?';
			// Synthesize an editingAnnotation so the panel renders.  It has no real
			// DB id yet — saveEditBody checks pendingNewAnnotation to decide the path.
			editingAnnotation = {
				id: '__pending__',
				photo_id: data.photo_id!,
				user_id: '',
				body: textBody,
				target: annotation.target,
				is_current: true,
				superseded_by: null,
				created_at: null,
				event_type: 'created',
				owner_username: null,
			};
			originalW3cSnapshot = deepClone(annotation);
			originalDbId = null;
			// Pause drawing while the panel is open so accidental drags
			// don't create more shapes.  Mode stays as 'draw'.
			annotator.setDrawingEnabled(false);
		});

		annotator.on('updateAnnotation', async (annotation: any, previous: any) => {
			track('annotationUpdate', {photo: data.photo_id ?? ''});
			console.log('[OSD] updateAnnotation event — uiId:', previous.id, '→ annotation:', annotation.id);
			// After our own save/cancel, setSelected() may trigger a shape commit — ignore it.
			if (suppressedUiIds.delete(previous.id)) {
				console.log('[OSD] updateAnnotation — suppressed (post-save/cancel) for', previous.id);
				return;
			}
			// When the edit panel is open, defer persistence — the Save button commits everything.
			// This avoids saving intermediate shape drags to the server.
			if (editingAnnotation) {
				console.log('[OSD] updateAnnotation — edit panel open, deferring persistence');
				return;
			}
			const body =
				annotation.body?.find((b: any) => b.purpose === 'commenting')?.value ?? '';
			const dbId = uiToDb.get(previous.id);
			if (!dbId) {
				console.warn('[OSD] updateAnnotation: no DB ID for UI ID', previous.id, '— map contents:', [...uiToDb.entries()]);
				showError('Failed to update — annotation mapping lost');
				return;
			}
			console.log('[OSD] updateAnnotation — uiId:', previous.id, '→ dbId:', dbId, ', body:', body);
			try {
				const dims = getImageDims();
				const saved = await updateAnnotation(dbId, {
					body,
					target: targetToNormalized(annotation.target, dims.w, dims.h),
				});
				console.log('[OSD] updateAnnotation — saved, old dbId:', dbId, '→ new dbId:', saved.id);
				// Update maps: UI ID now points to new DB row
				uiToDb.set(previous.id, saved.id);
				dbToUi.delete(dbId);           // old DB ID no longer valid
				dbToUi.set(saved.id, previous.id);
				// Update local annotations array
				annotations = annotations.filter((a) => a.id !== dbId).concat(saved);
				rebuildParsedAnnotations();
				scheduleDrawLabels();
			} catch (e) {
				console.error('[OSD] Failed to update annotation:', e);
				showError('Failed to update annotation');
			}
		});

		annotator.on('deleteAnnotation', async (annotation: any) => {
			console.log('[OSD] deleteAnnotation event — uiId:', annotation.id);
			const dbId = uiToDb.get(annotation.id);
			if (!dbId) {
				console.warn('[OSD] deleteAnnotation: no DB ID for UI ID', annotation.id, '— ignoring (map contents:', [...uiToDb.entries()], ')');
				return;  // programmatic remove or unknown — ignore
			}
			console.log('[OSD] deleteAnnotation — uiId:', annotation.id, '→ dbId:', dbId, ', deleting on server');
			try {
				await deleteAnnotation(dbId);
				console.log('[OSD] deleteAnnotation — deleted dbId:', dbId, ', cleaning up maps');
				uiToDb.delete(annotation.id);
				dbToUi.delete(dbId);
				annotations = annotations.filter((a) => a.id !== dbId);
				rebuildParsedAnnotations();
				scheduleDrawLabels();
			} catch (e) {
				console.error('[OSD] Failed to delete annotation:', e);
				showError('Failed to delete annotation');
			}
		});

		annotator.on('clickAnnotation', (annotation: any, originalEvent: PointerEvent) => {
			console.log('[OSD] clickAnnotation event — uiId:', annotation.id, 'mode:', annotationMode);
			track('annotationClick', {id: annotation.id});
			// Re-clicking an already-selected shape fires no selectionChanged, so
			// reopen the menu here — otherwise a shape whose menu was dismissed
			// (Escape) would need a deselect round-trip before it responds again.
			if (annotationMode !== 'edit' && viewSelectedAnnotation
				&& uiToDb.get(annotation.id) === viewSelectedAnnotation.id) {
				openViewAnnotationMenu();
			}
		});

		// Open the edit panel when Annotorious actually selects an annotation,
		// not on click (which can fire without selection happening).
		// Also auto-save on deselect so there's no silent data loss.
		annotator.on('selectionChanged', (selected: any[]) => {
			console.log('[OSD] selectionChanged — count:', selected.length, 'mode:', annotationMode,
				selected.length > 0 ? 'uiId:' + selected[0].id : '');
			if (selected.length > 0 && annotationMode === 'edit') {
				const annotation = selected[0];
				const uiId = annotation.id;
				const dbId = uiToDb.get(uiId);
				if (!dbId) {
					console.warn('[OSD] selectionChanged: no DB ID for UI ID', uiId);
					return;
				}
				// If we're already editing this annotation, don't reset the text input
				if (editingAnnotation && editingAnnotation.id === dbId) return;
				const match = annotations.find((a) => a.id === dbId);
				editingAnnotation = match ?? null;
				editBody = match?.body ?? '';
				// Capture snapshot for Cancel revert — must use store.getAnnotation
				// (internal format) not getAnnotationById (W3C-serialized), because
				// the deselect comparison uses internal format.
				originalDbId = dbId;
				const internal = annotator.state.store.getAnnotation(uiId);
				originalW3cSnapshot = internal ? deepClone(internal) : null;
				console.log('[OSD] selectionChanged — editing dbId:', dbId, 'body:', editBody);
			} else if (selected.length > 0 && annotationMode !== 'edit') {
				// View-mode selection: open the annotation's context menu
				const annotation = selected[0];
				const uiId = annotation.id;
				const dbId = uiToDb.get(uiId);
				if (!dbId) { clearViewSelection(); return; }
				const match = annotations.find((a) => a.id === dbId);
				if (!match) { clearViewSelection(); return; }

				// Extract geometry for positioning
				const sel = annotation.target?.selector;
				const rawSel = Array.isArray(sel) ? sel[0] : sel;
				const g = rawSel?.type === 'RECTANGLE' ? rawSel.geometry : null;
				if (!g) { clearViewSelection(); return; }

				viewSelectedAnnotation = match;
				viewSelectedGeometry = { x: g.x, y: g.y, w: g.w, h: g.h };
				updateMenuAnchor();
				openViewAnnotationMenu();
				scheduleDrawLabels(); // its label shows while it is selected
				console.log('[OSD] selectionChanged — view-selected dbId:', dbId);
			} else if (selected.length === 0 && editingAnnotation) {
				saveEditBody();
			} else if (selected.length === 0) {
				// a tap on a label deselects whatever was selected; the menu
				// that tap opens is the label's own and stays
				clearViewSelection(pressOnLabel);
			}
		});

		// The canvas is created imperatively so it can't use Svelte scoped styles;
		// inline style is intentional here.
		labelCanvas = document.createElement('canvas');
		// width/height:100% matter: a <canvas> is a replaced element, so
		// inset:0 alone leaves it at its bitmap size — fine on screen, where
		// that IS the container size, but in print the container is scaled
		// and the overlays must scale with OSD's (100%-sized) canvas.
		labelCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:3';
		labelCanvas.dataset.testid = 'osd-label-canvas';
		container.appendChild(labelCanvas);

		// Layer order, bottom to top: terrain horizon, its slat leaders and
		// slats (2) — annotation slats (3). The annotation labels are the
		// user's own content and must stay readable over a horizon line that
		// spans the whole frame. The two kinds of slat come out of ONE layout
		// (ensureLabelLayout), so neither is drawn across the other; the only
		// label that can cover a neighbour is the one a hover or a selection
		// forces, and it is an annotation's, on the top layer.
		terrainCanvas = document.createElement('canvas');
		terrainCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2';
		terrainCanvas.dataset.testid = 'osd-terrain-canvas';
		container.appendChild(terrainCanvas);

		resizeObserver = new ResizeObserver(syncOverlayCanvasSizes);
		resizeObserver.observe(container);

		// the label of the box under the mouse shows even where it lost its
		// place (touch has no hover: there a tap on the box opens its menu)
		container.addEventListener('pointermove', onLabelHover, { passive: true });
		container.addEventListener('pointerleave', clearLabelHover);
		container.addEventListener('pointerdown', onLabelPress, true);

		viewer.addHandler('viewport-change', scheduleDrawLabels);
		viewer.addHandler('update-viewport',  scheduleDrawLabels);
		viewer.addHandler('viewport-change', scheduleDrawTerrain);
		viewer.addHandler('update-viewport',  scheduleDrawTerrain);
		viewer.addHandler('viewport-change', emitViewportBounds);
		viewer.addHandler('update-viewport',  emitViewportBounds);

		// Shift+wheel: fine zoom steps (zoomPerScroll is 2.5× per notch —
		// right for getting somewhere, useless for framing). Browsers report
		// a shifted wheel as a HORIZONTAL delta and OSD derives its step from
		// deltaY alone, so without this Shift+wheel does nothing; the wheel is
		// read here directly, whichever axis it landed on.
		viewer.addHandler('canvas-scroll', (event: any) => {
			if (!event.shift) return;
			const oe = event.originalEvent as WheelEvent | undefined;
			const delta = oe ? (oe.deltaY || oe.deltaX) : 0;
			if (!delta) return;
			event.preventDefaultAction = true;
			const factor = delta < 0 ? FINE_ZOOM_PER_SCROLL : 1 / FINE_ZOOM_PER_SCROLL;
			viewer.viewport.zoomBy(factor, viewer.viewport.pointFromPixel(event.position, true));
			viewer.viewport.applyConstraints();
		});

		// Close the viewer when the user clicks/taps the black background
		// outside the image bounds (mirrors original ZoomView behaviour).
		// event.quick distinguishes a tap/click from a pan/zoom drag — OSD sets
		// quick=false when the pointer moved significantly before release.
		viewer.addHandler('canvas-click', (event: any) => {
			if (!event.quick || annotationMode !== 'view') return;
			const pt = event.position; // viewer-element coordinates
			// the label called up from the list has been seen: a tap lets it go
			if (focusedLabelId) {
				focusedLabelId = null;
				scheduleDrawLabels();
			}

			// Check if click hits an annotation label slat.
			// Labels use pointer-events: none so touch events pass through to
			// OSD for pinch-zoom; we handle label taps here via hit-testing
			// (with the same touch slop as the terrain slats). A forced label
			// is painted over its neighbours, so it is asked first.
			const slop = 4 * annotationScale;
			const hitPill =
				hitSkyLabel(annotationPills.filter((p) => p.forced), pt.x, pt.y, slop) ??
				hitSkyLabel(annotationPills, pt.x, pt.y, slop);
			if (hitPill) {
				event.preventDefaultAction = true;
				handleCanvasLabelClick(hitPill);
				return;
			}

			const itemCount = viewer.world.getItemCount();
			const item = itemCount > 0 ? viewer.world.getItemAt(itemCount - 1) : null;
			if (!item) { onClose(); return; }
			const imgBounds = item.getBounds(); // viewport coordinates
			const scrBounds = viewer.viewport.viewportToViewerElementRectangle(imgBounds);

			// Terrain overlay on: a tap ON the photo asks "what am I looking
			// at?" instead of doing nothing. Taps outside the image still fall
			// through to the close-on-background behaviour below.
			if ($showTerrainOverlay && terrainOverlay) {
				// a tap on a label pill reveals what the label is claiming
				const pill = hitSkyLabel(terrainPills, pt.x, pt.y, 4 * annotationScale);
				if (pill) {
					event.preventDefaultAction = true;
					terrainLabelInfo = {
						name: pill.facts.name,
						cls: pill.facts.class ?? 'mass',
						evidence: labelEvidence(pill.facts),
						x: pill.ox,
						y: pill.oy + 4
					};
					return;
				}
				terrainLabelInfo = null;
			}
			if ($showTerrainOverlay && terrainOverlay?.depth) {
				const inside =
					pt.x >= scrBounds.x && pt.x <= scrBounds.x + scrBounds.width &&
					pt.y >= scrBounds.y && pt.y <= scrBounds.y + scrBounds.height;
				if (inside) {
					event.preventDefaultAction = true;
					const vpPt = viewer.viewport.viewerElementToViewportCoordinates(pt);
					const imgPt = item.viewportToImageCoordinates(vpPt);
					// A click landing on an annotation belongs to the
					// annotation: annotorious is opening its menu from this
					// same click, and two popups for one tap is noise. Any
					// existing pick card yields as well.
					if (annotationAt(imgPt.x, imgPt.y)) {
						terrainPick = null;
						scheduleDrawTerrain();
						return;
					}
					pickTerrainAt(imgPt.x, imgPt.y);
					return;
				}
			}

			// Expand the interaction zone around the image to at least 50% of
			// the container in each dimension.  Taps inside this zone do NOT
			// close the viewer — this makes thin panoramas much easier to
			// pinch-zoom without accidentally dismissing the viewer.
			const cw = container.offsetWidth;
			const ch = container.offsetHeight;
			const minW = cw * 0.5;
			const minH = ch * 0.5;
			let zx = scrBounds.x;
			let zy = scrBounds.y;
			let zw = scrBounds.width;
			let zh = scrBounds.height;
			if (zw < minW) {
				const cx = zx + zw / 2;
				zx = cx - minW / 2;
				zw = minW;
			}
			if (zh < minH) {
				const cy = zy + zh / 2;
				zy = cy - minH / 2;
				zh = minH;
			}

			if (
				pt.x < zx ||
				pt.x > zx + zw ||
				pt.y < zy ||
				pt.y > zy + zh
			) {
				event.preventDefaultAction = true;
				event.originalEvent?.stopPropagation?.();
				event.originalEvent?.preventDefault?.();
				// Delay close so the overlay stays in the DOM long enough to
				// absorb the browser's touch→click synthesis (~300ms on mobile).
				// Without this, the overlay unmounts and the synthesized click
				// falls through to the map underneath.
				setTimeout(onClose, 50);
			}
		});

		// Load annotations after viewer is ready
		if (data.photo_id) {
			loadAnnotations();
		}
	});

	// Track mobile keyboard via Visual Viewport API
	function onViewportResize() {
		const vv = window.visualViewport;
		if (vv) {
			keyboardOffset = window.innerHeight - vv.height;
		}
	}
	if (typeof window !== 'undefined' && window.visualViewport) {
		window.visualViewport.addEventListener('resize', onViewportResize);
	}

	onDestroy(() => {
		clearViewSelection();
		document.body.classList.remove('hv-zoomview-open');
		printPageStyle?.remove();
		printPageStyle = null;
		if (pageTitleBefore !== null) {
			document.title = pageTitleBefore;
			pageTitleBefore = null;
		}
		window.visualViewport?.removeEventListener('resize', onViewportResize);
		resizeObserver?.disconnect();
		container?.removeEventListener('pointermove', onLabelHover);
		container?.removeEventListener('pointerleave', clearLabelHover);
		container?.removeEventListener('pointerdown', onLabelPress, true);
		viewer?.removeHandler('viewport-change', scheduleDrawLabels);
		viewer?.removeHandler('update-viewport',  scheduleDrawLabels);
		viewer?.removeHandler('viewport-change', scheduleDrawTerrain);
		viewer?.removeHandler('update-viewport',  scheduleDrawTerrain);
		viewer?.removeHandler('viewport-change', emitViewportBounds);
		viewer?.removeHandler('update-viewport',  emitViewportBounds);
		if (viewportBoundsTimeout) { clearTimeout(viewportBoundsTimeout); viewportBoundsTimeout = null; }
		if (ratingMessageTimeout) { clearTimeout(ratingMessageTimeout); ratingMessageTimeout = null; }
		zoomViewportBounds.set(null);
		if (drawLabelsRaf) { cancelAnimationFrame(drawLabelsRaf); drawLabelsRaf = 0; }
		if (drawTerrainRaf) { cancelAnimationFrame(drawTerrainRaf); drawTerrainRaf = 0; }
		// the decoded depth buffer is megabytes — don't hold it once the zoom
		// view is gone
		releaseOverlayDepth();
		annotator?.destroy?.();
		viewer?.destroy?.();
	});

	function setAnnotationMode(mode: AnnotationMode) {
		if (!annotator) return;
		annotationMode = mode;
		clearViewSelection();
		annotator.setDrawingEnabled(mode === 'draw');
		const selectAction = mode === 'edit' ? UserSelectAction.EDIT
			: mode === 'view' ? UserSelectAction.SELECT
			: UserSelectAction.NONE;
		// Detections are read-only overlays — never selectable/editable
		// … and neither is the box under a label, for a press on that label
		annotator.setUserSelectAction((a: any) => isDetectionId(a?.id) || pressOnLabel ? UserSelectAction.NONE : selectAction);
		if (mode !== 'edit') {
			annotator.setSelected();
			cancelEditBody();
		}
		if (mode === 'draw') {
			annotator.setDrawingTool('rectangle');
		}
	}

	function cancelEditBody() {
		const snapshot = originalW3cSnapshot;
		const wasCreate = !!pendingNewAnnotation;

		if (pendingNewAnnotation && annotator) {
			// Create path: discard the unpersisted shape entirely
			console.log('[OSD] cancelEditBody — removing unpersisted shape:', pendingNewAnnotation.id);
			try { annotator.removeAnnotation(pendingNewAnnotation); } catch (_) {}
			pendingNewAnnotation = null;
		}

		// Clear panel state before deselecting so the selectionChanged handler
		// doesn't re-enter via saveEditBody.
		editingAnnotation = null;
		editBody = '';
		originalW3cSnapshot = null;
		originalDbId = null;

		// Suppress the lifecycle event that the revert will trigger.
		// Must be set BEFORE the store update so the handler sees it.
		if (snapshot) suppressedUiIds.add(snapshot.id);

		// Revert the store to the internal-format snapshot captured at selection
		// time.  Do NOT use Origin.SILENT — that skips the rendering observer,
		// leaving the annotation visually in the moved position.  The default
		// origin (LOCAL) triggers both the rendering layer and the lifecycle
		// bridge; the latter is suppressed by suppressedUiIds above.
		if (snapshot && annotator && !wasCreate) {
			try {
				annotator.state.store.updateAnnotation(
					snapshot.id,
					snapshot
				);
				console.log('[OSD] cancelEditBody — reverted shape to original snapshot');
			} catch (e) {
				console.warn('[OSD] cancelEditBody — could not revert shape:', e);
			}
		}
		annotator?.setSelected?.();

		// After cancel on a new shape, return to view mode (one-shot draw).
		if (wasCreate && annotationMode === 'draw') {
			setAnnotationMode('view');
		}
	}

	async function saveEditBody() {
		if (!editingAnnotation || !annotator) return;

		// ── Create path: new shape not yet persisted ──
		if (pendingNewAnnotation) {
			const ann = pendingNewAnnotation;
			const body = editBody;
			console.log('[OSD] saveEditBody (create) — uiId:', ann.id, 'body:', body);
			try {
				const dims = getImageDims();
				const saved = await createAnnotation(data.photo_id!, {
					body,
					target: targetToNormalized(ann.target, dims.w, dims.h),
				});
				console.log('[OSD] saveEditBody (create) — saved, uiId:', ann.id, '→ dbId:', saved.id);
				annotations = [...annotations, saved];
				uiToDb.set(ann.id, saved.id);
				dbToUi.set(saved.id, ann.id);
				// Sync the body into Annotorious so subsequent edits carry it.
				annotator.state.store.updateAnnotation(ann.id, {
					...ann,
					body: [{ type: 'TextualBody', value: body, purpose: 'commenting' }],
				}, Origin.SILENT);
				rebuildParsedAnnotations();
				scheduleDrawLabels();
			} catch (e) {
				console.error('[OSD] saveEditBody (create) — failed:', e);
				annotator.removeAnnotation(ann);
				showError('Failed to save annotation');
			}
			// Clean up panel state
			suppressedUiIds.add(ann.id);
			annotator.setSelected();
			pendingNewAnnotation = null;
			editingAnnotation = null;
			editBody = '';
			originalW3cSnapshot = null;
			originalDbId = null;
			// After saving a new shape, return to view mode (one-shot draw).
			if (annotationMode === 'draw') {
				setAnnotationMode('view');
			}
			return;
		}

		// ── Update path: existing annotation ──
		const dbId = editingAnnotation.id;
		const uiId = dbToUi.get(dbId);
		if (!uiId) {
			console.warn('[OSD] saveEditBody: no UI ID for DB ID', dbId);
			showError('Could not save — annotation mapping lost');
			cancelEditBody();
			return;
		}
		console.log('[OSD] saveEditBody — uiId:', uiId, 'dbId:', dbId, 'newBody:', editBody);
		// Get the current W3C annotation (with any shape changes the user made)
		const w3c = annotator.getAnnotationById(uiId);
		if (!w3c) {
			console.warn('[OSD] saveEditBody: annotation not found in Annotorious, uiId:', uiId);
			showError('Could not save — annotation not found in viewer');
			cancelEditBody();
			return;
		}
		try {
			// Persist body + target (possibly moved shape) to server
			const dims = getImageDims();
			const saved = await updateAnnotation(dbId, {
				body: editBody,
				target: targetToNormalized(w3c.target, dims.w, dims.h),
			});
			console.log('[OSD] saveEditBody — saved, old dbId:', dbId, '→ new dbId:', saved.id);
			// Update ID maps (supersede chain)
			uiToDb.set(uiId, saved.id);
			dbToUi.delete(dbId);
			dbToUi.set(saved.id, uiId);
			// Update local annotations array
			annotations = annotations.filter((a) => a.id !== dbId).concat(saved);
			// Sync the body into Annotorious silently (so it reflects the new label)
			annotator.state.store.updateAnnotation(uiId, {
				...w3c,
				body: [{ type: 'TextualBody', value: editBody, purpose: 'commenting' }],
			}, Origin.SILENT);
			rebuildParsedAnnotations();
			scheduleDrawLabels();
			// Deselect — mark this annotation so the editor's deselect-commit
			// doesn't trigger a redundant server persist.
			suppressedUiIds.add(uiId);
			annotator.setSelected();
			// Close panel state
			editingAnnotation = null;
			editBody = '';
			originalW3cSnapshot = null;
			originalDbId = null;
		} catch (e) {
			console.error('[OSD] saveEditBody — failed:', e);
			showError('Failed to update annotation');
			// Revert shape and close panel so the user isn't stuck
			cancelEditBody();
		}
	}

	async function deleteEditingAnnotation() {
		if (!editingAnnotation || !annotator) return;

		// Create path: shape isn't persisted yet — just discard it
		if (pendingNewAnnotation) {
			cancelEditBody();
			return;
		}

		const dbId = editingAnnotation.id;
		const uiId = dbToUi.get(dbId);
		console.log('[OSD] deleteEditingAnnotation — dbId:', dbId, 'uiId:', uiId);
		try {
			await deleteAnnotation(dbId);
			// Clean up maps
			if (uiId) {
				uiToDb.delete(uiId);
				// Remove from Annotorious silently (avoid triggering the deleteAnnotation handler again)
				try { annotator.removeAnnotation(uiId); } catch (_) {}
			}
			dbToUi.delete(dbId);
			annotations = annotations.filter((a) => a.id !== dbId);
			rebuildParsedAnnotations();
			scheduleDrawLabels();
			// Close panel
			editingAnnotation = null;
			editBody = '';
			originalW3cSnapshot = null;
			originalDbId = null;
		} catch (e) {
			console.error('[OSD] deleteEditingAnnotation — failed:', e);
			showError('Failed to delete annotation');
			// Close panel so the user isn't stuck — annotation remains on canvas
			editingAnnotation = null;
			editBody = '';
			originalW3cSnapshot = null;
			originalDbId = null;
		}
	}

	async function hideEditingAnnotation() {
		if (!editingAnnotation || !annotator) return;

		// Create path: shape isn't persisted yet — nothing to hide (the button
		// isn't rendered in that state either)
		if (pendingNewAnnotation) return;

		const dbId = editingAnnotation.id;
		const uiId = dbToUi.get(dbId);
		console.log('[OSD] hideEditingAnnotation — dbId:', dbId, 'uiId:', uiId);
		try {
			await hideAnnotation(dbId);
			// Same cleanup as delete: the hidden row is no longer displayed here
			// (it stays a calibration anchor in the enrichment workbench)
			if (uiId) {
				uiToDb.delete(uiId);
				try { annotator.removeAnnotation(uiId); } catch (_) {}
			}
			dbToUi.delete(dbId);
			annotations = annotations.filter((a) => a.id !== dbId);
			rebuildParsedAnnotations();
			scheduleDrawLabels();
			// Close panel
			editingAnnotation = null;
			editBody = '';
			originalW3cSnapshot = null;
			originalDbId = null;
		} catch (e) {
			console.error('[OSD] hideEditingAnnotation — failed:', e);
			showError('Failed to hide annotation');
			// Close panel so the user isn't stuck — annotation remains on canvas
			editingAnnotation = null;
			editBody = '';
			originalW3cSnapshot = null;
			originalDbId = null;
		}
	}

	function autofocus(node: HTMLElement) { node.focus(); (node as HTMLInputElement).select?.(); }

	// Escape reaches the dropdown before it reaches handleKeydown (the menu
	// listens on document, this component on window) and the menu closes
	// itself — so by then there is no open menu left to see. Noted on the way
	// down instead, so that the Escape which dismissed a label's menu does
	// not go on to close the whole viewer.
	let menuOpenAtKeydown = false;
	function noteMenuAtKeydown() {
		menuOpenAtKeydown = $dropdownMenuState.visible;
	}

	function handleKeydown(e: KeyboardEvent) {
		// Don't handle shortcuts while typing in the edit panel input
		const tag = (e.target as HTMLElement)?.tagName;
		if (tag === 'INPUT' || tag === 'TEXTAREA') {
			if (e.key === 'Escape') {
				cancelEditBody();
			}
			return;
		}
		// the print view owns the keyboard: Escape leaves it (instead of
		// closing the viewer), everything else is inert — the view must stay
		// what the QR encodes
		if (printMode) {
			if (e.key === 'Escape') exitPrintMode();
			return;
		}
		if (e.key === 'Escape') {
			if (displayMenuOpen) {
				closeDropdownMenu();
			} else if (textModalContent) {
				textModalContent = null;
			} else if (editingAnnotation) {
				cancelEditBody();
			} else if (viewSelectedAnnotation) {
				clearViewSelection();
				annotator?.setSelected?.();
			} else if (menuOpenAtKeydown) {
				// a menu was up (a label's, opened from its slat): this Escape
				// was for it, and it has already closed itself
				closeDropdownMenu();
			} else {
				onClose();
			}
		} else if (e.key === 'd') {
			// gated like the buttons: no drawing/editing while the layer is hidden
			if ($showAnnotations && requireAuth()) setAnnotationMode(annotationMode === 'draw' ? 'view' : 'draw');
		} else if (e.key === 'e') {
			if ($showAnnotations && requireAuth()) setAnnotationMode(annotationMode === 'edit' ? 'view' : 'edit');
		} else {
			const rating = ratingShortcutFor(e);
			if (rating) {
				e.preventDefault();
				handleRatingKey(rating);
			}
		}
	}
</script>

<svelte:window on:keydown|capture={noteMenuAtKeydown} on:keydown={handleKeydown} on:beforeprint={onBeforePrint} on:afterprint={onAfterPrint} />

<div class="osd-overlay" class:print-mode={printMode} style:--print-ar={printAr} style:--label-scale={annotationScale} data-testid="osd-viewer-overlay">
	{#if $showPhotoInfoWindow}
		<PhotoInfoWindow photo={$photoInFront} variant="zoom"/>
	{/if}

	{#if $showTerrainOverlay && terrainPickBusy}
		<div class="terrain-busy" data-testid="osd-terrain-busy">reading terrain…</div>
	{/if}

	{#if $showTerrainOverlay && terrainPick && terrainPickScreen}
		{@const km = terrainPick.distance_m / 1000}
		<div
			class="terrain-pick-card"
			style="left:{terrainPickScreen.x}px; top:{terrainPickScreen.y}px; font-size:{11 *
				annotationScale}px"
			data-testid="osd-terrain-pick-card"
		>
			<a
				href={terrainPickMapUrl(terrainPick)}
				title={TAURI ? 'show this point on the map (closes the photo)' : 'open this point on the map in a new tab'}
				data-testid="osd-terrain-pick-map"
				onclick={handleTerrainPickClick}
				>{terrainPick.lat.toFixed(5)}, {terrainPick.lon.toFixed(5)}</a
			>
			<span class="terrain-pick-dist">· {km >= 10 ? Math.round(km) : km.toFixed(1)} km</span>
			<button class="linkish" onclick={copyTerrainPick} title="copy the coordinates"
				>{terrainPickCopied ? 'copied' : 'copy'}</button
			>
		</div>
	{/if}

	{#if $showTerrainOverlay && terrainLabelInfo}
		<div
			class="terrain-label-info"
			style="left:{terrainLabelInfo.x}px; top:{terrainLabelInfo.y}px; font-size:{11 * annotationScale}px"
			data-testid="osd-terrain-label-info"
		>
			<b>{terrainLabelInfo.name}</b> · {terrainLabelInfo.cls}<br />{terrainLabelInfo.evidence}
		</div>
	{/if}

	{#if printMode}
		<!-- Print view: the share-link QR dead centre (a scan reopens exactly
		     this view), with the site's name under it. data-url carries the
		     encoded link for tests. The hint strip is for the screen only —
		     @media print drops it. -->
		<div class="print-qr" bind:this={printQrEl} data-testid="osd-print-qr" data-url={printShareUrl ?? ''}>
			<canvas bind:this={printQrCanvas} data-testid="osd-print-qr-canvas"></canvas>
			<div class="print-qr-host" data-testid="osd-print-qr-host">{printShareHost || '…'}</div>
		</div>
		<div class="print-hint" data-testid="osd-print-hint">
			<span>Print view — <kbd>Ctrl</kbd>+<kbd>P</kbd> to print</span>
			<button class="print-hint-btn" onclick={() => window.print()} data-testid="osd-print-now">Print</button>
			<button class="print-hint-btn" onclick={exitPrintMode} data-testid="osd-print-exit">Exit</button>
			<span class="print-hint-link" class:long={printShareIsLong} data-testid="osd-print-link" title={printShareUrl ?? ''}>
				{#if !printShareUrl}
					minting link…
				{:else if printShareIsLong}
					⚠ short link unavailable — QR encodes {printShareLinkText}
				{:else}
					QR → {printShareLinkText}
				{/if}
			</span>
		</div>
	{/if}

	{#if !printMode}
	<!-- Close button -->
	<button class="close-btn" bind:this={closeBtnEl} onclick={onClose} aria-label="Close zoom view" data-testid="osd-viewer-close">
		<svg width="24" height="24" viewBox="0 0 24 24" fill="none">
			<path d="M18 6L6 18M6 6L18 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
		</svg>
	</button>

	<!-- Toolbar -->
	<div class="annotation-toolbar" bind:this={toolbarEl}>
		<button
			class="toolbar-btn toolbar-btn-menu"
			class:active={displayMenuOpen}
			bind:this={displayMenuBtnEl}
			onclick={() => toggleDisplayMenu(scaleControl, fogSnippet)}
			title="Menu"
			aria-label="Display and actions menu"
			data-testid="osd-display-menu-toggle"
			aria-haspopup="menu"
			aria-expanded={displayMenuOpen}
		>
			<MoreVertical size={18} aria-hidden="true" />
		</button>
		<button
			class="toolbar-btn toolbar-btn-info"
			class:active={$showPhotoInfoWindow}
			onclick={togglePhotoInfoWindow}
			title={$showPhotoInfoWindow ? 'Hide photo info' : 'Show photo info'}
			aria-pressed={$showPhotoInfoWindow}
			data-testid="osd-photo-info-toggle"
		>
			<Info size={16} aria-hidden="true" /><span class="toolbar-btn-label">Info</span>
		</button>
		{#if terrainOverlay}
			<!-- only where there is something to show: most photos have no
			     graduated overlay, and a dead toggle is worse than no toggle -->
			<button
				class="toolbar-btn toolbar-btn-terrain"
				class:active={$showTerrainOverlay}
				onclick={() => showTerrainOverlay.update((v) => !v)}
				title={$showTerrainOverlay ? 'Hide terrain horizon and peak labels' : 'Show terrain horizon and peak labels'}
				aria-pressed={$showTerrainOverlay}
				data-testid="osd-terrain-toggle"
			>
				<Mountain size={16} aria-hidden="true" /><span class="toolbar-btn-label">Terrain</span>
			</button>
		{/if}
		<!-- always shown, unlike the terrain toggle: draw lives behind it, so
		     even an unannotated photo needs it to reach the pen -->
		<button
			class="toolbar-btn toolbar-btn-annotations"
			class:active={$showAnnotations}
			onclick={toggleAnnotations}
			title={$showAnnotations ? 'Hide annotations' : 'Show annotations'}
			aria-pressed={$showAnnotations}
			data-testid="osd-annotations-toggle"
		>
			<Tags size={16} aria-hidden="true" /><span class="toolbar-btn-label">Annotations</span>
		</button>
		{#if $showAnnotations}
			<button
				class="toolbar-btn toolbar-btn-draw"
				class:active={annotationMode === 'draw'}
				onclick={() => { if (requireAuth()) setAnnotationMode(annotationMode === 'draw' ? 'view' : 'draw'); }}
				title={annotationMode === 'draw' ? 'Stop drawing' : 'Draw annotation'}
				aria-label="Draw annotation"
				data-testid="osd-annotate-draw"
			>
				<span aria-hidden="true">✏️</span><span class="toolbar-btn-label">Draw</span>
			</button>
			<button
				class="toolbar-btn toolbar-btn-edit"
				class:active={annotationMode === 'edit'}
				onclick={() => { if (requireAuth()) setAnnotationMode(annotationMode === 'edit' ? 'view' : 'edit'); }}
				title={annotationMode === 'edit' ? 'Stop editing' : 'Edit annotations'}
				aria-label="Edit annotations"
				data-testid="osd-annotate-edit"
			>
				<span aria-hidden="true">🔧</span><span class="toolbar-btn-label">Edit</span>
			</button>
		{/if}
	</div>
	{/if}

	{#snippet hiddenLabelsList({ close }: { close: () => void })}
		<div class="hidden-labels-list" data-testid="osd-hidden-labels-list">
			{#each hiddenLabelMenu as entry (entry.id)}
				<button
					class="hidden-labels-item"
					onclick={() => { close(); focusAnnotation(entry.id); }}
					data-testid="osd-hidden-label-{entry.id}"
				>{entry.label}</button>
			{/each}
		</div>
	{/snippet}

	{#snippet fogSnippet()}
		{@const fb = terrainOverlay ? fogBounds(terrainOverlay) : { defaultKm: null, maxKm: null }}
		{@const maxKm = Math.max(10, Math.ceil(fb.maxKm ?? fb.defaultKm ?? 150))}
		{@const shown = terrainFogKm ?? fb.defaultKm ?? maxKm}
		<div class="display-menu-scale" data-testid="osd-terrain-fog">
			<div class="display-menu-scale-header">
				<label id="osd-terrain-fog-label" class="display-menu-scale-label" for="osd-terrain-fog-slider">Terrain visibility</label>
				<span class="display-menu-scale-value" aria-live="polite">
					{Math.round(shown)} km{#if terrainFogKm !== null && fb.defaultKm !== null && Math.abs(terrainFogKm - fb.defaultKm) >= 0.05}
						<button class="linkish" onclick={() => setTerrainFog(null)} title="back to this overlay's own visibility ({Math.round(fb.defaultKm)} km)">reset</button>{/if}
				</span>
			</div>
			<input
				id="osd-terrain-fog-slider"
				class="display-menu-scale-slider"
				type="range"
				min="5"
				max={maxKm}
				step="1"
				value={shown}
				oninput={(e) => setTerrainFog(e.currentTarget.valueAsNumber)}
				aria-labelledby="osd-terrain-fog-label"
				data-testid="osd-terrain-fog-slider"
			/>
			<div class="display-menu-hint">
				<!-- "photo's own" only when the fit actually carries a haze
				     reading; with none, the default IS the full baked reach and
				     calling that the photo's visibility would be a fiction -->
				{#if terrainOverlay?.fit.visibility_km != null}photo's own: {Math.round(terrainOverlay.fit.visibility_km)} km ·{/if} labels reach {maxKm} km{#if fogSkylineLoading} · reading terrain…{:else if fogSkylineFailed !== null && terrainFogKm !== null && Math.abs(fogSkylineFailed - terrainFogKm) < 0.05} · terrain unavailable — horizon shown as baked{/if}
			</div>
		</div>
	{/snippet}

	{#snippet scaleControl()}
		<div class="display-menu-scale" data-testid="osd-display-menu-scale">
			<div class="display-menu-scale-header">
				<label id="osd-annotation-scale-label" class="display-menu-scale-label" for="osd-annotation-scale">Label scale</label>
				<span class="display-menu-scale-value" aria-live="polite">{annotationScale.toFixed(1)}×</span>
			</div>
			<input
				id="osd-annotation-scale"
				class="display-menu-scale-slider"
				type="range"
				min="1"
				max="3"
				step="0.1"
				bind:value={annotationScale}
				aria-labelledby="osd-annotation-scale-label"
				data-testid="osd-annotation-scale-slider"
			/>
		</div>
	{/snippet}

	<!-- Share status message -->
	{#if shareMessage}
		<div class="share-message" class:error={shareMessageError}>{shareMessage}</div>
	{/if}

	<!-- Rating status message (no like/dislike buttons in this view) -->
	{#if ratingMessage}
		<div class="rating-message" data-testid="osd-rating-toast">{ratingMessage}</div>
	{/if}

	<!-- Loading indicator -->
	{#if isLoading}
		<div class="loading-overlay">
			<div class="spinner"></div>
		</div>
	{/if}

	<!-- Annotation body edit panel -->
	{#if editingAnnotation}
		<div class="edit-body-panel" data-testid="osd-edit-body-panel"
			style:bottom="{Math.max(16, keyboardOffset + 16)}px">
			<label class="edit-body-label" for="edit-body-input">Label</label>
			<input
				id="edit-body-input"
				class="edit-body-input"
				type="text"
				bind:value={editBody}
				onkeydown={(e) => { if (e.key === 'Enter') saveEditBody(); }}
				use:autofocus
				data-testid="osd-edit-body-input"
			/>
			<div class="edit-body-actions">
				<button class="edit-body-btn delete" onclick={deleteEditingAnnotation} data-testid="osd-edit-body-delete">Delete</button>
				{#if $isModerator && !pendingNewAnnotation}
					<button class="edit-body-btn hide" onclick={hideEditingAnnotation} data-testid="osd-edit-body-hide" title="Hide from viewers (kept as a calibration anchor)">Hide</button>
				{/if}
				<div style="flex:1"></div>
				<button class="edit-body-btn cancel" onclick={cancelEditBody} data-testid="osd-edit-body-cancel">Cancel</button>
				<button class="edit-body-btn save" onclick={saveEditBody} data-testid="osd-edit-body-save">Save</button>
			</div>
		</div>
	{/if}

	<!-- Clickable label slat overlays: invisible, focusable twins of the
	     slats painted on the label canvas -->
	{#each annotationPills as pill (pill.id)}
		<button
			class="label-click-target"
			style:left="{pill.ox}px"
			style:top="{pill.oy - pill.pillH}px"
			style:width="{pill.pillW}px"
			style:height="{pill.pillH}px"
			style:transform="rotate({(-pill.angle * 180) / Math.PI}deg)"
			data-testid="label-click-{pill.id}"
			onclick={(e) => handleLabelClick(e, pill)}
			aria-label="Annotation: {pill.full ?? pill.label}"
		></button>
	{/each}

	<!-- Annotation text detail modal -->
	{#if textModalContent}
		<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
		<div class="text-modal-overlay" data-testid="annotation-text-modal"
			onclick={() => { if (Date.now() - textModalOpenedAt > 40) textModalContent = null; }}>
			<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
			<div class="text-modal" onclick={(e) => e.stopPropagation()}>
				<!-- runs rendered without stray template whitespace: the body is
				     white-space: pre-wrap, so any newline here would be visible -->
				<p class="text-modal-body">{#each splitOnCoords(textModalContent) as run}{#if run.type === 'coords'}<a
							class="coord-link"
							href={coordsMapUrl(run.lat, run.lon)}
							target="_blank"
							rel="noopener noreferrer"
							data-testid="annotation-text-modal-coords"
							onclick={(e) => handleCoordLinkClick(e, run.text, run.lat, run.lon)}
						>{run.text}</a>{:else}{run.value}{/if}{/each}</p>
				<button class="text-modal-close" onclick={() => textModalContent = null} data-testid="annotation-text-modal-close">Close</button>
			</div>
		</div>
	{/if}

	<!-- Error message -->
	{#if errorMessage}
		<div class="error-banner">{errorMessage}</div>
	{/if}

	<!-- OpenSeadragon container -->
	<div bind:this={container} class="osd-container"></div>

	<!--
		Bottom chrome: how many annotation labels the current zoom has room
		for (when not all of them), the photo title and, while the terrain
		overlay is on, the data attribution — stacked in one strip.
	-->
	<div class="bottom-chrome" bind:this={bottomChromeEl}>
		{#if hiddenLabelCount > 0 && annotationMode === 'view' && !printMode}
			<button
				class="labels-hidden-chip"
				bind:this={hiddenChipEl}
				onclick={() => openHiddenLabels(hiddenLabelsList)}
				data-testid="osd-labels-hidden-count"
				aria-haspopup="menu"
				title="Labels are shown where they fit without covering each other. Zoom in, hover a box or click it to see the rest — or pick one from this list."
			>
				{visibleAnnotationCount - hiddenLabelCount} of {visibleAnnotationCount} labels shown · list the rest
			</button>
		{/if}
		{#if annotationMode === 'view'}
			<div class="filename-bar">{data.title || data.description || data.filename}</div>
		{/if}
		<!--
			Terrain data attribution. Displaying it is a LICENCE OBLIGATION, not
			decoration (docs/terrain-data-licensing.md): the DEM notice rides in
			each overlay because a render made from other sources carries a
			different one. Shown whenever the overlay is drawn, and the OSM credit
			only while its labels are on screen.
		-->
		{#if $showTerrainOverlay && terrainOverlay?.attribution}
			<!-- the notices below cover the TERRAIN OVERLAY only — the horizon line
			     and its peak labels. The photograph and its annotations are the
			     photographer's and Hillview's own; saying so is the difference
			     between crediting a source and appearing to license the photo.

			     Small screens collapse the notice behind the ⓘ button — the
			     OSMF-blessed exception for constrained displays; CC BY permits
			     any reasonable manner and Copernicus 6(b) requires the notice
			     to accompany the data, not to persist on screen. Desktop always
			     shows it: the collapsed class only bites inside the media query. -->
			<div
				class="terrain-attribution"
				class:collapsed={!attributionExpanded}
				data-testid="osd-terrain-attribution"
				title="Applies to the terrain horizon and its peak labels — not to the photograph or its annotations."
			>
				<span class="terrain-attribution-scope">Terrain overlay (horizon &amp; labels):</span>
				{terrainOverlay.attribution}{#if terrainOverlay.label_attribution && terrainOverlay.labels?.length}
					· {terrainOverlay.label_attribution}{/if}
			</div>
			<button
				class="terrain-attribution-toggle"
				onclick={() => (attributionExpanded = !attributionExpanded)}
				title="Terrain data attribution"
				aria-label="Terrain data attribution"
				aria-expanded={attributionExpanded}
				data-testid="osd-terrain-attribution-toggle"
			>ⓘ</button>
		{/if}
	</div>
</div>

<style>
	.osd-overlay {
		position: fixed;
		inset: 0;
		background: #000;
		z-index: 999999;
		display: flex;
		flex-direction: column;
		/* Use dynamic viewport height so the overlay shrinks when the
		   mobile keyboard is visible (supported in modern browsers). */
		height: 100dvh;
	}

	.osd-container {
		flex: 1;
		width: 100%;
		height: 100%;
		position: relative;
	}

	/* Annotorious CSS is imported in the parent component */

	.close-btn {
		position: absolute;
		top: calc(12px + var(--safe-area-inset-top, 0px));
		right: calc(12px + var(--safe-area-inset-right, 0px));
		z-index: 10;
		background: rgba(255,255,255,0.85);
		border: none;
		border-radius: 50%;
		width: 44px;
		height: 44px;
		display: flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
		color: #333;
	}

	.close-btn:hover { background: rgba(255,255,255,1); }

	.annotation-toolbar {
		position: absolute;
		top: calc(12px + var(--safe-area-inset-top, 0px));
		left: calc(12px + var(--safe-area-inset-left, 0px));
		z-index: 10;
		display: flex;
		gap: 6px;
	}

	.toolbar-btn {
		background: rgba(255,255,255,0.85);
		border: 2px solid transparent;
		border-radius: 8px;
		padding: 6px 10px;
		cursor: pointer;
		font-size: 13px;
		font-weight: 500;
		color: #222;
	}

	.toolbar-btn-menu {
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 6px;
		color: #444;
	}

	.toolbar-btn:hover {
		background: rgba(255,255,255,1);
	}

	.toolbar-btn-draw,
	.toolbar-btn-edit {
		display: inline-flex;
		align-items: center;
		gap: 5px;
	}

	.toolbar-btn-draw.active {
		border-color: #e2904a;
		background: rgba(226,144,74,0.75);
		color: #fff;
	}

	.toolbar-btn-draw.active:hover {
		background: rgba(226,144,74,0.9);
	}

	.toolbar-btn-edit.active {
		border-color: #4a90e2;
		background: rgba(74,144,226,0.75);
		color: #fff;
	}

	.toolbar-btn-edit.active:hover {
		background: rgba(74,144,226,0.9);
	}

	.toolbar-btn-menu.active {
		border-color: #6c757d;
		background: rgba(108,117,125,0.8);
		color: #fff;
	}

	.terrain-attribution-scope {
		font-weight: 600;
		opacity: 0.95;
	}

	.terrain-pick-card {
		position: absolute;
		z-index: 4;
		transform: translateX(-50%);
		display: flex;
		align-items: center;
		gap: 0.36em;
		white-space: nowrap;
		font-size: 11px; /* overridden inline by the label scale */
		line-height: 1.4;
		padding: 0.27em 0.64em;
		border-radius: 0.55em;
		color: #fff;
		background: rgba(10, 26, 44, 0.9);
		border: 1px solid rgba(120, 220, 255, 0.55);
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
	}

	.terrain-pick-card a {
		color: #8fd8ff;
		text-decoration: underline;
	}

	.terrain-pick-dist {
		opacity: 0.85;
	}

	.display-menu-hint {
		font-size: 11px;
		opacity: 0.7;
		margin-top: 2px;
	}
	.linkish {
		background: none;
		border: 0;
		color: inherit;
		text-decoration: underline;
		cursor: pointer;
		font: inherit;
		/* em, not px: these buttons sit inside cards whose font-size carries
		   the label scale, and a fixed size would stay small when the rest grew */
		font-size: 0.95em;
		padding: 0 0 0 0.5em;
	}

	.toolbar-btn-info {
		display: inline-flex;
		align-items: center;
		gap: 5px;
	}

	.toolbar-btn-info.active {
		border-color: #3b82f6;
		background: rgba(59,130,246,0.75);
		color: #fff;
	}

	.toolbar-btn-info.active:hover {
		background: rgba(59,130,246,0.9);
	}

	.toolbar-btn-terrain {
		display: inline-flex;
		align-items: center;
		gap: 5px;
	}

	.toolbar-btn-terrain.active {
		border-color: #5a8f3c;
		background: rgba(90,143,60,0.78);
		color: #fff;
	}

	.toolbar-btn-terrain.active:hover {
		background: rgba(90,143,60,0.92);
	}

	.toolbar-btn-annotations {
		display: inline-flex;
		align-items: center;
		gap: 5px;
	}

	.toolbar-btn-annotations.active {
		border-color: #8a6bbf;
		background: rgba(138,107,191,0.75);
		color: #fff;
	}

	.toolbar-btn-annotations.active:hover {
		background: rgba(138,107,191,0.9);
	}

	.display-menu-scale {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 8px 14px;
		min-width: 200px;
	}

	.display-menu-scale-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 8px;
	}

	.display-menu-scale-label {
		font-size: 13px;
		font-weight: 500;
		color: #1f2937;
	}

	.display-menu-scale-value {
		font-size: 13px;
		font-weight: 600;
		color: #1f2937;
	}

	.display-menu-scale-slider {
		width: 100%;
		margin: 0;
	}

	.share-message {
		position: absolute;
		top: calc(56px + var(--safe-area-inset-top, 0px));
		left: calc(12px + var(--safe-area-inset-left, 0px));
		z-index: 10;
		background: rgba(40, 167, 69, 0.9);
		color: white;
		padding: 8px 12px;
		border-radius: 4px;
		font-size: 14px;
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
		animation: fadeIn 0.3s ease;
	}

	.share-message.error {
		background: rgba(220, 53, 69, 0.9);
	}

	.rating-message {
		position: absolute;
		top: calc(56px + var(--safe-area-inset-top, 0px));
		left: 50%;
		transform: translateX(-50%);
		z-index: 10;
		background: rgba(33, 37, 41, 0.92);
		color: white;
		padding: 8px 14px;
		border-radius: 4px;
		font-size: 14px;
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
		animation: fadeIn 0.3s ease;
		pointer-events: none;
	}

	.loading-overlay {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(0,0,0,0.6);
		z-index: 5;
	}

	.spinner {
		width: 48px;
		height: 48px;
		border: 4px solid rgba(255,255,255,0.3);
		border-top-color: #fff;
		border-radius: 50%;
		animation: spin 0.8s linear infinite;
	}

	@keyframes spin { to { transform: rotate(360deg); } }
	@keyframes fadeIn { from { opacity: 0; transform: translateY(-10px); } to { opacity: 1; transform: translateY(0); } }

	.error-banner {
		position: absolute;
		bottom: 60px;
		left: 50%;
		transform: translateX(-50%);
		background: rgba(220,53,69,0.9);
		color: #fff;
		padding: 8px 16px;
		border-radius: 8px;
		font-size: 14px;
		z-index: 10;
	}

	.edit-body-panel {
		position: absolute;
		/* bottom is set via inline style (keyboardOffset-aware) */
		left: 50%;
		transform: translateX(-50%);
		z-index: 10;
		background: rgba(30,30,30,0.95);
		border: 1px solid rgba(255,255,255,0.2);
		border-radius: 10px;
		padding: 12px 16px;
		display: flex;
		flex-direction: column;
		gap: 8px;
		min-width: 260px;
		max-width: 90vw;
	}

	.edit-body-label {
		color: rgba(255,255,255,0.7);
		font-size: 12px;
		font-weight: 500;
	}

	.edit-body-input {
		background: rgba(255,255,255,0.1);
		border: 1px solid rgba(255,255,255,0.3);
		border-radius: 6px;
		color: #fff;
		padding: 8px 10px;
		font-size: 14px;
		outline: none;
	}

	.edit-body-input:focus {
		border-color: #4a90e2;
	}

	.edit-body-actions {
		display: flex;
		gap: 8px;
		justify-content: flex-end;
	}

	.edit-body-btn {
		border: none;
		border-radius: 6px;
		padding: 6px 14px;
		font-size: 13px;
		font-weight: 500;
		cursor: pointer;
	}

	.edit-body-btn.save {
		background: #4a90e2;
		color: #fff;
	}

	.edit-body-btn.save:hover { background: #357abd; }

	.edit-body-btn.cancel {
		background: rgba(255,255,255,0.15);
		color: #fff;
	}

	.edit-body-btn.cancel:hover { background: rgba(255,255,255,0.25); }

	.edit-body-btn.delete {
		background: #dc3545;
		color: #fff;
	}

	.edit-body-btn.delete:hover { background: #c82333; }

	.edit-body-btn.hide {
		background: #b45309;
		color: #fff;
	}

	.edit-body-btn.hide:hover { background: #92400e; }

	.text-modal-overlay {
		position: absolute;
		inset: 0;
		z-index: 20;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(0,0,0,0.5);
	}

	.text-modal {
		background: rgba(30,30,30,0.95);
		border: 1px solid rgba(255,255,255,0.2);
		border-radius: 10px;
		padding: 20px 24px;
		max-width: 80vw;
		max-height: 60vh;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 16px;
	}

	.text-modal-body {
		color: #fff;
		font-size: 15px;
		line-height: 1.6;
		margin: 0;
		white-space: pre-wrap;
		word-break: break-word;
	}

	.coord-link {
		color: #7cc4ff;
		text-decoration: underline;
		cursor: pointer;
	}

	.text-modal-close {
		align-self: flex-end;
		background: rgba(255,255,255,0.15);
		border: none;
		border-radius: 6px;
		color: #fff;
		padding: 6px 16px;
		font-size: 13px;
		cursor: pointer;
	}

	.text-modal-close:hover {
		background: rgba(255,255,255,0.25);
	}

	/* Terrain data credits — a licence obligation, so it must stay legible
	   over any photo and must not be clipped away on narrow screens. */
	.terrain-attribution {
		font-size: 10px;
		line-height: 1.3;
		color: rgba(255, 255, 255, 0.82);
		text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
		text-align: center;
	}

	/* The small-screen ⓘ: floats in the strip's corner (absolute, so it adds
	   no height while collapsed — the label inset stays honest) and re-enables
	   pointer events inside the otherwise inert strip. Hidden on desktop. */
	.terrain-attribution-toggle {
		display: none;
		position: absolute;
		right: 6px;
		bottom: 4px;
		width: 26px;
		height: 26px;
		padding: 0;
		border: none;
		border-radius: 50%;
		background: rgba(0, 0, 0, 0.45);
		color: rgba(255, 255, 255, 0.9);
		font-size: 15px;
		line-height: 26px;
		text-align: center;
		pointer-events: auto;
		cursor: pointer;
	}

	@media (max-width: 640px) {
		.terrain-attribution.collapsed {
			display: none;
		}
		.terrain-attribution {
			/* keep the expanded notice clear of the ⓘ, symmetrically */
			padding: 0 34px;
		}
		.terrain-attribution-toggle {
			display: block;
		}
		/* Icon-only toolbar: five labelled buttons don't fit a phone. The
		   icons stay, the titles/aria-labels carry the names. */
		.toolbar-btn-label {
			display: none;
		}
		.annotation-toolbar {
			gap: 4px;
		}
		.toolbar-btn {
			padding: 6px 8px;
		}
	}

	.terrain-label-info {
		position: absolute;
		z-index: 4;
		pointer-events: none;
		max-width: min(29em, 80vw);
		font-size: 11px; /* overridden inline by the label scale */
		line-height: 1.35;
		padding: 0.45em 0.73em;
		border-radius: 0.55em;
		color: #fff;
		background: rgba(10, 26, 44, 0.9);
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
	}

	.terrain-busy {
		position: absolute;
		left: 50%;
		top: 12px;
		transform: translateX(-50%);
		z-index: 4;
		pointer-events: none;
		font-size: 11px;
		padding: 3px 10px;
		border-radius: 10px;
		color: #fff;
		background: rgba(10, 26, 44, 0.82);
	}

	.label-click-target {
		position: absolute;
		z-index: 3; /* above the label canvas (z-index: 2) */
		background: transparent;
		border: none;
		padding: 0;
		border-radius: 4px;
		/* pointer-events: none so all touch events pass through to OSD
		   for pinch-zoom.  Label clicks are handled via OSD's canvas-click
		   hit-testing instead.  Keyboard focus still works for a11y. */
		pointer-events: none;
		/* the box is the slat before its turn: laid along the slat's axis
		   from its origin (the box's bottom-left corner), rotated inline */
		transform-origin: 0 100%;
	}

	/* "N of M labels shown": the labels that did not fit are a zoom away —
	   say so, or a crowded photo reads as half-annotated */
	.labels-hidden-chip {
		background: rgba(0,0,0,0.45);
		color: rgba(255,255,255,0.85);
		padding: 2px 10px;
		border-radius: 12px;
		font-size: calc(11px * var(--label-scale, 1));
		white-space: nowrap;
		/* a button in a strip that lets taps through to the photo */
		border: none;
		font-family: inherit;
		cursor: pointer;
		pointer-events: auto;
	}
	.labels-hidden-chip:hover {
		background: rgba(0,0,0,0.65);
		color: #fff;
	}

	/* the names behind the count: one scrolling column in the dropdown */
	.hidden-labels-list {
		display: flex;
		flex-direction: column;
		max-height: min(50vh, 320px);
		max-width: min(80vw, 320px);
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.hidden-labels-item {
		background: none;
		border: none;
		font: inherit;
		font-size: 14px;
		color: #111827;
		text-align: left;
		padding: 8px 14px;
		cursor: pointer;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		flex-shrink: 0;
	}
	.hidden-labels-item:hover,
	.hidden-labels-item:focus-visible {
		background: #f3f4f6;
	}

	/* One strip at the bottom holding the label count, the title and the
	   terrain attribution. z-index above the label canvas (3), so a slat
	   rising from a box down here passes under the text. */
	.bottom-chrome {
		position: absolute;
		left: 0;
		right: 0;
		bottom: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		padding: 0 8px 6px;
		z-index: 4;
		pointer-events: none;
	}

	.filename-bar {
		background: rgba(0,0,0,0.2);
		color: #fff;
		padding: 6px 16px;
		border-radius: 20px;
		/* follows the ⋮ label-scale slider like the pills do */
		font-size: calc(13px * var(--label-scale, 1));
		max-width: 80vw;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* ---- print view (screen) ---- */

	/* paper-coloured, so the letterbox and the text strip come out as they
	   will on the page (WYSIWYG with the print layout below).

	   Everything DOM-rendered in this mode (QR tile, title, attribution) is
	   sized off --print-short, the shorter side of the print box: vmin on
	   screen, the letterboxed box's short side on paper. The overlay
	   canvases scale into that box as bitmaps; sizing the text the same way
	   keeps the sheet the picture the screen showed. --label-scale is the
	   label-scale slider (1.4× while the mode is on), so the title grows
	   with the pills. */
	.osd-overlay.print-mode {
		background: #fff;
		--print-short: min(
			100vw,
			100vh,
			calc(100vh * var(--print-ar, 1.5)),
			calc(100vw / var(--print-ar, 1.5))
		);
		/* 13px on a 900px-short screen */
		--print-text: calc(var(--print-short) * 0.0145 * var(--label-scale, 1));
		--qr: calc(var(--print-short) * 0.28);
	}

	.print-mode .filename-bar {
		background: rgba(255, 255, 255, 0.8);
		color: #111;
		font-size: var(--print-text);
	}

	.print-mode .terrain-attribution {
		color: #222;
		text-shadow: none;
		/* 10px on that same screen */
		font-size: calc(var(--print-short) * 0.0111);
	}

	/* the licence notice must be on the paper: never collapsed here, and no
	   ⓘ to (un)collapse it with (specificity beats the small-screen rules) */
	.print-mode .terrain-attribution.collapsed {
		display: block;
	}

	.print-mode .terrain-attribution-toggle {
		display: none;
	}

	.print-qr {
		position: absolute;
		left: 50%;
		top: 50%;
		transform: translate(-50%, -50%);
		z-index: 5;
		display: flex;
		flex-direction: column;
		align-items: center;
		/* all lengths in em of a size derived from the code, so the tile
		   scales as one piece with the print box */
		font-size: calc(var(--qr, 250px) * 0.06);
		gap: 0.4em;
		/* the padding doubles as the code's quiet zone (≥4 modules) */
		padding: 1.05em 1.05em 0.65em;
		border-radius: 0.95em;
		background: #fff;
		color: #111;
		box-shadow: 0 0.15em 0.65em rgba(0, 0, 0, 0.22);
		pointer-events: none;
	}

	.print-qr canvas {
		display: block;
		width: var(--qr, 250px);
		height: var(--qr, 250px);
	}

	.print-qr-host {
		/* follows the label scale like the pills and the title do */
		font-size: calc(1em * var(--label-scale, 1));
		font-weight: 700;
		letter-spacing: 0.02em;
		line-height: 1.2;
		color: #111;
		white-space: nowrap;
	}

	.print-hint {
		position: absolute;
		top: calc(12px + var(--safe-area-inset-top, 0px));
		left: 50%;
		transform: translateX(-50%);
		z-index: 10;
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 6px 12px;
		border-radius: 8px;
		background: rgba(255, 255, 255, 0.92);
		color: #222;
		font-size: 13px;
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
		white-space: nowrap;
	}

	.print-hint-link {
		font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
		font-size: 12px;
		color: #555;
		max-width: 38vw;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.print-hint-link.long {
		color: #a04000;
	}

	.print-hint kbd {
		font: inherit;
		font-size: 12px;
		padding: 0 4px;
		border: 1px solid #bbb;
		border-bottom-width: 2px;
		border-radius: 4px;
		background: #f6f6f6;
	}

	.print-hint-btn {
		border: 1px solid #ccc;
		border-radius: 6px;
		background: #fff;
		color: #222;
		font-size: 13px;
		padding: 3px 10px;
		cursor: pointer;
	}

	.print-hint-btn:hover {
		background: #eee;
	}

	/* ---- print layout ----
	   Applies to any print of the viewer, print view or plain Ctrl+P. Nothing
	   re-renders while printing (see the freeze in the script), so the frozen
	   bitmaps must scale evenly: the overlay becomes a centred box with the
	   screen container's aspect ratio. The rest of the app is hidden so the
	   map does not print around it (or on pages after it). */
	@media print {
		:global(body.hv-zoomview-open) {
			background: #fff !important;
		}

		:global(body.hv-zoomview-open > *) {
			visibility: hidden;
		}

		.osd-overlay {
			visibility: visible;
			position: fixed;
			inset: 0;
			margin: auto;
			width: min(100vw, calc(100vh * var(--print-ar, 1.5)));
			height: min(100vh, calc(100vw / var(--print-ar, 1.5)));
			print-color-adjust: exact;
			-webkit-print-color-adjust: exact;
		}

		.print-hint,
		.labels-hidden-chip {
			display: none;
		}
	}

</style>
