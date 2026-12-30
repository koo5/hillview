<script lang="ts">
	export let title: string;
	export let description: string;
	export let ogType: 'article' | 'website' = 'article';
	export let ogUrl: string | null = null;
	export let ogImage: { url: string; width?: number; height?: number } | null = null;
	export let latitude: number | null = null;
	export let longitude: number | null = null;
	export let canonicalUrl: string | null = null;
	// Keep this URL out of search results. Replaces the canonical link: the two
	// together tell a crawler contradictory things about the page.
	export let noindex: boolean = false;

	// General site pages already supply a canonical URL. It is also the OG
	// identity unless a share URL (including its view state) overrides it.
	$: resolvedOgUrl = ogUrl ?? canonicalUrl;
</script>

<svelte:head>
	<title>{title}</title>
	<meta name="description" content={description} />
	<!-- Lets Google show a large image preview / result thumbnail; without it
	     previews are capped small. Not an indexing directive. -->
	<meta name="robots" content={noindex ? 'noindex' : 'max-image-preview:large'} />

	<meta property="og:title" content={title} />
	<meta property="og:description" content={description} />
	<meta property="og:type" content={ogType} />
	<!-- The brand lives here, not in the title (see buildHeadTitle) -->
	<meta property="og:site_name" content="Hillview" />
	{#if resolvedOgUrl}
		<meta property="og:url" content={resolvedOgUrl} />
	{/if}
	{#if ogImage}
		<meta property="og:image" content={ogImage.url} />
		{#if ogImage.width}
			<meta property="og:image:width" content={ogImage.width.toString()} />
		{/if}
		{#if ogImage.height}
			<meta property="og:image:height" content={ogImage.height.toString()} />
		{/if}
	{/if}

	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:title" content={title} />
	<meta name="twitter:description" content={description} />
	{#if ogImage}
		<meta name="twitter:image" content={ogImage.url} />
	{/if}

	{#if latitude != null && longitude != null}
		<meta property="place:location:latitude" content={latitude.toString()} />
		<meta property="place:location:longitude" content={longitude.toString()} />
	{/if}

	{#if canonicalUrl && !noindex}
		<link rel="canonical" href={canonicalUrl} />
	{/if}
</svelte:head>
