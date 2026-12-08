import type { RequestHandler } from './$types';
import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';

// IndexNow key file: https://hillview.cz/<key>.txt must answer with the key
// itself, which is how the search engines verify that the submissions the api
// sends (backend/api/app/indexnow.py) come from the site's owner. The key is a
// runtime env var shared with the api container — unset means no route (404),
// and any other *.txt name 404s too, so this never answers for a guessed key.
// Static files (robots.txt) are served before routes and are unaffected.
// Runtime, not build time: never prerender.
export const prerender = false;

export const GET: RequestHandler = ({ params }) => {
	const key = (env.INDEXNOW_KEY ?? '').trim();
	if (!key || params.indexnowKey !== key) {
		error(404, 'Not found');
	}
	return new Response(key, {
		headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'max-age=3600' },
	});
};
