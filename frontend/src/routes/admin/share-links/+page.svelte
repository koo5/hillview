<script lang="ts">
	import { Lock } from 'lucide-svelte';
	import StandardHeaderWithAlert from '$lib/components/StandardHeaderWithAlert.svelte';
	import StandardBody from '$lib/components/StandardBody.svelte';
	import ProfileGate from '$lib/components/ProfileGate.svelte';
	import { isAdmin } from '$lib/adminNotifications';
	import { formatUtcDateTime } from '$lib/dateUtils';
	import { http } from '$lib/http';

	interface ShareLink {
		id: number;
		photo_uid: string;
		title: string | null;
		username: string | null;
		created_at: string | null;
		visit_count: number;
	}

	const pageSize = 50;
	let search = '';
	let sort = 'newest';
	let visits = 'all';
	let query = '';
	let links: ShareLink[] = [];
	let hasMore = false;
	let loading = false;
	let error = '';

	$: if ($isAdmin) applyFilters();

	function applyFilters() {
		query = new URLSearchParams({ search: search.trim(), sort, visits }).toString();
		links = [];
		hasMore = false;
		loadLinks();
	}

	function resetFilters() {
		search = '';
		sort = 'newest';
		visits = 'all';
		applyFilters();
	}

	async function loadLinks() {
		loading = true;
		error = '';
		try {
			const before = links.length ? `&before=${links[links.length - 1].id}` : '';
			const res = await http.get(`/admin/share-links?limit=${pageSize}&${query}${before}`);
			if (!res.ok) {
				error = `Failed to load share links (${res.status}).`;
				return;
			}
			const data = await res.json();
			// A link can move between pages when its visit count changes.
			const seen = new Set(links.map(link => link.id));
			links = [...links, ...data.links.filter((link: ShareLink) => !seen.has(link.id))];
			hasMore = data.has_more;
		} catch {
			error = 'Could not load share links.';
		} finally {
			loading = false;
		}
	}
</script>

<StandardHeaderWithAlert title="Share links" showMenuButton={true} fallbackHref="/admin" />

<StandardBody>
	<div class="share-links" data-testid="admin-share-links-page">
		<ProfileGate>
			{#if $isAdmin}
				<form on:submit|preventDefault={applyFilters}>
					<label class="search">
						Search
						<input type="search" bind:value={search} placeholder="Link ID, photo title or ID, creator" disabled={loading} />
					</label>
					<label>
						Visits
						<select bind:value={visits} disabled={loading}>
							<option value="all">All links</option>
							<option value="visited">Visited</option>
							<option value="unvisited">Never visited</option>
						</select>
					</label>
					<label>
						Sort by
						<select bind:value={sort} disabled={loading}>
							<option value="newest">Newest first</option>
							<option value="oldest">Oldest first</option>
							<option value="most_visited">Most visits</option>
							<option value="least_visited">Fewest visits</option>
						</select>
					</label>
					<button type="submit" disabled={loading}>Apply</button>
					<button type="button" on:click={resetFilters} disabled={loading}>Reset</button>
				</form>
				<ul>
					{#each links as link (link.id)}
						<li>
							<div class="details">
								<a href="/shared/{link.id}">/shared/{link.id}</a>
								{#if link.title}<strong>{link.title}</strong>{/if}
								<span>{link.photo_uid}</span>
								<span>{link.username ?? 'Unknown creator'} · {formatUtcDateTime(link.created_at)}</span>
							</div>
							<span class="visits">{link.visit_count} {link.visit_count === 1 ? 'visit' : 'visits'}</span>
						</li>
					{/each}
				</ul>
				{#if error}
					<p role="alert">{error}</p>
				{:else if !loading && links.length === 0}
					<p>No matching share links.</p>
				{/if}
				{#if loading || hasMore || error}
					<button on:click={loadLinks} disabled={loading}>
						{loading ? 'Loading…' : error ? 'Retry' : 'Load more'}
					</button>
				{/if}
			{:else}
				<Lock size={28} />
				<h2 data-testid="admin-forbidden">Not authorized</h2>
				<p>This area is for administrators.</p>
				<a href="/">Back to map</a>
			{/if}
		</ProfileGate>
	</div>
</StandardBody>

<style>
	.share-links {
		max-width: 760px;
		margin: 0 auto;
		padding: 16px;
	}
	ul {
		list-style: none;
		padding: 0;
		margin: 0;
	}
	li {
		display: flex;
		justify-content: space-between;
		align-items: baseline;
		gap: 16px;
		padding: 14px 0;
		border-bottom: 1px solid #e5e7eb;
	}
	.details {
		display: grid;
		gap: 4px;
		overflow-wrap: anywhere;
	}
	.details span {
		color: #6b7280;
		font-size: 0.875rem;
	}
	.visits {
		white-space: nowrap;
		font-weight: 600;
	}
	form {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 12px;
		margin-bottom: 12px;
	}
	label {
		display: grid;
		gap: 4px;
		font-size: 0.875rem;
	}
	.search {
		flex: 1 1 280px;
		min-width: 0;
	}
	input, select, button {
		box-sizing: border-box;
		height: 40px;
		font: inherit;
		padding: 8px 16px;
		border: 1px solid #d1d5db;
		border-radius: 6px;
		background: white;
	}
	button {
		cursor: pointer;
	}
	button[type="submit"] {
		background: #2563eb;
		color: white;
	}
	ul ~ button {
		margin-top: 16px;
	}
</style>
