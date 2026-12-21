<script lang="ts">
	import {
		annotationsFromBodies,
		compassPoint,
		displayTitle,
		formatDistance,
		titleUsesPlace,
		type NearbyPhoto
	} from '$lib/photoDisplay';
	import PlaceAttribution from './PlaceAttribution.svelte';

	// "Best photos around": the best-ranked photos near this one, closest-best
	// first (score / (1 + km)², GET /api/bestof/near). For a reader who landed on
	// a dull frame from search, it is the way to the view they came for; for a
	// crawler, server-rendered <a href> links between neighbouring photo pages.
	export let photos: NearbyPhoto[] = [];

	// ODbL: generated card titles ("View from Zlíchov, Praha") show geocoded
	// place names — credit them as /bestof does, scoped to what is shown.
	$: placeTitledCount = photos.filter((p) => titleUsesPlace(p, annotationsFromBodies(p.annotations))).length;

	// Photos from (practically) the same spot are the rest of the view from here —
	// a series shot minutes apart facing other ways. "0 m" twice under the same
	// generated title read as duplicates; the direction is what tells them apart.
	const SAME_SPOT_M = 50;

	function whereLabel(p: NearbyPhoto): string {
		if (p.distance_m == null) return '';
		if (p.distance_m < SAME_SPOT_M) {
			const facing = compassPoint(p.bearing);
			return facing ? `Same spot · facing ${facing}` : 'Same spot';
		}
		return formatDistance(p.distance_m);
	}

	function thumbUrl(p: NearbyPhoto): string {
		return p.sizes?.['320_crop']?.url || p.sizes?.['320']?.url || '';
	}
</script>

{#if photos.length}
	<section class="nearby" data-testid="photo-nearby">
		<h2>Best photos around</h2>
		<ul class="nearby-list">
			{#each photos as p (p.id)}
				{@const title = displayTitle(p, annotationsFromBodies(p.annotations))}
				<li class="nearby-card" data-testid="photo-nearby-card">
					<a href={`/photo/${encodeURIComponent(p.uid)}`} data-testid="photo-nearby-link">
						{#if thumbUrl(p)}
							<img src={thumbUrl(p)} alt={title} loading="lazy" />
						{/if}
						<span class="nearby-title">{title}</span>
						{#if whereLabel(p)}
							<span class="nearby-distance" data-testid="photo-nearby-distance">{whereLabel(p)}</span>
						{/if}
					</a>
				</li>
			{/each}
		</ul>
		{#if placeTitledCount}
			<PlaceAttribution label={placeTitledCount === photos.length ? 'Place names' : 'Some place names'} />
		{/if}
	</section>
{/if}

<style>
	.nearby {
		margin-top: 1.5rem;
	}

	h2 {
		font-size: 1.1rem;
		margin: 0 0 0.75rem;
	}

	.nearby-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
		gap: 0.75rem;
	}

	.nearby-card a {
		display: flex;
		flex-direction: column;
		gap: 0.25rem;
		color: inherit;
		text-decoration: none;
	}

	.nearby-card img {
		width: 100%;
		aspect-ratio: 4 / 3;
		object-fit: cover;
		border-radius: 6px;
		background: #eee;
	}

	.nearby-card a:hover .nearby-title {
		text-decoration: underline;
	}

	.nearby-title {
		font-size: 0.9rem;
		line-height: 1.25;
		overflow-wrap: anywhere;
	}

	.nearby-distance {
		font-size: 0.8rem;
		color: #666;
	}
</style>
