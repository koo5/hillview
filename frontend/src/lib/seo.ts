/**
 * Whether a map URL shows a photo that has its own page (/photo/<uid>).
 *
 * Google indexed hundreds of `/?lat=…&photo=…` URLs next to the photo pages
 * they name, ignoring the canonical link, so the map page asks not to be
 * indexed as well. That includes zoomed-in views (`x1`…`y2`, the links from
 * the annotation list): their title and text are the whole photo's, so a
 * search engine can't tell which detail one of them shows.
 */
export function isMapPhotoUrl(url: URL): boolean {
	return !!url.searchParams.get('photo');
}
