/**
 * Whether a map URL only repeats a photo's own page (/photo/<uid>).
 *
 * Google indexed hundreds of `/?lat=…&photo=…` URLs next to the photo pages
 * they name, ignoring the canonical link, so the map page asks not to be
 * indexed instead. A URL with a zoomed-in view (`x1`…`y2`, the links from the
 * annotation list) shows a particular detail and is left alone.
 */
export function isDuplicateMapPhotoUrl(url: URL): boolean {
	return !!url.searchParams.get('photo') && !url.searchParams.has('x1');
}
