<script lang="ts">
    import {onDestroy} from 'svelte';
    import {photoInFront, photosInArea, photosInRange, photoToLeft, photoToRight, photoUp, photoDown, updateBearing, markerClickTick} from "$lib/mapState";
    import {timelineActive, timelinePhotos, timelineCursor} from '$lib/timeline';
    import {TimelineImagePreloader} from '$lib/timelineImagePreloader';
    import {turn_to_photo_to} from "$lib/data.svelte";
    import {swipe2d} from "$lib/actions/swipe2d";
    import Photo from "./Photo.svelte";
    import Spinner from "./Spinner.svelte";
    import {anySourceLoading} from "$lib/data.svelte.js";
    import type {PhotoData} from '$lib/sources';
	import PhotoMarkerIcon from "$lib/components/PhotoMarkerIcon.svelte";
    import {zoomViewData} from '$lib/zoomView.svelte.js';
    import {app} from '$lib/data.svelte';
    import {Camera, Award, Activity, Move, ChevronLeft, ChevronRight, ChevronUp, ChevronDown, ExternalLink} from 'lucide-svelte';
    import {toggleCamera} from '$lib/appActions';
    import {constructShareUrl, openExternalUrl} from '$lib/urlUtils';

    onDestroy(() => {
        imagePreloader.dispose();
        zoomViewData.set(null);
    });

    let clientWidth: number;
    let readyUrl: string | undefined;
    const imagePreloader = new TimelineImagePreloader();
    function handleImageReady(url: string) {
        readyUrl = url;
    }

    $: imagePreloader.update({
        active: $timelineActive,
        photos: $timelinePhotos,
        cursor: $timelineCursor,
        availablePhotos: $photosInArea,
        clientWidth,
        frontUid: $photoInFront?.uid,
        readyUrl,
        saveData: typeof navigator !== 'undefined'
            && !!(navigator as Navigator & {connection?: {saveData?: boolean}}).connection?.saveData,
    });
    let photoContainer: HTMLElement;
    let photosGrid: HTMLElement;

    $: swipeOptions = {
        onSwipe: handleSwipe,
        snapThreshold: 50,
        enableVisualFeedback: true,
        transformTarget: photosGrid,
        dampingFactor: 1.0,
        canGoLeft: !!$photoToLeft,
        canGoRight: !!$photoToRight,
        canGoUp: !!$photoUp,
        canGoDown: !!$photoDown
    };

    // Update action when options change
    $: if (photoContainer && (photoContainer as any).__swipe2d_action) {
        (photoContainer as any).__swipe2d_action.update(swipeOptions);
    }

    function handleThumbnailClick(photo: PhotoData) {
        updateBearing(photo.bearing);
    }

    function handleSwipe(direction: 'left' | 'right' | 'up' | 'down') {
		console.log(`🢄Gallery: Detected swipe ${direction}`);
		// swiping left should go to photo on the right, etc.
		const directionMap = {
			'left': 'right',
			'right': 'left',
			'up': 'down',
			'down': 'up'
		};
		const mappedDirection = directionMap[direction];
        turn_to_photo_to(direction);
    }

    function handlePhotoInteraction() {
        // Reset swipe state when photo interactions (like zoom) occur
        if (photoContainer && (photoContainer as any).__swipe2d_action) {
            (photoContainer as any).__swipe2d_action.reset();
        }
    }

    function openPhotoInProduction() {
        if ($photoInFront) {
            void openExternalUrl(constructShareUrl($photoInFront));
        }
    }

    // Log photo count changes
    /*
    $: if ($photosInRange) {
        console.log(`🢄Gallery: Displaying ${$photosInRange.length} photos in range`);
    }*/

	const cls = ['up', 'left', 'front', 'right', 'down'];
	$: keys = generate_keys([$photoUp, $photoToLeft, $photoInFront, $photoToRight, $photoDown]);
	function generate_keys(photos: (PhotoData | null)[]) {
		let keys = photos.map((photo, index) => photo ? photo.id : `empty-${index}`);
		// deduplicate
		const seen = new Set();
		for (let i = 0; i < keys.length; i++) {
			let key = keys[i];
			let count = 1;
			while (seen.has(key)) {
				key = `${keys[i]}-${count}`;
				count++;
			}
			seen.add(key);
			keys[i] = key;
		}
		//console.log('🢄Gallery: Generated keys', keys);
		return keys;
	}

</script>

<div class="gallery-wrapper">
    <!--{#if $app.display_mode !== 'max'}-->
    <!--    <div class="thumbnails-top">-->
    <!--        {#each $photosInRange as photo}-->
    <!--            <div class="thumbnail" on:click={() => handleThumbnailClick(photo)} role="button" tabindex="0" on:keydown={e => e.key === 'Enter' && handleThumbnailClick(photo)}>-->
    <!--                {#if photo.is_device_photo}-->
    <!--                    <img src={getDevicePhotoUrl(photo.url)} alt="Thumbnail" style:border-color={photo.bearing_color || '#ccc'}/>-->
    <!--                {:else if photo.sizes && photo.sizes[50]}-->
    <!--                    <img src={photo.sizes[50].url} alt="Thumbnail" style:border-color={photo.bearing_color || '#ccc'}/>-->
    <!--                {/if}-->
    <!--            </div>-->
    <!--        {/each}-->
    <!--    </div>-->
    <!--{/if}-->

    {#if !$photoInFront}
        <div class="no-photo">
            {#if $anySourceLoading}
                <div class="loading-container">
                    <Spinner show={true} color="#ffffff" />
                    <p>Loading photos...</p>
                </div>
            {:else}
                <div class="empty-state">
                    <svg class="empty-state-circle" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
                        <circle cx="50" cy="50" r="42" fill="rgba(255,255,255,0.05)" stroke="#4AE092" stroke-width="4" stroke-dasharray="5 8" />
                    </svg>
                    <p class="empty-state-text">No photos within the range circle</p>
                    <p class="empty-state-hint"><Move size={14} /> Try zooming out or panning the map</p>
                    <div class="empty-state-links">
                        <a href="/bestof" class="empty-state-link" data-testid="empty-state-bestof">
                            <Award size={18} /> Browse best photos
                        </a>
                        <a href="/activity" class="empty-state-link" data-testid="empty-state-activity">
                            <Activity size={18} /> Recent activity
                        </a>
                    </div>
                    <button class="empty-state-camera" on:click={toggleCamera} data-testid="empty-state-camera">
                        <Camera size={20} /> Take photos here
                    </button>
                </div>
            {/if}
        </div>
    {:else}
    <div bind:clientWidth bind:this={photoContainer} class="photo-container" use:swipe2d={swipeOptions}>
        {#if import.meta.env.VITE_DEV_MODE === 'true'}
            <button
                type="button"
                class="nav-button production-button"
                on:click={openPhotoInProduction}
                title="Open current photo on hillview.cz"
                data-testid="gallery-open-production"
            >
                <ExternalLink size={16} /> hillview.cz
            </button>
        {/if}

        <!-- Navigation buttons -->
        {#if $photoToLeft}
            <button class="nav-button nav-left" on:click={() => handleSwipe('left')} title="Previous photo" data-testid="gallery-nav-left">
                <ChevronLeft size={20} />
            </button>
        {/if}

        {#if $photoToRight}
            <button class="nav-button nav-right" on:click={() => handleSwipe('right')} title="Next photo" data-testid="gallery-nav-right">
                <ChevronRight size={20} />
            </button>
        {/if}

        {#if $photoUp}
            <button class="nav-button nav-up" on:click={() => handleSwipe('up')} title="Photo above" data-testid="gallery-nav-up">
                <ChevronUp size={20} />
            </button>
        {/if}

        {#if $photoDown}
            <button class="nav-button nav-down" on:click={() => handleSwipe('down')} title="Photo below" data-testid="gallery-nav-down">
                <ChevronDown size={20} />
            </button>
        {/if}

        <div class="photos-grid" bind:this={photosGrid}>

			{#each [$photoUp, $photoToLeft, $photoInFront, $photoToRight, $photoDown] as photo, index (keys[index])}
				<div class="photo-slot {cls[index]}">
					{#if photo}
						<Photo photo={photo} className="{cls[index]}" {clientWidth} onInteraction={handlePhotoInteraction} onImageReady={handleImageReady}/>
					{/if}
					{#if cls[index] === 'front' && $markerClickTick}
						{#key $markerClickTick}
							<div class="marker-click-flash" data-testid="gallery-marker-click-flash"></div>
						{/key}
					{/if}
				</div>
			{/each}

        </div>

    </div>
    {/if}

    <!--{#if $app.display_mode !== 'max'}-->
    <!--    <div class="thumbnails-bottom">-->
    <!--        {#each $photosInRange as photo}-->
    <!--            <div class="thumbnail" on:click={() => handleThumbnailClick(photo)} role="button" tabindex="0" on:keydown={e => e.key === 'Enter' && handleThumbnailClick(photo)}>-->
    <!--                {#if photo.is_device_photo}-->
    <!--                    <img src={getDevicePhotoUrl(photo.url)} alt="Thumbnail" style="border-color: {photo.bearing_color || '#ccc'}"/>-->
    <!--                {:else if photo.sizes && photo.sizes[50]}-->
    <!--                    <img src={photo.sizes[50].url} alt="Thumbnail" style="border-color: {photo.bearing_color || '#ccc'}"/>-->
    <!--                {/if}-->
    <!--            </div>-->
    <!--        {/each}-->
    <!--    </div>-->
    <!--{/if}-->

</div>


<style>
    .gallery-wrapper {
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        max-height: 100%;
        /*background: linear-gradient(135deg, #388E3C, #689F38);*/
		background: linear-gradient(135deg, #000000, #2D8E5C);
    }

    /*.thumbnails-top, .thumbnails-bottom {*/
    /*    display: flex;*/
    /*    overflow-x: auto;*/
    /*    padding: 1px;*/
    /*    background-color: rgba(0, 0, 0, 0.5);*/
    /*    height: 50px;*/
    /*    z-index: 30000;*/
    /*}*/

    /*.thumbnails-bottom {*/
    /*    flex-direction: row-reverse;*/
    /*}*/

    /*.thumbnail {*/
    /*    flex: 0 0 auto;*/
    /*    margin: 0 5px;*/
    /*    cursor: pointer;*/
    /*    transition: transform 0.2s;*/
    /*}*/

    /*.thumbnail:hover {*/
    /*    transform: scale(1.1);*/
    /*}*/

    /*.thumbnail img {*/
    /*    height: 50px;*/
    /*    width: 50px;*/
    /*    object-fit: cover;*/
    /*    border: 2px solid;*/
    /*    border-radius: 4px;*/
    /*}*/

    /*ul {*/
    /*    margin: 0.3em;*/
    /*}*/

    /*.no-photo {*/
    /*    */
    /*}*/

    .photo-container {
        position: relative;
        flex: 1;
        width: 100%;
        overflow: hidden;
        touch-action: none;
    }

    .photos-grid {
        display: grid;
        grid-template-columns: 1fr 1fr 1fr;
        grid-template-rows: 1fr 1fr 1fr;
        width: 300%;
        height: 300%;
        position: relative;
        left: -100%;
        top: -100%;
        transition: transform 0.3s cubic-bezier(0.2, 0.8, 0.2, 1);
        box-sizing: border-box;
    }

    .photo-slot {
        position: relative;
        width: 100%;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        max-width: 100%;
        max-height: 100%;
    }

    .marker-click-flash {
        position: absolute;
        inset: 0;
        pointer-events: none;
        box-shadow: inset 0 0 0 4px rgba(255, 255, 255, 0.9);
        opacity: 0;
        animation: markerClickFlash 0.1s ease-out;
    }

    @keyframes markerClickFlash {
        0% { opacity: 1; }
        100% { opacity: 0; }
    }

    .photo-slot.up {
        grid-column: 2;
        grid-row: 1;
    }

    .photo-slot.left {
        grid-column: 1;
        grid-row: 2;
    }

    .photo-slot.front {
        grid-column: 2;
        grid-row: 2;
    }

    .photo-slot.right {
        grid-column: 3;
        grid-row: 2;
    }

    .photo-slot.down {
        grid-column: 2;
        grid-row: 3;
    }

    .no-photo {
        display: flex;
        align-items: center;
        justify-content: center;
        flex: 1;
        color: #ffffff;
    }

    .loading-container {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 1rem;
    }

    .loading-container p {
        margin: 0;
        font-size: 1rem;
        opacity: 0.8;
    }

    .empty-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 1rem;
        padding: 1.5rem;
        max-width: 280px;
    }

    .empty-state-circle {
        width: 80px;
        height: 80px;
        opacity: 0.8;
    }

    .empty-state-text {
        margin: 0;
        font-size: 0.95rem;
        opacity: 0.9;
        text-align: center;
    }

    .empty-state-hint {
        margin: 0;
        font-size: 0.8rem;
        opacity: 0.6;
        display: flex;
        align-items: center;
        gap: 6px;
    }

    .empty-state-links {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        width: 100%;
    }

    .empty-state-link {
        display: flex;
        align-items: center;
        gap: 10px;
        color: #ffffff;
        text-decoration: none;
        opacity: 0.7;
        font-size: 0.9rem;
        padding: 8px 12px;
        border-radius: 8px;
        transition: opacity 0.2s, background 0.2s;
    }

    .empty-state-link:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.1);
    }

    .empty-state-camera {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 20px;
        border: none;
        border-radius: 24px;
        background: #4AE092;
        color: #1a1a1a;
        font-size: 0.9rem;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.2s, transform 0.2s;
    }

    .empty-state-camera:hover {
        background: #5feb9f;
        transform: scale(1.03);
    }

    .nav-button {
        position: absolute;
        background: rgba(0, 0, 0, 0.4);
        border: none;
        color: white;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 10;
        opacity: 0.6;
        transition: opacity 0.15s, background 0.15s;
        user-select: none;
        padding: 0;
    }

    .nav-button:hover {
        opacity: 1;
        background: rgba(0, 0, 0, 0.7);
    }

    .production-button {
        bottom: 8px;
        left: 8px;
        gap: 6px;
        padding: 8px 10px;
        border-radius: 6px;
        font-size: 0.8rem;
    }

    .nav-left, .nav-right {
        width: 28px;
        height: 64px;
        top: 50%;
        transform: translateY(-50%);
        border-radius: 6px;
    }

    .nav-left {
        left: 0;
    }

    .nav-right {
        right: 0;
    }

    @media (orientation: landscape) {
        .nav-right {
            right: 12px;
        }
    }

    .nav-up, .nav-down {
        width: 64px;
        height: 28px;
        left: 50%;
        transform: translateX(-50%);
        border-radius: 6px;
    }

    .nav-up {
        top: 4px;
    }

    .nav-down {
        bottom: 4px;
    }


</style>
