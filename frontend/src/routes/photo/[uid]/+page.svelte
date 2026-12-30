<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/stores';
	import { trackLoad } from '$lib/pageLoading';
	import { createSsrBackedLoad } from '$lib/ssrBackedLoad';
	import { HILLVIEW_BASE_URL } from '$lib/urlUtilsServer';
	import {
		EyeOff,
		UserX,
		ThumbsUp,
		ThumbsDown,
		Share,
		Flag,
		Trash2,
		Glasses,
		Clock,
		Pencil
	} from 'lucide-svelte';
	import { http, handleApiError, TokenExpiredError } from '$lib/http';
	import { auth } from '$lib/auth.svelte';
	import { constructPhotoMapUrl, constructUserProfileUrl, parsePhotoUidParts } from '$lib/urlUtils';
	import { licenseLabelFor, licenseUrlFor } from '$lib/photoUtils';
	import { uploadGrant, canGrantPanoramax } from '$lib/licenses';
	import { ineligibleReasons, type PanoramaxStatus } from '$lib/panoramaxStatus';
	import LicenseChoiceControl from '$lib/components/LicenseChoiceControl.svelte';
	import ContributionSummary from '$lib/components/ContributionSummary.svelte';
	import PanoramaxShareControl from '$lib/components/PanoramaxShareControl.svelte';
	import { browserPhotoStorage } from '$lib/browser/photoStorage';
	import { sharePhoto as sharePhotoUtil } from '$lib/shareUtils';
	import { myGoto } from '$lib/navigation.svelte';
	import { TAURI, BROWSER } from '$lib/tauri';
	import type { PhotoData } from '$lib/sources';
	import {
		getDisplayImageUrl,
		formatDateTime,
		pickOgImage,
		buildPhotoImageJsonLd,
		buildHeadTitle,
		buildHeadDescription,
		buildAnnotationSummary,
		titleUsesPlace,
		headTitleUsesPlace,
		displayTitle,
		type PublicPhoto,
		type PhotoAnnotation,
		type PhotoLicenseChange,
		type NearbyPhoto
	} from '$lib/photoDisplay';
	import PhotoAnnotations from '$lib/components/PhotoAnnotations.svelte';
	import PlaceAttribution from '$lib/components/PlaceAttribution.svelte';
	import PhotoHead from '$lib/components/PhotoHead.svelte';
	import JsonLd from '$lib/components/JsonLd.svelte';
	import {
		hidePhotoRequest,
		togglePhotoRating,
		unflagPhotoRequest,
		fetchIsFlagged,
		ratingShortcutFor,
		type Rating
	} from '$lib/photoActions';
	import StandardHeaderWithAlert from '$lib/components/StandardHeaderWithAlert.svelte';
	import StandardBody from '$lib/components/StandardBody.svelte';
	import NearbyBestPhotos from '$lib/components/NearbyBestPhotos.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import { requireAuth } from '$lib/components/signInModal.svelte';
	import HideUserDialog from '$lib/components/HideUserDialog.svelte';
	import FlagReasonDialog from '$lib/components/FlagReasonDialog.svelte';
	import AnonymizationModal from '$lib/components/anonymization-modal/AnonymizationModal.svelte';
	import { openAnonymizationModalForServerPhoto } from '$lib/components/anonymization-modal/anonymizationModal.svelte.js';
	import { isModerator } from '$lib/adminNotifications';

	export let data:
		| {
				photo?: PublicPhoto;
				annotations?: PhotoAnnotation[];
				licenseHistory?: PhotoLicenseChange[];
				outflowHistory?: PhotoLicenseChange[];
				nearby?: NearbyPhoto[] | null;
				viewer_id?: string | null;
		  }
		| undefined = undefined;

	let photo: PublicPhoto | null = data?.photo ?? null;
	let annotations: PhotoAnnotation[] = data?.annotations ?? [];
	let loading = !data?.photo;
	let error = '';

	// Action states (same pattern as PhotoActionsMenu.svelte)
	let isRating = false;
	let isHiding = false;
	let isFlagging = false;
	let isFlagged = false;
	let showFlagDialog = false;
	let statusMessage = '';
	let statusError = false;
	let showHideUserDialog = false;

	// The licence this photo is offered under, and every change to it. A photo
	// taken under one licence can be relicensed later, and someone holding a
	// copy relies on the earlier grant — so the page shows the trail, not just
	// the current answer. Empty for the overwhelming majority of photos, where
	// it renders nothing at all.
	// Hydrated from the server batch like photo and annotations above: when that
	// batch is the visitor's own, the client-side load that would otherwise fetch
	// the trail (see loadPhoto) is skipped, and this is the only copy there is.
	// Two trails: outflowHistory is the published licence's (the License line),
	// licenseHistory the upload grant's (the Upload grant line, owner and
	// moderators only). A grant change that moves the published licence writes
	// a row to each; showing both under License listed it twice.
	let licenseHistory: PhotoLicenseChange[] = data?.licenseHistory ?? [];
	let outflowHistory: PhotoLicenseChange[] = data?.outflowHistory ?? [];
	let showLicenseHistory = false;
	let showGrantHistory = false;

	// "Best photos around" — from the server batch like the licence trail, and
	// fetched by loadPhoto where there is none (Tauri, SPA navigation).
	let nearby: NearbyPhoto[] = data?.nearby ?? [];
	// null: the server gave up waiting for it. loadPhoto would bring it, but it is
	// skipped when the rest of the server's batch is already this visitor's own.
	onMount(() => {
		if (data?.photo && data.nearby === null) loadNearby(data.photo.id);
	});

	$: photoUid = $page.params.uid;
	$: isAuthenticated = $auth.is_authenticated;

	// Load from the network whenever the route uid doesn't match the photo we have.
	// Covers both first mount without SSR data and SPA navigation to a different photo.
	$: if (photoUid && (!photo || photo.uid !== photoUid)) {
		loadPhoto();
	}

	// User-specific fields (user_rating, is_own_photo) are only right if the server
	// resolved them for the visitor now looking at the page. It does when it has
	// their SSR ticket, and then this re-fetch is skipped — that gap is what let a
	// rating shortcut fire against a stale `user_rating: null`. Without a ticket
	// (expired, revoked, or the flag off) the batch is anonymous and we correct it,
	// silently so no spinner flashes over content already drawn.
	//
	// Same policy helper as the list pages rather than an onMount check, because it
	// waits for `checked`: at mount a signed-in visitor still reads as anonymous,
	// would match an anonymous batch, and would skip the correction it needs. It
	// also means logging in or out while the page is open re-resolves the fields.
	const syncPhotoLoad = createSsrBackedLoad(
		data?.photo ? (data.viewer_id ?? null) : false,
		() => void trackLoad(() => loadPhoto(true))
	);
	$: syncPhotoLoad({ ...$auth, userId: $auth.user?.id ?? null });

	function setStatus(message: string, isError = false, timeoutMs = 3000) {
		statusMessage = message;
		statusError = isError;
		if (timeoutMs > 0) {
			setTimeout(() => {
				statusMessage = '';
				statusError = false;
			}, timeoutMs);
		}
	}


	// Which photo a full load is currently fetching, so a silent correction can
	// stand down. Builds with no server load (Tauri, `bun run dev`) have no batch
	// to correct, so there both the uid watcher above and syncPhotoLoad want to
	// fetch — the watcher immediately, syncPhotoLoad once auth settles — and the
	// page would open every photo with two requests for the same thing.
	let fullLoadInFlightFor: string | null = null;

	async function loadPhoto(silent = false) {
		if (!photoUid) {
			error = 'Photo not found';
			loading = false;
			return;
		}
		// A correction has nothing to add while a full load of the same photo is
		// running: that one fetches under the client's own token and lands resolved
		// for this visitor, which is exactly what the correction was going to do.
		if (silent && fullLoadInFlightFor === photoUid) return;
		if (!silent) {
			fullLoadInFlightFor = photoUid;
			loading = true;
			annotations = [];
		}
		error = '';
		try {
			const response = await http.get(`/photos/public/${encodeURIComponent(photoUid)}`);
			if (!response.ok) {
				if (response.status === 404) {
					throw new Error('Photo not found');
				}
				throw new Error(`Failed to load photo: ${response.status}`);
			}
			photo = await response.json();
		} catch (err) {
			console.error('🢄 Error loading photo:', err);
			if (!silent) error = handleApiError(err);
			if (err instanceof TokenExpiredError) {
				return;
			}
		} finally {
			if (!silent) {
				loading = false;
				fullLoadInFlightFor = null;
			}
		}

		// Annotations load independently — a failure here must not hide the photo.
		const parts = parsePhotoUidParts(photoUid);
		if (photo && parts?.id) {
			try {
				const resp = await http.get(`/annotations/photos/${encodeURIComponent(parts.id)}`);
				if (resp.ok) annotations = await resp.json();
			} catch (err) {
				console.error('🢄 Error loading annotations:', err);
			}
		}

		// Same posture as annotations: independent, and silent on failure —
		// the licence line above stands on its own without the history.
		licenseHistory = [];
		outflowHistory = [];
		showLicenseHistory = false;
		showGrantHistory = false;
		if (photo && parts?.id && parts.source === 'hillview') {
			loadLicenseHistory(parts.id);
		}

		nearby = [];
		if (photo && parts?.id && parts.source === 'hillview') {
			loadNearby(parts.id);
		}
	}

	// Independent and silent on failure, like the licence trail: an extra.
	async function loadNearby(photoId: string) {
		try {
			const resp = await http.get(`/bestof/near/${encodeURIComponent(photoId)}`);
			if (resp.ok && photo?.id === photoId) {
				nearby = (await resp.json()).photos ?? [];
			}
		} catch (err) {
			console.error('🢄 Error loading nearby photos:', err);
		}
	}

	async function loadLicenseHistory(photoId: string) {
		try {
			const resp = await http.get(`/photos/${encodeURIComponent(photoId)}/license-history`);
			if (resp.ok && photo?.id === photoId) {
				const history = await resp.json();
				licenseHistory = history.entries ?? [];
				outflowHistory = history.outflow_entries ?? [];
			}
		} catch (err) {
			console.error('🢄 Error loading license history:', err);
		}
	}

	// --- Rating (shared with PhotoActionsMenu.svelte via photoActions.ts) ---
	async function handleRatingClick(rating: Rating) {
		if (!photo || isRating) return;
		if (!requireAuth()) return;

		isRating = true;
		try {
			const state = await togglePhotoRating(
				photo as unknown as PhotoData,
				rating,
				photo.user_rating
			);
			photo = { ...photo, user_rating: state.userRating, rating_counts: state.ratingCounts };
		} catch (err) {
			console.error('🢄 Error updating rating:', err);
			setStatus(`Rating error: ${handleApiError(err)}`, true);
		} finally {
			isRating = false;
		}
	}

	// Keyboard shortcuts: '*' to like, '&' to dislike this photo.
	function handleRatingKeydown(e: KeyboardEvent) {
		if (!photo) return;
		const rating = ratingShortcutFor(e);
		if (!rating) return;
		e.preventDefault();
		handleRatingClick(rating);
	}

	async function sharePhoto() {
		if (!photo) return;
		const result = await sharePhotoUtil(photo);
		if (result.message) {
			setStatus(result.message, result.error, result.error ? 3000 : 4000);
		}
	}

	async function hidePhoto() {
		if (!photo || isHiding) return;
		if (!requireAuth()) return;

		isHiding = true;
		try {
			const result = await hidePhotoRequest(photo as unknown as PhotoData);
			setStatus(result.message, result.error, result.error ? 5000 : 3000);
		} finally {
			isHiding = false;
		}
	}

	// Flagging opens the shared reason dialog (rendered below).
	function flagPhoto() {
		if (!photo || isFlagging) return;
		if (!requireAuth()) return;
		showFlagDialog = true;
	}

	async function unflagPhoto() {
		if (!photo || isFlagging) return;
		if (!requireAuth()) return;

		isFlagging = true;
		try {
			const result = await unflagPhotoRequest(photo as unknown as PhotoData);
			if (result.success) isFlagged = false;
			setStatus(result.message, result.error, result.error ? 5000 : 3000);
		} finally {
			isFlagging = false;
		}
	}

	function toggleFlag() {
		if (isFlagged) unflagPhoto();
		else flagPhoto();
	}

	async function checkFlagStatus() {
		if (!photo || !isAuthenticated) return;
		isFlagged = await fetchIsFlagged(photo as unknown as PhotoData);
	}

	// Whether THIS visitor flagged the photo is in no batch — the public endpoint
	// resolves user_rating and is_own_photo for the ticket holder, nothing else —
	// so it is resolved here, keyed on viewer and photo, rather than inside
	// loadPhoto: a batch rendered for this very visitor skips that load (see
	// syncPhotoLoad), and the button then read "Flag" on a photo they had
	// already flagged. The key also covers a logout (clears) and a login as
	// someone else (re-asks); a `photo = { ...photo }` after a rating or an edit
	// keeps the key and asks nothing.
	let flagStatusFor: string | null = null;
	$: {
		const key = $auth.checked && isAuthenticated && photo ? `${$auth.user?.id}/${photo.id}` : null;
		if (key !== flagStatusFor) {
			flagStatusFor = key;
			if (key) checkFlagStatus();
			else isFlagged = false;
		}
	}

	// --- Delete (same pattern as /photos/+page.svelte) ---
	async function deletePhoto() {
		if (!photo) return;
		if (!confirm('Are you sure you want to delete this photo?')) return;

		try {
			const response = await http.delete(`/photos/${photo.id}`);
			if (!response.ok) {
				const errorText = await response.text();
				throw new Error(`Failed to delete photo: ${response.status} ${errorText}`);
			}
			setStatus('Photo deleted', false, 1500);
			// Navigate back to My Photos after a brief delay
			setTimeout(() => myGoto('/photos'), 1000);
		} catch (err) {
			console.error('🢄 Error deleting photo:', err);
			setStatus(`Delete failed: ${handleApiError(err)}`, true, 5000);
		}
	}

	// --- Metadata edit form (title/description/bearing, plus moderator curation settings) ---
	// Owners edit their own photo; moderators edit any. Synced from the photo only
	// when a different photo loads (guarded by uid), so in-progress edits survive
	// the reassignments rating clicks make.
	let editUid = '';
	let editTitle = '';
	let editDescription = '';
	let editBearing: number | null = null;
	let editFeatured = false;
	let editBestofEligible = true;
	let editPanoramaxShare = false;
	let editPanoramaxApproved = true;
	// In the GRANT vocabulary writes take, not the public name reads return.
	let editLicense = '';
	let isSavingEdit = false;

	$: isPhotoOwner = !!photo && $auth.is_authenticated && photo.is_own_photo && photo.owner_id === $auth.user?.id;
	$: canEditPhoto = !!photo && $auth.is_authenticated && photo.source === 'hillview' && (isPhotoOwner || $isModerator);

	// Whether the Panoramax sequencer published the photo, and why not — for
	// the owner and moderators. Its own reactive fetch rather than part of
	// loadPhoto, which a server-rendered own batch skips entirely.
	let panoramaxStatus: PanoramaxStatus | null = null;
	let panoramaxStatusFor = '';
	$: panoramaxStatusKey = canEditPhoto && photo ? photo.id : '';
	$: if (panoramaxStatusKey !== panoramaxStatusFor) {
		panoramaxStatusFor = panoramaxStatusKey;
		panoramaxStatus = null;
		if (panoramaxStatusKey) loadPanoramaxStatus(panoramaxStatusKey);
	}

	async function loadPanoramaxStatus(photoId: string) {
		try {
			const resp = await http.get(`/photos/${encodeURIComponent(photoId)}/panoramax-status`);
			if (resp.ok && panoramaxStatusFor === photoId) panoramaxStatus = await resp.json();
		} catch (err) {
			console.error('🢄 Error loading Panoramax status:', err);
		}
	}

	$: editIdentity = photo ? `${photo.uid}:${photo.is_own_photo}:${$isModerator}:${photo.license_granted ?? ''}` : '';
	$: if (photo && editIdentity !== editUid) {
		editUid = editIdentity;
		syncEditForm(photo);
	}

	function syncEditForm(p: PublicPhoto) {
		editTitle = p.title ?? '';
		editDescription = p.description ?? '';
		editBearing = p.bearing;
		editFeatured = p.featured ?? false;
		editBestofEligible = p.bestof_eligible ?? true;
		editLicense = uploadGrant(p.license_granted, p.license) ?? '';
		editPanoramaxShare = p.panoramax_share ?? false;
		editPanoramaxApproved = p.panoramax_approved ?? true;
	}

	async function saveEdit() {
		if (!photo || !canEditPhoto || isSavingEdit) return;

		isSavingEdit = true;
		try {
			// Curation settings are moderator-only; sending them as an owner would be
			// rejected the moment it differs from what's stored.
			const response = await http.patch(`/photos/${photo.id}`, {
				title: editTitle,
				description: editDescription,
				bearing: editBearing,
				...(editLicense ? { license: editLicense } : {}),
				...(isPhotoOwner && photo.panoramax_share !== undefined ? { panoramax_share: editPanoramaxShare } : {}),
				...($isModerator ? { featured: editFeatured, bestof_eligible: editBestofEligible,
					...(photo.panoramax_approved !== undefined ? { panoramax_approved: editPanoramaxApproved } : {}) } : {})
			});
			if (!response.ok) {
				const errorText = await response.text();
				throw new Error(`Failed to save: ${response.status} ${errorText}`);
			}
			const updated = await response.json();
			photo = {
				...photo,
				title: updated.title,
				description: updated.description,
				featured: updated.featured,
				bestof_eligible: updated.bestof_eligible,
				bearing: updated.bearing,
				license: updated.license,
				license_granted: updated.license_granted,
				panoramax_share: updated.panoramax_share,
				panoramax_approved: updated.panoramax_approved
			};
			syncEditForm(photo);
			// Keep a local capture's retry / re-upload consent in step with
			// the explicitly saved server grant and sharing choice.
			if (BROWSER && photo.is_own_photo) {
				try {
					const local = await browserPhotoStorage.getPhotoByServerPhotoId(photo.id);
					if (local) await browserPhotoStorage.setContribution(local.id, {
						license: updated.license_granted,
						panoramax_share: updated.panoramax_share
					});
				} catch (err) {
					console.warn('Could not update local capture consent after saving:', err);
				}
			}
			// A relicensing just added a row to the trail shown above — refresh
			// it rather than leaving the page contradicting itself.
			if (updated.changed.includes('license') || updated.changed.includes('panoramax_share')) loadLicenseHistory(photo.id);
			setStatus(
				updated.changed.length ? `Saved: ${updated.changed.join(', ')}` : 'No changes to save',
				false,
				3000
			);
		} catch (err) {
			console.error('🢄 Error saving photo edit:', err);
			setStatus(`Save failed: ${handleApiError(err)}`, true, 5000);
		} finally {
			isSavingEdit = false;
		}
	}

	$: headTitle = photo ? buildHeadTitle(photo, annotations) : '';
	$: headOgImage = photo ? pickOgImage(photo) : null;
	$: headDescription = photo ? buildHeadDescription(photo, annotations) : '';
	// Visible twin of the head-description fallback: when the author wrote no
	// description, say what the annotations name right under the title. Visible
	// text is a stronger snippet source for crawlers than any meta tag — the
	// page otherwise ends in menu items.
	$: annotationSummary = photo && !photo.description ? buildAnnotationSummary(annotations, 150, { counted: true }) : '';
	// schema.org ImageObject for the photo (precise structured data, incl. the
	// annotated landmark labels as keywords). Built in photoDisplay so it's
	// unit-testable against real payloads.
	$: headJsonLd = buildPhotoImageJsonLd(photo, annotations);
</script>

<svelte:window on:keydown={handleRatingKeydown} />

{#if photo}
	<PhotoHead
		title={headTitle}
		description={headDescription}
		ogType="article"
		ogImage={headOgImage ? { url: headOgImage.url, width: headOgImage.width, height: headOgImage.height } : null}
		latitude={photo.latitude}
		longitude={photo.longitude}
		canonicalUrl={`${HILLVIEW_BASE_URL}/photo/${encodeURIComponent(photo.uid)}`}
	/>
	<JsonLd data={headJsonLd} />
{/if}

<StandardHeaderWithAlert
	title={photo ? displayTitle(photo, annotations) : 'Photo'}
	showMenuButton={true}
	fallbackHref="/"
/>

{#if photo?.owner_id}
	<HideUserDialog
		bind:show={showHideUserDialog}
		userId={photo.owner_id}
		username={photo.owner_username}
		userSource="hillview"
	/>

	<FlagReasonDialog
		bind:show={showFlagDialog}
		photo={photo as unknown as PhotoData}
		onFlagged={(message) => {
			isFlagged = true;
			setStatus(message, false, 3000);
		}}
	/>
{/if}

<StandardBody>
	{#if loading}
		<div class="loading-container" data-testid="photo-detail-loading">
			<Spinner />
			<p>Loading photo...</p>
		</div>
	{:else if error}
		<div class="error-container" data-testid="photo-detail-error">
			<p>{error}</p>
			<button class="retry-button" on:click={() => loadPhoto()}>Try Again</button>
		</div>
	{:else if photo}
		<div class="photo-detail" data-testid="photo-detail">
			{#if annotationSummary}
				<p class="annotation-summary" data-testid="photo-detail-summary">{annotationSummary}</p>
			{/if}

			<!-- The photo itself opens the interactive map/zoomview — same target
			     as the Location detail below. A real anchor, not a click handler:
			     this page is the canonical target for shared photos, so the hop to
			     the interactive map must be crawlable and open-in-new-tab-able. -->
			<a
				class="photo-container"
				href={constructPhotoMapUrl(photo)}
				title="Open in the interactive map"
				data-testid="photo-detail-image-link"
			>
				<img
					src={getDisplayImageUrl(photo)}
					alt={displayTitle(photo, annotations)}
					data-testid="photo-detail-image"
				/>
			</a>

			<div class="metadata">
				{#if photo.description}
					<p class="description" data-testid="photo-detail-description">{photo.description}</p>
				{/if}

				<!-- Every fact in one uniformly labeled row.
				     data-nosnippet: Google built this page's search snippet out of
				     it ("By @…; Location 50.0559, 14.4067; License …") when the meta
				     description said nothing more than the title. The facts stay on
				     the page and in the index; they just never stand for the page in
				     a result. The author's description above is left quotable. -->
				<div class="details-row" data-testid="photo-detail-details" data-nosnippet>
					{#if photo.owner_username}
						<span class="detail">
							<span class="detail-label">By</span>
							{#if photo.owner_id}
								<a href={constructUserProfileUrl(photo.owner_id)} data-testid="photo-detail-owner">@{photo.owner_username}</a>
							{:else}
								<span data-testid="photo-detail-owner">@{photo.owner_username}</span>
							{/if}
						</span>
					{/if}
					{#if photo.captured_at}
						<span class="detail">
							<span class="detail-label">Captured</span>
							<span data-testid="photo-detail-captured">{formatDateTime(photo.captured_at)}</span>
						</span>
					{/if}
					{#if photo.uploaded_at}
						<span class="detail">
							<span class="detail-label">Uploaded</span>
							<span data-testid="photo-detail-uploaded">{formatDateTime(photo.uploaded_at)}</span>
						</span>
					{/if}
					{#if photo.latitude != null && photo.longitude != null}
						<span class="detail">
							<span class="detail-label">Location</span>
							<a href={constructPhotoMapUrl(photo)} data-testid="photo-detail-view-on-map"
								>{photo.latitude.toFixed(4)}, {photo.longitude.toFixed(4)}</a>
							{#if photo.location_accuracy_m != null}
								<span
									class="location-accuracy"
									title="Horizontal accuracy the device reported for its location fix"
									data-testid="photo-detail-location-accuracy"
								>±{photo.location_accuracy_m} m</span>
							{/if}
						</span>
					{/if}
					{#if licenseLabelFor(photo.license)}
						<span class="detail">
							<span class="detail-label">License</span>
							<a href={licenseUrlFor(photo.license)} data-testid="photo-detail-license">{licenseLabelFor(photo.license)}</a>
							{#if outflowHistory.length > 0}
								<!-- A disclosure, not an always-open list: the trail matters
								     to whoever comes looking for it, and would otherwise
								     crowd the photo out for everyone else. -->
								<button
									type="button"
									class="license-history-toggle"
									on:click={() => (showLicenseHistory = !showLicenseHistory)}
									data-testid="photo-detail-license-history-toggle"
								>
									{showLicenseHistory ? 'hide' : 'changed'} ({outflowHistory.length})
								</button>
							{/if}
						</span>
					{/if}
					{#if canEditPhoto && photo.license_granted}
						<span class="detail">
							<span class="detail-label">Upload grant</span>
							<a href={licenseUrlFor(photo.license_granted)} data-testid="photo-detail-license-granted">{licenseLabelFor(photo.license_granted)}</a>
							{#if licenseHistory.length > 0}
								<button
									type="button"
									class="license-history-toggle"
									on:click={() => (showGrantHistory = !showGrantHistory)}
									data-testid="photo-detail-grant-history-toggle"
								>
									{showGrantHistory ? 'hide' : 'changed'} ({licenseHistory.length})
								</button>
							{/if}
						</span>
					{/if}
					{#if canEditPhoto && panoramaxStatus}
						<span class="detail" data-testid="photo-detail-panoramax-status">
							<span class="detail-label">Panoramax</span>
							<span
								data-testid="photo-detail-panoramax-outcome"
								data-outcome={panoramaxStatus.outcome}
								title={panoramaxStatus.last_pass_at ? `As of the sequencer pass at ${formatDateTime(panoramaxStatus.last_pass_at)}` : undefined}
							>
								{#if panoramaxStatus.outcome === 'member'}
									published, photo {panoramaxStatus.rank} of sequence
									<code data-testid="photo-detail-panoramax-sequence">{panoramaxStatus.sequence_id?.slice(0, 8)}</code>
								{:else if panoramaxStatus.outcome === 'suppressed'}
									not published:
									<a href={`/photo/${panoramaxStatus.winner_uid}`} data-testid="photo-detail-panoramax-winner">another photo</a>
									represents its spot and direction
								{:else if panoramaxStatus.outcome === 'ineligible'}
									not published: {ineligibleReasons(panoramaxStatus.failed_gates).join('; ')}
								{:else}
									not decided yet; the next sequencer pass will
								{/if}
							</span>
						</span>
					{/if}
				</div>

				{#if showLicenseHistory && outflowHistory.length > 0}
					<ul class="license-history" data-testid="photo-detail-license-history">
						{#each outflowHistory as change}
							<li><span class="license-history-when">{formatDateTime(change.created_at)}</span>
								{licenseLabelFor(change.old_license) ?? 'none'} → {licenseLabelFor(change.new_license) ?? 'none'}
								<span class="license-history-actor">({change.cause === 'panoramax_share' ? 'sharing choice' : 'upload grant change'}; {change.actor_was_owner ? 'by the owner' : 'by a moderator'})</span>
							</li>
						{/each}
					</ul>
				{/if}
				{#if canEditPhoto && showGrantHistory && licenseHistory.length > 0}
					<h3>Upload grant changes</h3>
					<ul class="license-history" data-testid="photo-detail-grant-history">
						{#each licenseHistory as change}
							<li>
								<span class="license-history-when">{formatDateTime(change.created_at)}</span>
								{licenseLabelFor(change.old_grant ?? change.old_license) ?? 'none'}
								→
								{licenseLabelFor(change.new_grant ?? change.new_license) ?? 'none'}
								<span class="license-history-actor"
									>({change.actor_was_owner ? 'by the owner' : 'by a moderator'})</span>
							</li>
						{/each}
					</ul>
				{/if}

				<!-- Next to the data it credits, and above the annotation list, which
				     can run to dozens of rows — a credit below that is out of sight.
				     Only when the heading (visible, or the <title> tag) actually
				     draws on the geocoded place. -->
				{#if titleUsesPlace(photo, annotations) || headTitleUsesPlace(photo)}
					<PlaceAttribution label="Place name" />
				{/if}
			</div>

			<!-- Rating buttons (same as PhotoActionsMenu). Button labels are no snippet. -->
			<div class="actions-row" data-nosnippet>
				<button
					class="action-button rating {photo.user_rating === 'thumbs_up' ? 'active up' : ''}"
					on:click={() => handleRatingClick('thumbs_up')}
					disabled={isRating}
					data-testid="thumbs-up-button"
				>
					<ThumbsUp size={16} />
					<span class="rating-count">{photo.rating_counts.thumbs_up}</span>
				</button>

				<button
					class="action-button rating {photo.user_rating === 'thumbs_down' ? 'active down' : ''}"
					on:click={() => handleRatingClick('thumbs_down')}
					disabled={isRating}
					data-testid="thumbs-down-button"
				>
					<ThumbsDown size={16} />
					<span class="rating-count">{photo.rating_counts.thumbs_down}</span>
				</button>

				<button
					class="action-button"
					on:click={sharePhoto}
					data-testid="menu-share"
					title="Share photo"
				>
					<Share size={16} />
					<span>Share</span>
				</button>

				<button
					class="action-button {isFlagged ? 'flagged' : ''}"
					on:click={toggleFlag}
					disabled={isFlagging}
					data-testid="menu-flag"
					title={isFlagged ? 'Remove flag' : 'Flag for review'}
				>
					<Flag size={16} />
					<span>{isFlagged ? 'Remove Flag' : 'Flag'}</span>
				</button>

				<button
					class="action-button"
					on:click={hidePhoto}
					disabled={isHiding}
					data-testid="menu-hide-photo"
					title="Hide this photo"
				>
					<EyeOff size={16} />
					<span>Hide</span>
				</button>

				<button
					class="action-button"
					on:click={() => requireAuth() && (showHideUserDialog = true)}
					disabled={!photo.owner_id}
					data-testid="menu-hide-user"
					title={`Hide all photos by ${photo.owner_username || 'this user'}`}
				>
					<UserX size={16} />
					<span>Hide User</span>
				</button>
			</div>

			<!-- Owner-only actions (same as /photos page) -->
			{#if photo.is_own_photo}
				<div class="owner-actions" data-testid="photo-detail-owner-actions">
					<button
						class="action-button delete"
						on:click={deletePhoto}
						data-testid="delete-photo-button"
						data-photo-id={photo.id}
					>
						<Trash2 size={16} />
						Delete
					</button>
					{#if TAURI || BROWSER}
						<!-- Direct button — this used to be a "More" dropdown whose menu
						     held exactly this one action -->
						<button
							class="action-button"
							on:click={() => photo && openAnonymizationModalForServerPhoto(photo.id)}
							title="Change blur settings"
							data-testid="photo-detail-anonymization-button"
						>
							<Glasses size={16} />
							Anonymization
						</button>
					{/if}
				</div>
			{/if}

			<!-- Metadata edit form with an explicit save: owners edit their own
			     photo, moderators any. Featured is a curation flag, so only
			     moderators see it. Hillview photos only — external sources
			     can't be edited. -->
			{#if canEditPhoto}
				<div class="photo-edit" data-testid="photo-edit-form">
					<h3 class="photo-edit-heading">
						<Pencil size={14} />
						{photo.is_own_photo ? 'Edit details' : 'Edit details (moderator)'}
					</h3>
					<label class="edit-field">
						<span>Title</span>
						<input
							type="text"
							bind:value={editTitle}
							data-testid="photo-edit-title-input"
						/>
					</label>
					<label class="edit-field">
						<span>Description</span>
						<textarea
							rows="3"
							bind:value={editDescription}
							data-testid="photo-edit-description-input"
						></textarea>
					</label>
					<!-- Only the owner's save carries the sharing choice (saveEdit), so only the owner
					     is told that a license turns sharing off. -->
					<LicenseChoiceControl license={editLicense || photo.license_granted || null} sharing={isPhotoOwner && editPanoramaxShare}
						context="Only this photo. Other photos and your capture defaults stay unchanged."
						note="Changes apply when you save this photo." disabled={isSavingEdit}
						testId="photo-edit-license-button" currentTestId="photo-edit-license-current"
						onChange={(grant) => { editLicense = grant; if (!canGrantPanoramax(grant)) editPanoramaxShare = false; }} />
					{#if isPhotoOwner && photo.panoramax_share !== undefined}
						<PanoramaxShareControl sharing={editPanoramaxShare} license={editLicense || photo.license_granted || null}
							label="Offer this photo to Panoramax" testId="photo-edit-panoramax-share" disabled={isSavingEdit}
							context="Only this photo. Other photos and your capture defaults stay unchanged."
							note="Changes apply when you save this photo."
							onChange={(sharing, grant) => { if (grant) editLicense = grant; editPanoramaxShare = sharing; }} />
						<ContributionSummary license={editLicense || photo.license_granted || null} sharing={editPanoramaxShare} showLogin={false} />
						<p>Changes apply when you save. <a href="/settings/panoramax">About Panoramax sharing</a></p>
					{/if}
					{#if $isModerator && photo.panoramax_approved !== undefined}
						<label class="edit-checkbox">
							<input type="checkbox" bind:checked={editPanoramaxApproved} data-testid="photo-edit-panoramax-approved" />
							<span>Approved for Panoramax (moderator)</span>
						</label>
					{/if}
					<!-- Changing this is recorded — see the licence trail above. A
					     photo may already have been copied under the licence it
					     carried at the time, and that grant stands. -->
					<div class="edit-field-row">
						<label class="edit-field bearing">
							<span>Bearing°</span>
							<input
								type="number"
								step="any"
								placeholder="unchanged"
								bind:value={editBearing}
								data-testid="photo-edit-bearing-input"
							/>
						</label>
						{#if $isModerator}
							<label class="edit-checkbox">
								<input
									type="checkbox"
									bind:checked={editFeatured}
									data-testid="photo-edit-featured-checkbox"
								/>
								<span>Featured</span>
							</label>
							<label class="edit-checkbox">
								<input
									type="checkbox"
									bind:checked={editBestofEligible}
									data-testid="photo-edit-bestof-eligible-checkbox"
								/>
								<span>Eligible for Best of</span>
							</label>
						{/if}
						<button
							class="action-button save"
							on:click={saveEdit}
							disabled={isSavingEdit}
							data-testid="photo-edit-save-button"
						>
							{isSavingEdit ? 'Saving…' : 'Save'}
						</button>
					</div>
				</div>
			{/if}

			<PhotoAnnotations {annotations} {photo} />

			<!-- Moderators/admins can inspect the full edit history of this photo's annotations. -->
			{#if $isModerator && photoUid && parsePhotoUidParts(photoUid)?.source === 'hillview'}
				<a
					class="annotation-history-link"
					href={`/photo/${photoUid}/annotations`}
					data-testid="photo-annotation-history-link"
				>
					<Clock size={14} /> Annotation history
				</a>
			{/if}

			<NearbyBestPhotos photos={nearby} />

			{#if statusMessage}
				<div class="status-message" class:error={statusError} data-testid="photo-detail-status">
					{statusMessage}
				</div>
			{/if}
		</div>
	{/if}
</StandardBody>

<AnonymizationModal />

<style>
	.loading-container,
	.error-container {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 1rem;
		padding: 4rem 0;
	}

	.retry-button {
		padding: 0.5rem 1rem;
		background: #4a90e2;
		color: white;
		border: none;
		border-radius: 4px;
		cursor: pointer;
	}

	.photo-detail {
		background-color: white;
		border-radius: 8px;
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
		padding: 24px;
	}

	.annotation-history-link {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		margin-top: 12px;
		font-size: 0.85rem;
		font-weight: 600;
		color: #4f46e5;
		text-decoration: none;
	}

	.annotation-history-link:hover {
		text-decoration: underline;
	}

	.annotation-summary {
		margin: 0 0 12px 0;
		color: #555;
		font-size: 0.95rem;
	}

	.photo-container {
		display: flex;
		justify-content: center;
		margin-bottom: 20px;
		background: #f8f9fa;
		border-radius: 8px;
		overflow: hidden;
	}

	.photo-container img {
		max-width: 100%;
		max-height: 70vh;
		object-fit: contain;
	}

	.metadata {
		margin-bottom: 20px;
	}

	.description {
		font-size: 1rem;
		color: #333;
		margin: 0 0 12px 0;
	}

	.details-row {
		display: flex;
		gap: 16px;
		align-items: baseline;
		flex-wrap: wrap;
		color: #555;
		font-size: 0.9rem;
	}

	.detail-label {
		color: #999;
		margin-right: 2px;
	}

	.detail a {
		color: #1565c0;
		text-decoration: underline;
	}

	.detail a:hover {
		color: #0d47a1;
	}

	.location-accuracy {
		color: #999;
		margin-left: 4px;
	}

	.license-history-toggle {
		background: none;
		border: none;
		padding: 0;
		margin-left: 4px;
		color: #1565c0;
		text-decoration: underline;
		font: inherit;
		cursor: pointer;
	}

	.license-history {
		list-style: none;
		margin: 6px 0 0;
		padding: 0;
		color: #555;
		font-size: 0.85rem;
	}

	.license-history li {
		padding: 2px 0;
	}

	.license-history-when,
	.license-history-actor {
		color: #999;
	}

	.actions-row {
		display: flex;
		gap: 8px;
		flex-wrap: wrap;
		padding-top: 16px;
		border-top: 1px solid #eee;
	}

	.owner-actions {
		display: flex;
		gap: 8px;
		flex-wrap: wrap;
		margin-top: 16px;
		padding-top: 16px;
		border-top: 1px solid #eee;
	}

	.action-button {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 8px 12px;
		border: 1px solid #e5e7eb;
		border-radius: 4px;
		background: white;
		color: #1f2937;
		cursor: pointer;
		font-size: 14px;
		font-weight: 500;
		transition: all 0.2s ease;
	}

	.action-button:hover:not(:disabled) {
		background: #f3f4f6;
		color: #111827;
	}

	.action-button:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.action-button.rating.active.up {
		background: rgba(40, 167, 69, 0.85);
		color: white;
		border-color: transparent;
	}

	.action-button.rating.active.down {
		background: rgb(176, 10, 49);
		color: white;
		border-color: transparent;
	}

	.action-button.delete {
		background: #fef2f2;
		color: #b91c1c;
		border-color: #fecaca;
	}

	.action-button.delete:hover {
		background: #fee2e2;
	}

	.action-button.flagged {
		background: #fffbeb;
		color: #92400e;
		border-color: #fde68a;
	}

	.photo-edit {
		margin-top: 16px;
		padding-top: 16px;
		border-top: 1px solid #eee;
	}

	.photo-edit-heading {
		display: flex;
		align-items: center;
		gap: 6px;
		margin: 0 0 10px 0;
		font-size: 0.9rem;
		font-weight: 600;
		color: #4f46e5;
	}

	.edit-field {
		display: flex;
		flex-direction: column;
		gap: 4px;
		margin-bottom: 10px;
		font-size: 0.85rem;
		color: #555;
	}

	.edit-field input,
	.edit-field textarea {
		padding: 6px 8px;
		border: 1px solid #d1d5db;
		border-radius: 4px;
		font-size: 14px;
		font-family: inherit;
		color: #1f2937;
	}

	.edit-field-row {
		display: flex;
		gap: 16px;
		align-items: center;
		flex-wrap: wrap;
	}

	.edit-field-row .edit-field {
		margin-bottom: 0;
	}

	.edit-field.bearing input {
		width: 110px;
	}

	.edit-checkbox {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 0.9rem;
		color: #555;
		cursor: pointer;
	}

	.action-button.save {
		background: #4a90e2;
		color: white;
		border-color: transparent;
	}

	.action-button.save:hover:not(:disabled) {
		background: #3b7fd1;
		color: white;
	}

	.rating-count {
		font-size: 12px;
		font-weight: 600;
	}

	.status-message {
		margin-top: 16px;
		padding: 8px 12px;
		background: rgba(40, 167, 69, 0.1);
		color: #166534;
		border: 1px solid rgba(40, 167, 69, 0.3);
		border-radius: 4px;
		font-size: 14px;
	}

	.status-message.error {
		background: rgba(220, 53, 69, 0.1);
		color: #991b1b;
		border-color: rgba(220, 53, 69, 0.3);
	}

</style>
