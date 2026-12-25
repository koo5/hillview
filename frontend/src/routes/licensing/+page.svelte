<script lang="ts">
	import StandardHeaderWithAlert from '$lib/components/StandardHeaderWithAlert.svelte';
	import StandardBody from '$lib/components/StandardBody.svelte';
	import PhotoHead from '$lib/components/PhotoHead.svelte';
	import { HILLVIEW_BASE_URL } from '$lib/urlUtilsServer';
	import { CreativeCommons, Calendar, Copyright, MapPin, Mountain } from 'lucide-svelte';
	import MyExternalLink from '$lib/components/MyExternalLink.svelte';
	import { UPLOAD_LICENSES } from '$lib/licenses';
</script>

<PhotoHead
	title="Licensing - Hillview"
	description="Photo licensing on Hillview — how user-uploaded photos are licensed and reused."
	ogType="website"
	ogImage={{ url: `${HILLVIEW_BASE_URL}/og-card.png`, width: 1200, height: 630 }}
	canonicalUrl={`${HILLVIEW_BASE_URL}/licensing`}
/>

<StandardHeaderWithAlert
	title="Licensing"
	titleTag="div"
	showMenuButton={true}
	fallbackHref="/"
/>

<StandardBody>
	<div class="legal-document">
		<header class="document-header">
			<div class="document-icon">
				<CreativeCommons size={48} />
			</div>
			<h1>Licensing</h1>
			<div class="document-meta">
				<div class="meta-item">
					<Calendar size={16} />
					<span>Last updated: December 2026</span>
				</div>
			</div>
		</header>

		<section class="document-section">
			<h2>Overview</h2>
			<p>
				When you upload a photo to Hillview, you choose a license that determines how others may use it.
				This page explains the licensing options available and what each one means.
			</p>
			<p>Your upload grant gives Hillview permission to use the photo. The public license says how others may reuse the published photo. These are separate choices from whether the photo is offered to the Panoramax federation.</p>
		</section>
		{#each UPLOAD_LICENSES as option}
			<section class="document-section" id={option.id} data-testid={`license-info-${option.id}`}>
				<h2>{option.label}</h2>
				<p>{option.explainer}</p>
				{#if option.id === 'ccbysa4+osm'}
					<p>The full Creative Commons and OSM grant details follow below. Turning on Panoramax sharing does not change this grant or make the photo eligible for federation.</p>
				{:else}
					<p>Offering a photo to Panoramax requires a separate sharing choice. Anonymization, moderation and representative-view selection also apply. <a href="/settings/panoramax" class="legal-link">How Panoramax contribution works</a>.</p>
				{/if}
				<p>Reading this explanation does not select a license. Choose one in <a href="/settings/upload" class="legal-link">capture and upload settings</a> or on the file-upload form.</p>
			</section>
		{/each}

		<section class="document-section" id="cc-osm" data-testid="licensing-cc-osm">
			<h2>
				<CreativeCommons size={24} />
				CC BY-SA 4.0 + OSM grant
			</h2>
			<p>
				This license consists of two parts:
			</p>

			<h3>Part 1 — Creative Commons Attribution-ShareAlike 4.0 International</h3>
			<p>
				You grant the public the right to copy, redistribute, remix, transform, and build upon
				your photo for any purpose (including commercially), under these conditions:
			</p>
			<ul>
				<li>
					<strong>Attribution:</strong> users must give appropriate credit, provide a link to the
					license, and indicate if changes were made.
				</li>
				<li>
					<strong>ShareAlike:</strong> if users remix, transform, or build upon the photo, they
					must distribute their contributions under the same license.
				</li>
			</ul>
			<p>
				Full license text: <MyExternalLink href="https://creativecommons.org/licenses/by-sa/4.0/">creativecommons.org/licenses/by-sa/4.0</MyExternalLink>
			</p>

			<h3>Part 2 — OpenStreetMap mapping grant</h3>
			<p>
				In addition to CC BY-SA 4.0, you grant permission to use your photo as reference material
				for creating, improving, or validating contributions to the OpenStreetMap database.
				This includes tracing geometries, identifying features, recording factual observations,
				and any workflow supporting such contributions.
			</p>
			<p>
				Data that OpenStreetMap mappers extract from your photo and submit to the
				OpenStreetMap database becomes part of OSM under the Open Database License (ODbL).
				This grant does <strong>not</strong> authorize extraction of data from your photo for
				any other purpose or license.
			</p>

			<h3>What this means in practice</h3>
			<ul>
				<li>Anyone may display, share, and remix your photo as long as they attribute you and share-alike.</li>
				<li>OpenStreetMap mappers may freely use your photo as reference for OSM work.</li>
				<li>Commercial reuse of the photo is permitted under CC BY-SA 4.0.</li>
				<li>Commercial extraction of data from the photo (outside of OSM contributions) is <em>not</em> authorized by the OSM grant and remains constrained by CC BY-SA 4.0 share-alike.</li>
			</ul>
		</section>

		<section class="document-section" id="lo-derivatives" data-testid="licensing-lo-derivatives">
			<h2>
				<CreativeCommons size={24} />
				CC BY-SA 4.0 + LO derivatives
			</h2>
			<p>
				Photos uploaded under this grant, and full-rights photos with Panoramax sharing on,
				are published under a license of two parts:
			</p>

			<h3>Part 1 — Creative Commons Attribution-ShareAlike 4.0 International</h3>
			<p>
				The photo itself is licensed exactly as in Part 1 of the CC BY-SA 4.0 + OSM grant above.
			</p>

			<h3>Part 2 — Derived data under Licence Ouverte</h3>
			<p>
				The photo may also be used to create derived data, including AI models, published under
				<MyExternalLink href="https://www.etalab.gouv.fr/licence-ouverte-open-licence/">Licence Ouverte 2.0</MyExternalLink>,
				<MyExternalLink href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</MyExternalLink> or
				<MyExternalLink href="https://opendatacommons.org/licenses/odbl/1-0/">ODbL 1.0</MyExternalLink>.
				This is what the <MyExternalLink href="https://docs.panoramax.fr/federated-catalog/">Panoramax federation</MyExternalLink>
				requires of photos published under CC BY-SA 4.0.
			</p>

			<h3>Photo metadata</h3>
			<p data-testid="licensing-lo-metadata">
				The details Hillview sends to the Panoramax federation with a photo, such as its location,
				direction and capture time, are published by Hillview under Licence Ouverte 2.0. The
				photo's title and description are not sent.
			</p>

			<h3>One thing to know about Licence Ouverte</h3>
			<p data-testid="licensing-lo-warning">
				Panoramax requires that data derived from shared photos may be published under Licence
				Ouverte 2.0. Under that licence, whoever publishes the data guarantees that nobody else's
				rights stand in the way of reusing it. Panoramax doesn't define what counts as derived data,
				or how responsibility passes between whoever publishes it and the photo's contributor. If
				your photo shows someone else's work, such as a poster, an artwork or the text of an
				information board, consider leaving Panoramax sharing off for it.
			</p>
		</section>

		<section class="document-section" id="arr-osm" data-testid="licensing-arr-osm">
			<h2>
				<Copyright size={24} />
				All rights reserved + OSM grant
			</h2>
			<p>
				Photos whose contributor granted Hillview full rights instead of a Creative Commons
				licence and have Panoramax sharing off — and the founder's seed content — are displayed under all rights reserved,
				with one deliberate exception: the <strong>OpenStreetMap mapping grant</strong> described
				in Part 2 above applies to these photos exactly as it does to CC-licensed ones. Hillview
				holds full rights to them and grants it on the contributor's behalf, so OpenStreetMap
				mappers may use any Hillview photo as reference for OSM work, and data they extract
				becomes part of OSM under the ODbL.
			</p>
			<p>
				Beyond that grant, these photos are not licensed for copying, redistribution, or reuse
				without explicit permission. You may view them on Hillview; anything more needs an
				arrangement.
			</p>
			<p>
				These photos are still available for licensing by arrangement. If you'd like to use
				one — at a specific resolution, or for commercial use — please reach out via the
				<a href="/contact" class="legal-link">contact form</a> to discuss terms.
			</p>
		</section>

		<section class="document-section">
			<h2>
				<CreativeCommons size={24} />
				Mapillary photos
			</h2>
			<p>
				Hillview displays photos from <MyExternalLink href="https://www.mapillary.com">Mapillary</MyExternalLink>
				alongside user-contributed photos. Mapillary licenses its user-contributed imagery
				under CC BY-SA 4.0 per its own terms. These photos are not covered by Hillview's
				OSM grant — only by the underlying CC BY-SA 4.0 license granted by the original
				Mapillary contributor. When reusing a Mapillary photo, please attribute both the
				original contributor and Mapillary as required by Mapillary's
				<MyExternalLink href="https://www.mapillary.com/terms">terms</MyExternalLink>.
			</p>
		</section>

		<section class="document-section">
			<h2>
				<Mountain size={24} />
				Terrain data
			</h2>
			<p>
				Some photos carry a <strong>terrain horizon overlay</strong> — a skyline computed
				from public elevation models and aligned to the photo. These renders are derived
				works of the elevation data they were computed from, so the data licences follow
				them wherever they are shown. Each overlay carries its own attribution notice,
				displayed under the photo, because a render made from different sources carries a
				different notice.
			</p>
			<p>
				Elevation data comes from the Copernicus DEM (GLO-30) and, in Czechia, from ČÚZK's
				open elevation models (DMP 1G / DMR, CC BY 4.0). Peak and place names come from
				<MyExternalLink href="https://www.openstreetmap.org/copyright">OpenStreetMap</MyExternalLink>
				contributors under the ODbL.
			</p>
			<p>
				As required by the Copernicus DEM licence:
				<em>
					The organisations in charge of the Copernicus programme by law or by delegation
					do not incur any liability for any use of the Copernicus WorldDEM-30.
				</em>
			</p>
			<p>
				Copernicus WorldDEM-30 is © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH
				2014-2018, provided under COPERNICUS by the European Union and ESA; all rights
				reserved. Nothing here implies endorsement by Copernicus, ESA, DLR, Airbus or ČÚZK.
			</p>
		</section>

		<section class="document-section" data-testid="licensing-ai-training">
			<h2>AI training</h2>
			<p>
				Please don't use Hillview's content to train AI models, except where our
				<a href="/robots.txt" data-sveltekit-reload>robots.txt</a> allows it or a photo's own license
				permits it. Search engines and AI assistants are welcome to use our pages to answer
				questions and link to them.
			</p>
			<p>
				In legal terms: we reserve our rights, including database rights, against text and data
				mining under Article 4(3) of Directive (EU) 2019/790.
			</p>
		</section>

		<section class="document-section">
			<h2>
				<MapPin size={24} />
				Why this approach?
			</h2>
			<p>
				Hillview is a community-driven project that benefits from open contribution and from
				being a useful reference for OpenStreetMap. The CC BY-SA 4.0 license aligns Hillview
				with other open-imagery platforms like Mapillary, KartaView, and Panoramax. The
				additional OSM grant makes Hillview unambiguously usable for OSM mapping — the
				primary practical use case for geotagged reference photography. That is why it
				applies to every Hillview photo, whichever option the contributor chose.
			</p>
		</section>

		<section class="document-section">
			<h2>Questions?</h2>
			<p>
				If you have questions about licensing, please reach out via the
				<a href="/contact" class="legal-link">contact form</a>
				or the <MyExternalLink href="https://github.com/koo5/hillview/issues">GitHub issue tracker</MyExternalLink>.
			</p>
		</section>
	</div>
</StandardBody>

<style>
	.legal-document {
		max-width: 800px;
		margin: 0 auto;
		background: white;
		border-radius: 12px;
		box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
		overflow: hidden;
	}

	.document-header {
		text-align: center;
		padding: 40px 32px;
		background: linear-gradient(135deg, #f8fafc, #e2e8f0);
		border-bottom: 1px solid #e5e7eb;
	}

	.document-icon {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 80px;
		height: 80px;
		background: linear-gradient(135deg, #3b82f6, #1d4ed8);
		border-radius: 20px;
		color: white;
		margin-bottom: 16px;
	}

	.document-header h1 {
		font-size: 2.25rem;
		font-weight: bold;
		color: #1f2937;
		margin: 0 0 16px 0;
	}

	.document-meta {
		display: flex;
		justify-content: center;
		gap: 24px;
		flex-wrap: wrap;
	}

	.meta-item {
		display: flex;
		align-items: center;
		gap: 8px;
		color: #6b7280;
		font-size: 0.875rem;
	}

	.document-section {
		padding: 32px;
		border-bottom: 1px solid #f3f4f6;
	}

	.document-section:last-of-type {
		border-bottom: none;
	}

	.document-section h2 {
		font-size: 1.5rem;
		font-weight: 600;
		color: #1f2937;
		margin: 0 0 16px 0;
		display: flex;
		align-items: center;
		gap: 8px;
	}

	.document-section h3 {
		font-size: 1.125rem;
		font-weight: 600;
		color: #1f2937;
		margin: 24px 0 12px 0;
	}

	.document-section p {
		color: #4b5563;
		line-height: 1.7;
		margin: 0 0 16px 0;
		font-size: 1rem;
	}

	.document-section ul {
		color: #4b5563;
		line-height: 1.7;
		margin: 0 0 16px 0;
		padding-left: 24px;
	}

	.document-section li {
		margin-bottom: 8px;
	}

	.legal-link {
		color: #3b82f6;
		text-decoration: underline;
		transition: color 0.2s ease;
	}

	.legal-link:hover {
		color: #1d4ed8;
	}

	@media (max-width: 768px) {
		.legal-document {
			margin: 0;
			border-radius: 0;
		}

		.document-header {
			padding: 32px 24px;
		}

		.document-header h1 {
			font-size: 1.875rem;
		}

		.document-section {
			padding: 24px;
		}
	}
</style>
