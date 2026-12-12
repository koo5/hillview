import L from 'leaflet';
import {arrowAtlas} from './markerAtlas';
import type {PhotoData} from './types/photoTypes';
import {photoInFront, isInPhotoContext} from './mapState';
import {get, writable} from 'svelte/store';
import {app} from "$lib/data.svelte";
import {getBearingColor} from './utils/bearingUtils';
import {getPhotoSourceId, getPhotoSourceColor} from './photoUtils';
import {getDistance} from './utils/distanceUtils';
import {diffByKey, markerKey, iconSignature} from './markerDiff';

const doLog = false;

export interface OptimizedMarkerOptions {
	enablePooling: boolean;
	maxPoolSize: number;
	enableSelection: boolean;
	onMarkerClick?: (photo: PhotoData) => void;
}

export interface GrayingContext {
	center: { lat: number; lng: number };
	range: number;
	anyFeatured: boolean;
	hunterMode: boolean;
	overrideFilters: boolean;
	// The photo context (see isInPhotoContext in mapState): never grayed for being non-featured.
	selectedUid: string | null;
	pinned: Set<string>;
}

const bearingDiffColorsUpdateIntervalInCaptureMode = 3000; // ms
const bearingDiffColorsUpdateIntervalInNavigationMode = 300; // ms

export const bearingDiffColorsUpdateInterval = writable(100); // ms
app.subscribe(value => {
	bearingDiffColorsUpdateInterval.set(value?.activity === 'capture' ? bearingDiffColorsUpdateIntervalInCaptureMode : bearingDiffColorsUpdateIntervalInNavigationMode);
});

/**
 * Optimized marker system using separated visual elements:
 * - Pre-rendered arrow sprites for direction
 * - CSS-colored circles for bearing diff visualization
 * - Marker pooling for performance
 */
export class OptimizedMarkerSystem {
	private options: OptimizedMarkerOptions;
	private markerPool: L.Marker[] = [];
	private activeMarkers: L.Marker[] = [];
	// The same markers keyed by photo (markerKey) — what updateMarkers diffs against.
	private activeByKey = new Map<string, L.Marker>();
	private atlasDataUrl: string;
	private atlasDimensions: any;
	private currentSelectedMarker: L.Marker | null = null;

	constructor(options: OptimizedMarkerOptions = {
		enablePooling: true,
		maxPoolSize: 2000,
		enableSelection: true,
		onMarkerClick: undefined
	}) {
		this.options = options;
		this.atlasDataUrl = arrowAtlas.getDataUrl();
		this.atlasDimensions = arrowAtlas.getDimensions();

		// Pre-warm the marker pool
		if (options.enablePooling) {
			this.prewarmPool(100);
		}

		// Subscribe to photoInFront changes for automatic selection updates
		photoInFront.subscribe(newPhotoInFront => {
			this.updateSelectedMarker(newPhotoInFront);
		});
	}

	/**
	 * Create optimized marker with separated visual elements
	 */
	createOptimizedMarker(photo: PhotoData, grayingCtx?: GrayingContext): L.Marker {
		const marker = this.getPooledMarker() || new L.Marker([0, 0], { interactive: true });

		// Update marker position (will be adjusted with CSS transform for bearing offset)
		marker.setLatLng(photo.coord);

		// Create the separated visual elements
		const icon = this.createSeparatedIcon(photo, grayingCtx);
		marker.setIcon(icon);

		const currentPhotoInFront = get(photoInFront);
		const isSelected = currentPhotoInFront && photo.id === currentPhotoInFront.id && (get(app).activity != 'capture')

		// Z-index tiers: filtered(-100000) < regular(0) < featured(500000) < selected(1000000)
		// Must be explicit to reset stale offsets on pooled markers
		marker.setZIndexOffset(photo.filtered ? -100000 : (photo.featured ? 500000 : 0));

		// Apply selection styling and store reference (overrides featured z-index)
		if (isSelected) {
			this.applySelectedStyling(marker);
			this.currentSelectedMarker = marker;
		}

		// Store photo data for updates
		(marker as any)._photoData = photo;

		return marker;
	}

	/**
	 * Create icon with separated arrow and bearing circle
	 */
	private createSeparatedIcon(photo: PhotoData, grayingCtx?: GrayingContext): L.DivIcon {
		const currentPhotoInFront = get(photoInFront);
		const isSelected = ((currentPhotoInFront && photo.id === currentPhotoInFront.id) || false) && (get(app).activity != 'capture')
		const {arrowSize} = this.atlasDimensions;
		const data = `data-testid="photo-marker-${photo.id}"
             data-photo-id="${photo.id}"
             data-source="${getPhotoSourceId(photo) || 'unknown'}"
             data-is-placeholder="${photo.is_placeholder || false}"`;

		// No recorded heading: flat grey, no arrow (frontend2 draws the same).
		const bearingColor = photo.featured ? 'gold' : (photo.has_bearing === false ? '#9E9E9E' : photo.bearing_color);

		// Compute initial grayed state so it's baked into the HTML
		const grayed = grayingCtx ? this.shouldGray(photo, grayingCtx) : false;

		return L.divIcon({
			className: 'optimized-photo-marker',
			html: this.markerDivsHtml(
					photo.bearing,
					bearingColor,
					isSelected,
					getPhotoSourceColor(photo),
					data,
					7,
					photo.id,
					grayed,
					photo.has_bearing !== false
				),
			iconSize: [arrowSize, arrowSize],
			iconAnchor: [arrowSize / 2, arrowSize / 2]
		});
	}


	markerDivsHtml(
		bearing: number = 0,
		bearingColor?: string,
		isSelected: boolean = false,
		sourceColor?: string,
		data: string = '',
		offsetPixels: number = 0,
		photoId?: string,
		grayed: boolean = false,
		hasBearing: boolean = true
	): string {

		const {arrowSize} = this.atlasDimensions;

		// Determine sizes based on zoom and selection
		const circleSize = isSelected ? arrowSize * 1 : arrowSize * 0.6;
		const arrowScale = isSelected ? 1.2 : 1.0;
		const strokeWidth = isSelected ? 3 : 1;

		// Calculate bearing offset in pixels (forward direction)
		const bearingRad = (bearing * Math.PI) / 180;
		const offsetX = offsetPixels * Math.sin(bearingRad);
		const offsetY = -offsetPixels * Math.cos(bearingRad); // negative because CSS Y increases downward

		let color = bearingColor || '#9E9E9E';

		const backgroundPos = arrowAtlas.getBackgroundPosition(bearing);

		return `<div class="marker-container"
				 ` + data + `
				 style="
				   width: ${arrowSize}px;
				   height: ${arrowSize}px;
				   transform: translate(${offsetX.toFixed(1)}px, ${offsetY.toFixed(1)}px);
				 ">

			  <!-- Dot at actual photo GPS position (counters parent offset) -->
			  <div class="photo-origin-dot"
				   style="transform: translate(${(-offsetX).toFixed(1)}px, ${(-offsetY).toFixed(1)}px);"></div>

			  <!-- Bearing diff circle (background) -->
			  <div class="bearing-circle ${isSelected ? 'selected' : ''}${grayed ? ' grayed' : ''}"
				   style="
					 background-color: ${color};
					 width: ${circleSize}px;
					 height: ${circleSize}px;
					 border: ${strokeWidth}px solid ${sourceColor || '#666'};
					 opacity: 0.8;
				   "></div>

			  <!-- Direction arrow (foreground); none when the heading is unknown -->
			  ${hasBearing ? `<div class="direction-arrow"
				   style="
					 background-image: url(${this.atlasDataUrl});
					 background-position: ${backgroundPos};
					 background-size: ${this.atlasDimensions.width}px ${this.atlasDimensions.height}px;
					 width: ${arrowSize}px;
					 height: ${arrowSize}px;
					 transform: scale(${arrowScale});
					 opacity: 0.7;
				   "></div>` : ''}
		</div>`;
	}


	/**
	 * Efficiently update only the colors of existing markers (bearing changes only)
	 * This is called when bearing changes but photo positions haven't changed
	 */
	updateMarkerColors(markers: L.Marker[], currentBearing: number): void {
		//console.log('Updating marker bearing colors for ', currentBearing, 'on', markers.length, 'markers');
		const startTime = performance.now();
		let updatedCount = 0;

		markers.forEach(marker => {
			if (!marker) return; // Skip undefined/null markers
			const photoData = (marker as any)._photoData as PhotoData;
			if (!photoData) return;

			// Featured photos keep gold color; heading-less ones stay grey
			if (photoData.featured || photoData.has_bearing === false) return;

			// Recalculate bearing diff color
			const bearingDiff = this.calculateAbsBearingDiff(photoData.bearing, currentBearing);
			const bearingColor = getBearingColor(bearingDiff);

			// Update only the circle color (no DOM restructure)
			const element = marker.getElement();
			if (element) {
				const circle = element.querySelector('.bearing-circle') as HTMLElement;
				if (circle && circle.style.backgroundColor !== bearingColor) {
					circle.style.backgroundColor = bearingColor;
					//console.log(`Updated marker ${photoData.id} bearing color to ${bearingColor}`);
					updatedCount++;
				}
			}
		});

		const processingTime = performance.now() - startTime;
		if (processingTime > 2) { // Only log if it takes more time
			console.log(`OptimizedMarkers: Updated ${updatedCount}/${markers.length} marker colors in ${processingTime.toFixed(1)}ms`);
		}
	}

	/**
	 * Ultra-fast bearing color update using requestAnimationFrame batching
	 * Optimized for real-time bearing changes (compass, dragging)
	 */
	private rafId: number | null = null;
	private pendingBearingUpdate: number | null = null;
	private pendingBearingUpdateTimeout: ReturnType<typeof setTimeout> | null = null;

	private lastVal: number | undefined = undefined;
	private lastUpdateTime: number = 0;

	scheduleColorUpdate(bearing: number): void {
		this.lastVal = bearing;

		if (this.pendingBearingUpdateTimeout) {
			if (doLog) console.log('Skipping scheduled bearing color update - already pendingBearingUpdateTimeout:', this.pendingBearingUpdateTimeout);
			return
		}

		const timeSinceLastUpdate = Date.now() - this.lastUpdateTime;
		if (timeSinceLastUpdate < get(bearingDiffColorsUpdateInterval)) {
			this.pendingBearingUpdateTimeout = setTimeout( this.updateColors.bind(this), get(bearingDiffColorsUpdateInterval));
			if (doLog) console.log('Scheduled pendingBearingUpdateTimeout in', get(bearingDiffColorsUpdateInterval), 'ms');
		} else {
			this.updateColors();
		}
	}

	updateColors() {

		this.lastUpdateTime = Date.now();
		if (this.pendingBearingUpdateTimeout) {
			if (doLog) console.log('clearing pendingBearingUpdateTimeout:', this.pendingBearingUpdateTimeout);
			this.pendingBearingUpdateTimeout = null;
			//console.log('cleared pendingBearingUpdateTimeout');
		}
		this.pendingBearingUpdate = this.lastVal ?? null;
		if (this.rafId !== null) return; // Already scheduled

		this.rafId = requestAnimationFrame(() => {
			if (this.pendingBearingUpdate !== null && this.activeMarkers.length > 0) {
				this.updateMarkerColors(this.activeMarkers, this.pendingBearingUpdate);
				this.pendingBearingUpdate = null;
			}
			this.rafId = null;
		});

	}

	/**
	 * Update selected marker efficiently using stored reference
	 * Only touches the old and new selected markers, not all markers
	 */
	updateSelectedMarker(newPhotoInFront: PhotoData | null): void {
		if (!this.options.enableSelection) return;

		// Remove selection from current selected marker
		if (this.currentSelectedMarker) {
			this.removeSelectedStyling(this.currentSelectedMarker);
			this.currentSelectedMarker = null;
		}

		if (get(app).activity == 'capture') return;
		// Find and select new marker
		if (newPhotoInFront) {
			for (const marker of this.activeMarkers) {
				const photoData = (marker as any)._photoData as PhotoData;
				if (photoData && photoData.id === newPhotoInFront.id) {
					this.applySelectedStyling(marker);
					this.currentSelectedMarker = marker;
					break;
				}
			}
		}

		if (doLog) console.log(`OptimizedMarkers: Updated selection to ${newPhotoInFront?.id || 'none'}`);
	}

	/**
	 * Update markers for new photo set with pooling.
	 *
	 * Diffs against the markers already on the map (keyed by photo) instead of
	 * tearing everything down: the photo set is republished as each source
	 * lands, and with the full rebuild every publish re-created every marker's
	 * DOM. Now a publish only touches the markers that actually changed —
	 * a late source arriving swaps its share of slots, nothing else flickers.
	 */
	updateMarkers(map: L.Map, photos: PhotoData[], grayingCtx?: GrayingContext): L.Marker[] {

		////console.log(`OptimizedMarkerSystem: updateMarkers called with ${photos.length} photos`);
		////console.log(`OptimizedMarkerSystem: current activeMarkers count: ${this.activeMarkers.length}`);

		const diff = diffByKey(this.activeByKey.keys(), photos, markerKey);

		for (const key of diff.removed) {
			const marker = this.activeByKey.get(key);
			this.activeByKey.delete(key);
			if (marker) this.releaseMarker(marker);
		}

		for (const photo of diff.kept) {
			this.refreshMarker(this.activeByKey.get(markerKey(photo))!, photo, grayingCtx);
		}

		for (const photo of diff.added) {
			const marker = this.createOptimizedMarker(photo, grayingCtx);
			marker.addTo(map);
			this.activeByKey.set(markerKey(photo), marker);
		}

		// Keep the array in photo order (updateMarkerColors / click lookup iterate it)
		this.activeMarkers = diff.ordered.map(photo => this.activeByKey.get(markerKey(photo))!);

		/* Full rebuild, replaced by the diff above:
		// Return unused markers to pool
		this.returnMarkersToPool();
		//console.log(`OptimizedMarkerSystem: after returnMarkersToPool, activeMarkers count: ${this.activeMarkers.length}`);

		// Create/reuse markers for new photos
		this.activeMarkers = photos.map((photo, index) => {
			const marker = this.createOptimizedMarker(photo, grayingCtx);
			marker.addTo(map);

			return marker;
		});
		*/

		//console.log(`OptimizedMarkerSystem: Created ${this.activeMarkers.length} markers, added to map`);
		return this.activeMarkers;
	}

	/**
	 * Bring an existing marker up to date with a republished photo. Structure
	 * is rebuilt only when a baked-in field changed (iconSignature); position,
	 * bearing-diff colour, grayed state and z-tier are patched in place.
	 */
	private refreshMarker(marker: L.Marker, photo: PhotoData, grayingCtx?: GrayingContext): void {
		const previous = (marker as any)._photoData as PhotoData | undefined;
		(marker as any)._photoData = photo;

		if (!previous || previous.coord.lat !== photo.coord.lat || previous.coord.lng !== photo.coord.lng) {
			marker.setLatLng(photo.coord);
		}

		const isSelected = marker === this.currentSelectedMarker;

		if (!previous || iconSignature(previous) !== iconSignature(photo)) {
			marker.setIcon(this.createSeparatedIcon(photo, grayingCtx));
			marker.setZIndexOffset(photo.filtered ? -100000 : (photo.featured ? 500000 : 0));
			if (isSelected) this.applySelectedStyling(marker);
			return;
		}

		const element = marker.getElement();
		const circle = element?.querySelector('.bearing-circle') as HTMLElement | null;
		if (circle) {
			if (!photo.featured && photo.has_bearing !== false && photo.bearing_color && circle.style.backgroundColor !== photo.bearing_color) {
				circle.style.backgroundColor = photo.bearing_color;
			}
			if (grayingCtx) circle.classList.toggle('grayed', this.shouldGray(photo, grayingCtx));
		}
	}

	/**
	 * Take a marker off the map and back into the pool.
	 */
	private releaseMarker(marker: L.Marker): void {
		if (marker === this.currentSelectedMarker) this.currentSelectedMarker = null;
		marker.off('click'); // Remove click handlers
		marker.remove();

		// Clean up marker state
		delete (marker as any)._photoData;

		// Add to pool if under limit
		if (this.options.enablePooling && this.markerPool.length < this.options.maxPoolSize) {
			this.markerPool.push(marker);
		}
	}

	/**
	 * Get marker from pool or create new one
	 */
	private getPooledMarker(): L.Marker | null {
		if (!this.options.enablePooling || this.markerPool.length === 0) {
			return null;
		}

		return this.markerPool.pop()!;
	}

	/**
	 * Return markers to pool for reuse
	 */
	private returnMarkersToPool(): void {
		//console.log(`OptimizedMarkerSystem: returnMarkersToPool called, activeMarkers: ${this.activeMarkers.length}, poolSize: ${this.markerPool.length}`);

		// Clear selected marker reference
		this.currentSelectedMarker = null;
		this.activeByKey.clear();

		if (!this.options.enablePooling) {
			// If not pooling, just remove markers
			//console.log(`OptimizedMarkerSystem: pooling disabled, removing ${this.activeMarkers.length} markers`);
			this.activeMarkers.forEach(marker => marker && marker.remove());
			this.activeMarkers = [];
			return;
		}

		// Move active markers back to pool
		this.activeMarkers.forEach(marker => {
			if (!marker) return;
			marker.off('click'); // Remove click handlers
			marker.remove();

			// Clean up marker state
			delete (marker as any)._photoData;

			// Add to pool if under limit
			if (this.markerPool.length < this.options.maxPoolSize) {
				this.markerPool.push(marker);
			}
		});

		this.activeMarkers = [];
		//console.log(`OptimizedMarkerSystem: returnMarkersToPool complete, activeMarkers: ${this.activeMarkers.length}, poolSize: ${this.markerPool.length}`);
	}

	/**
	 * Pre-warm the marker pool
	 */
	private prewarmPool(count: number): void {
		for (let i = 0; i < count; i++) {
			this.markerPool.push(new L.Marker([0, 0], { interactive: true }));
		}
	}

	/**
	 * Apply selected state styling to a marker
	 */
	private applySelectedStyling(marker: L.Marker): void {
		marker.setZIndexOffset(1000000);

		const element = marker.getElement();
		if (element) {
			const circle = element.querySelector('.bearing-circle');
			if (circle) {
				circle.classList.add('selected');
				const arrowSize = this.atlasDimensions.arrowSize;
				(circle as HTMLElement).style.width = `${arrowSize * 1}px`;
				(circle as HTMLElement).style.height = `${arrowSize * 1}px`;
				(circle as HTMLElement).style.borderWidth = '2px';
			}
			const arrow = element.querySelector('.direction-arrow');
			if (arrow) {
				(arrow as HTMLElement).style.transform = 'scale(1.1)';
			}
		}
	}

	/**
	 * Remove selected state styling from a marker
	 */
	private removeSelectedStyling(marker: L.Marker): void {
		const photoData = (marker as any)._photoData as PhotoData;
		marker.setZIndexOffset(photoData?.filtered ? -100000 : (photoData?.featured ? 500000 : 0));

		const element = marker.getElement();
		if (element) {
			const circle = element.querySelector('.bearing-circle');
			if (circle) {
				circle.classList.remove('selected');
				const arrowSize = this.atlasDimensions.arrowSize;
				(circle as HTMLElement).style.width = `${arrowSize * 0.6}px`;
				(circle as HTMLElement).style.height = `${arrowSize * 0.6}px`;
				(circle as HTMLElement).style.borderWidth = '1px';
			}
			const arrow = element.querySelector('.direction-arrow');
			if (arrow) {
				(arrow as HTMLElement).style.transform = 'scale(1.0)';
			}
		}
	}

	/**
	 * Determine whether a photo should be grayed given the current context.
	 * Filtered photos are grayed unless overrideFilters is on.
	 * Non-featured photos within range distance are grayed when featured photos exist, unless hunterMode is on
	 * or the photo is in the photo context (the selected photo, the open timeline walk).
	 */
	private shouldGray(photo: PhotoData, ctx: GrayingContext): boolean {
		if (!ctx.overrideFilters && photo.filtered) return true;
		if (!ctx.hunterMode && ctx.anyFeatured && !photo.featured && !isInPhotoContext(photo.uid, ctx.selectedUid, ctx.pinned)) {
			const dist = getDistance(ctx.center, photo.coord);
			if (dist <= ctx.range) return true;
		}
		return false;
	}

	/**
	 * Update grayed state on all active markers.
	 */
	updateGraying(ctx: GrayingContext): void {
		for (const marker of this.activeMarkers) {
			if (!marker) continue;
			const photoData = (marker as any)._photoData as PhotoData;
			if (!photoData) continue;

			const element = marker.getElement();
			if (!element) continue;
			const circle = element.querySelector('.bearing-circle');
			if (!circle) continue;

			circle.classList.toggle('grayed', this.shouldGray(photoData, ctx));
		}
	}

	/**
	 * Calculate absolute bearing difference
	 */
	private calculateAbsBearingDiff(bearing1: number, bearing2: number): number {
		const diff = Math.abs(bearing1 - bearing2);
		return Math.min(diff, 360 - diff);
	}


	/**
	 * Cleanup resources
	 */
	destroy(): void {
		this.returnMarkersToPool();
		this.markerPool.forEach(marker => marker && marker.remove());
		this.markerPool = [];
	}

	/**
	 * Get performance statistics
	 */
	getStats() {
		return {
			activeMarkers: this.activeMarkers.length,
			pooledMarkers: this.markerPool.length,
			totalMarkers: this.activeMarkers.length + this.markerPool.length
		};
	}

	/**
	 * Set the marker click callback (useful for setting after construction)
	 */
	setOnMarkerClick(callback: ((photo: PhotoData) => void) | undefined) {
		this.options.onMarkerClick = callback;
	}
}

// Global instance for use in Map.svelte
export const optimizedMarkerSystem = new OptimizedMarkerSystem();

/**
 * Set up event delegation for marker clicks on a map container
 * This is more robust than inline onclick handlers (works in production builds)
 */
export function setupMarkerClickDelegation(mapContainer: HTMLElement) {
	// Track start positions to distinguish clicks/taps from drags
	let mouseStartX = 0;
	let mouseStartY = 0;
	let touchStartX = 0;
	let touchStartY = 0;
	let isDragging = false;
	let touchHandledMarkerClick = false; // Guard against double-invocation from touchend + synthetic click
	const TAP_THRESHOLD = 10; // pixels - movement less than this is considered a tap/click

	const handleMarkerClick = (photoId: string) => {
		// Find the photo in active markers and trigger callback
		for (const marker of optimizedMarkerSystem['activeMarkers']) {
			const photoData = (marker as any)._photoData as PhotoData;
			if (photoData && photoData.id === photoId) {
				const callback = optimizedMarkerSystem['options'].onMarkerClick;
				if (callback) {
					if (doLog) console.log('OptimizedMarkers: Marker clicked:', photoId);
					callback(photoData);
				}
				break;
			}
		}
	};

	// Track mouse down position for drag detection
	mapContainer.addEventListener('mousedown', (e: MouseEvent) => {
		mouseStartX = e.clientX;
		mouseStartY = e.clientY;
		isDragging = false;
	}, true);

	// Check if mouse moved too much (dragging)
	mapContainer.addEventListener('mousemove', (e: MouseEvent) => {
		if (mouseStartX !== 0 || mouseStartY !== 0) {
			const deltaX = Math.abs(e.clientX - mouseStartX);
			const deltaY = Math.abs(e.clientY - mouseStartY);
			if (deltaX > TAP_THRESHOLD || deltaY > TAP_THRESHOLD) {
				isDragging = true;
			}
		}
	}, true);

	const handleClick = (e: Event) => {
		// Ignore clicks if we detected dragging
		if (isDragging) {
			isDragging = false;
			mouseStartX = 0;
			mouseStartY = 0;
			return;
		}

		const target = e.target as HTMLElement;
		const markerContainer = target.closest('.marker-container[data-photo-id]') as HTMLElement;

		if (markerContainer) {
			e.stopPropagation();
			// Skip if already handled by the touchend handler (prevents double-invocation
			// when Leaflet's Tap handler synthesizes a click after our touchend)
			if (touchHandledMarkerClick) {
				touchHandledMarkerClick = false;
				return;
			}
			const photoId = markerContainer.getAttribute('data-photo-id');
			if (photoId) {
				handleMarkerClick(photoId);
			}
		}

		// Reset mouse tracking
		mouseStartX = 0;
		mouseStartY = 0;
	};

	mapContainer.addEventListener('click', handleClick, true);

	mapContainer.addEventListener('touchstart', (e: TouchEvent) => {
		if (e.touches.length === 1) {
			touchStartX = e.touches[0].clientX;
			touchStartY = e.touches[0].clientY;
		}
	}, true);

	mapContainer.addEventListener('touchend', (e: TouchEvent) => {
		const target = e.target as HTMLElement;
		const markerContainer = target.closest('.marker-container[data-photo-id]') as HTMLElement;

		if (markerContainer && e.changedTouches.length === 1) {
			const touch = e.changedTouches[0];
			const deltaX = Math.abs(touch.clientX - touchStartX);
			const deltaY = Math.abs(touch.clientY - touchStartY);

			// Only trigger if it was a tap (minimal movement)
			if (deltaX < TAP_THRESHOLD && deltaY < TAP_THRESHOLD) {
				e.preventDefault();
				// Don't stopPropagation — Leaflet's document-level touchend handler
				// must fire so it cleans up its drag state. Otherwise its stale
				// document-level touchmove handler intercepts subsequent swipes
				// in the gallery and pans the map.
				const photoId = markerContainer.getAttribute('data-photo-id');
				if (photoId) {
					touchHandledMarkerClick = true;
					handleMarkerClick(photoId);
				}
			}
		}
	}, true);
}
