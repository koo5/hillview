# SEO: how a Hillview page looks in a search result

Parked 2026-12-08. Companion to `seo-place-aggregation-pages.md` (which pages
exist); this one is about what a result for them *shows*. Context: Google
shows the Dívčí hrady panorama, when it shows it at all, with no thumbnail
and with a snippet that does not say what makes it different. The
differentiator is the annotations: dozens of identified landmarks pinned onto
the view. A result never says so.

Done the same day, for reference: generated titles ("View from <place>" for
2+ distinct labels, "Photo near <place>" otherwise) and a richer `<title>`
for author-titled photos, without the " - Hillview" suffix (`buildHeadTitle`
in `frontend/src/lib/photoDisplay.ts`).

## Say what the label list is

Done 2026-12-09 (`buildAnnotationSummary(…, { counted: true })`, from 2
labels on, in the meta description and the line under the h1). Kept for the
reasoning:

The snippet of an annotated panorama today:

> pohled na Prahu • Teplárna Malešice, hotel occidental praha, Akademie řemesel Praha, … +10

Read cold, that is a tag dump. Frame it with the count, which is the
differentiator in one honest number:

> pohled na Prahu • 17 labeled landmarks: Teplárna Malešice, …

In `buildHeadDescription` / `buildAnnotationSummary`, and the same framing in
the visible summary line under the h1: Google often builds the snippet from
page text rather than the meta description, so both must say it.

## Snippets built from the facts row

Done 2026-12-09. Google showed the random Dívčí hrady frame as "Dívčí hrady,
Praha ; By @kolman.jindrich ; Location 50.0559, 14.4067 ; License …": its meta
description only repeated the title, so Google quoted page text. The facts
row, action buttons and OSM credit are now `data-nosnippet` (indexed, never
quoted — rendering them client-side only would not have worked, Google runs
the JS), and a photo with nothing but a place gets a description that says
what the title doesn't: "Photo taken in Dívčí hrady, Praha on 2026-03-22,
facing NE." Generated titles say "Photo in", not "near": the geocoded place
contains the spot.

## The result thumbnail

Done 2026-12-09, waiting on a recrawl to judge: `/bestof` no longer
serializes the full renditions into its load data (Google Images had
credited the panoramas' `3840_crop` to `/bestof` from there —
`gridSizesOnly` in its `+page.server.ts.web`); the photo JSON-LD names the
crop as `image` with `representativeOfPage`, and a panorama's
`thumbnailUrl` is `320_crop` instead of a 320×21 strip
(`buildPhotoImageJsonLd`); `max-image-preview:large` on every `PhotoHead`
page. The analysis that led there:

Google shows a thumbnail next to other sites' results, never ours. Nothing
blocks it: `pics.hillview.cz` has no robots.txt (404, all allowed), the
renditions answer 200 `image/webp` without `X-Robots-Tag`, and the page has a
server-rendered `<img>`. Thumbnails are Google's discretion, so these are the
likely causes, cheapest first:

- **The signals point at a strip.** For a panorama the page `<img>` and the
  JSON-LD `contentUrl` are the `2048` rendition — 2048×138 on Dívčí hrady,
  ~15:1. No thumbnail crop of that is usable. The good crops exist
  (`1200_crop` 1200×630 is the `og:image`, `3840_crop` 3840×2016 only the
  sitemap `<image:loc>`) but nothing tells Google they represent the page.
  Fix: declare the representative image in the JSON-LD (an `image` /
  `primaryImageOfPage` on a `WebPage`, or `representativeOfPage` — check
  Google's current "preferred image" doc for which it reads) and make it the
  same crop the `og:image` names.
- **No `max-image-preview:large`.** Without it previews are capped small and
  some surfaces (Discover, large thumbnails) are off. One robots meta tag on
  indexable pages.
- **Not "images not indexed".** Ruled out 2026-12-09: Google Images
  `site:hillview.cz` lists ~100 images. The random frame that ranked for
  "dívčí hrady praha" is an ordinary 3:2 photo and showed no thumbnail
  either, so the strip is not the whole story — what remains is the missing
  `max-image-preview` and Google's discretion for low-ranking results. To see
  which image Google ties to a page: Google Images `dívčí hrady
  site:hillview.cz` — a thin strip means it took the page `<img>` (fix the
  JSON-LD as above); a crop means it already has a usable image.
- **Aspect ratios, maybe.** Google's structured-data image guidance asks for
  16:9, 4:3 and 1:1 versions. We have ~1.9:1 at 1200/3840 and 4:3 only at
  320 (`320_crop`). A `1200_square` / `1200_4x3` crop variant is one line in
  `crop_variants` (`backend/worker/photo_processor.py`) plus a backfill for
  existing photos — only worth it if the cheap fixes above leave the
  thumbnail missing. Note a centre crop of a 360° strip at 1:1 shows a narrow
  slice; the centre is not necessarily the interesting part.

## Share-card image size (WhatsApp)

Found 2026-12-10: a photo shared from the map showed no WhatsApp thumbnail
because its `og:image` was the 1200 rendition — a 1200×1600 portrait WebP at
the worker's q97 (`WEBP_QUALITY_SIZES`) is 1,004,938 bytes, and WhatsApp drops
preview images over 600 KB (its documented limit; a 590,796-byte JPEG still
previewed; ~300 KB is the folk-safe figure). Only panoramas have a
`1200_crop`, so every ordinary photo was affected.

Done the same day:

- The worker records each rendition's encoded size as `bytes` in `sizes`
  (`_publish_webp` — every WebP variant passes through it). New photos only.
- `pickOgImage` in the frontend — the only implementation; the deprecated
  `GET /photos/share/{uid}` and its backend twin were retired the same day —
  chooses by it: the widest card-sized (≥ 600 px, Facebook's large card) candidate under
  300 KB, else the widest under 600 KB, else the smallest file. Rows without
  byte sizes: `1200_crop` if any (panorama crops are mostly sky, ~275 KB), else
  the widest plain rendition up to 640 px (344 KB for that portrait).

Later, not planned:

- Byte sizes for the existing rows need no re-render: a HEAD request per URL
  gives `Content-Length`. A small backfill script whenever it is worth it.
- Existing photos have no `og` card (below) until the global re-render
  that keeps being put off; until then they go through the selection above.

Added the same day: the worker's own share variant, `og` (`OG_CARD_*` and
`_save_webp_to_budget` in `photo_processor.py`). Every photo gets a 1.91:1
center crop — 1200×630, or scaled down to fit a smaller source, never up;
none under 300 px wide — encoded at the first quality of 90/82/74/66/58/50
that fits 300 KB, EXIF included. A synthetic dense image comes out at
390 KB at q90 and 290 KB at q82, so busy photos step once or twice; flat ones
stay at q90. `pickOgImage` takes it outright unless it is over 600 KB (an
image no quality step tamed). It is its own variant, not a lower-quality
`1200_crop`, which has other users (Panoramax STAC thumbnails, the
flagged-photos list). The API must know the `og` directory
(`PHOTO_WEBP_VARIANTS` in `common/security_utils.py`) before a worker that
makes it uploads through it, so deploy the api first.

## A share image with the labels drawn on (larger)

The strongest visual signal of the differentiator: an `og:image` that is a
crop of the panorama *with its annotation labels rendered on it*. It shows at
a glance what no text can, in search thumbnails, and even more in share
cards (WhatsApp, Facebook, Mastodon), where a link from someone who liked a
view is the best advertising there is.

- Rendered server-side, from the annotations' targets (pixel positions in the
  source) projected into the crop. The zoom view already draws the same
  labels client-side (`$zoomview` in `hillview_common`); the server side
  needs its own drawing, or a headless render.
- Where: the worker, beside `1200_crop` — but annotations change after
  processing, so it must be re-rendered on annotation events (cf. the
  `content_updated_at` trigger, migration 034), not only at upload. More
  likely a small separate job keyed on content_updated_at, with the image URL
  content-addressed so caches and crawlers see the change.
- Which labels: a crop of 1200×630 out of a 157k-px-wide panorama holds few
  of them; choose the crop to contain the most (or the linked, "notable"
  ones — `buildAnnotationSummary` already ranks those), rather than the
  centre.
- Never the `640_llm` look (black detection boxes): the privacy blur of the
  published renditions applies as usual.

## Multilinguality

Parked, and to be taken slowly when it comes back: the user has tried this
before and wants it walked through one layer at a time — URLs, then what
crawlers need, then what the browser and cookies do — before any decision.

The site is `lang="en"` with an English UI; the content (titles,
descriptions, labels, place names) and most of the searchers are Czech. Each
generated string chooses a language today, and has chosen English: "View
from Zlíchov, Praha", "Photo near …", and next "17 labeled landmarks".
Czech would read better to the people searching, but needs grammar we do
not have — "Výhled ze Zlíchova" puts the geocoder's place name in the
genitive, which cannot be derived reliably from the name.

Open questions, for when this is taken up:

- Per-page language (`lang` attribute, `inLanguage` in JSON-LD) from the
  content's language rather than the UI's, or a full Czech locale with
  `hreflang` alternates? The second doubles every URL and needs translated
  UI; the first is cheap but mixes an English UI into a Czech page.
- Generated phrases in Czech without declension: forms that keep the place
  in the nominative ("Výhled — Zlíchov, Praha", "Místo: …"), at some cost
  in naturalness.
- The place pages (`seo-place-aggregation-pages.md`) face the same choice
  and should make it at the same time; that doc notes the project as
  "currently mono-cs for SEO", which the English UI contradicts.
