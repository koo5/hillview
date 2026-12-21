import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import type { NearbyPhoto } from '$lib/photoDisplay';
import NearbyBestPhotos from './NearbyBestPhotos.svelte';

afterEach(cleanup);

// Shaped like GET /api/bestof/near/{id}: card renditions only, annotation bodies
const card = (p: Partial<NearbyPhoto>): NearbyPhoto => ({
	id: 'x',
	uid: 'hillview-x',
	title: null,
	description: null,
	place_name: null,
	original_filename: null,
	latitude: 50.05,
	longitude: 14.4,
	bearing: 90,
	sizes: { '320_crop': { url: 'https://h/opt/320_crop/x.webp', width: 320, height: 240 } },
	score: 1,
	distance_m: 900,
	annotations: [],
	...p
});

it('renders nothing when there are no nearby photos', () => {
	render(NearbyBestPhotos, { photos: [] });
	expect(screen.queryByTestId('photo-nearby')).toBeNull();
});

it('links each card to its photo page, titled as that page titles it, with its distance', () => {
	render(NearbyBestPhotos, {
		photos: [
			card({ id: 'a', uid: 'hillview-a', title: 'Dívčí hrady', distance_m: 912 }),
			card({ id: 'b', uid: 'hillview-b', place_name: 'Zlíchov, Praha', annotations: ['Kupa', 'Rhea'], distance_m: 2340 }),
			card({ id: 'c', uid: 'hillview-c', place_name: 'Zlíchov, Praha', annotations: ['kocka'], distance_m: 420 })
		]
	});
	const links = screen.getAllByTestId('photo-nearby-link');
	expect(links.map((a) => a.getAttribute('href'))).toEqual(['/photo/hillview-a', '/photo/hillview-b', '/photo/hillview-c']);
	expect(links[0]).toHaveTextContent('Dívčí hrady');
	// generated titles: 2+ labels make a view, a lone one does not
	expect(links[1]).toHaveTextContent('View from Zlíchov, Praha');
	expect(links[2]).toHaveTextContent('Photo in Zlíchov, Praha');
	expect(screen.getAllByTestId('photo-nearby-distance').map((d) => d.textContent)).toEqual(['910 m', '2.3 km', '420 m']);
	expect(links[0].querySelector('img')?.getAttribute('src')).toBe('https://h/opt/320_crop/x.webp');
});

it('tells photos from the same spot apart by the way they face', () => {
	render(NearbyBestPhotos, {
		photos: [
			card({ id: 'a', uid: 'hillview-a', place_name: 'Zlíchov, Praha', distance_m: 0, bearing: 144.86 }),
			card({ id: 'b', uid: 'hillview-b', place_name: 'Zlíchov, Praha', distance_m: 3, bearing: 156.03 }),
			card({ id: 'c', uid: 'hillview-c', place_name: 'Zlíchov, Praha', distance_m: 10, bearing: null }),
			card({ id: 'd', uid: 'hillview-d', place_name: 'Zlíchov, Praha', distance_m: 60, bearing: 10 })
		]
	});
	expect(screen.getAllByTestId('photo-nearby-distance').map((d) => d.textContent)).toEqual([
		'Same spot · facing SE',
		'Same spot · facing SSE',
		'Same spot',
		'60 m'
	]);
});

it('credits OpenStreetMap only when a card title shows a geocoded place', () => {
	render(NearbyBestPhotos, { photos: [card({ title: 'Dívčí hrady', place_name: 'Dívčí hrady, Praha' })] });
	expect(screen.queryByTestId('place-attribution')).toBeNull();
	cleanup();

	render(NearbyBestPhotos, {
		photos: [card({ id: 'a', title: 'Dívčí hrady' }), card({ id: 'b', place_name: 'Zlíchov, Praha' })]
	});
	expect(screen.getByTestId('place-attribution')).toHaveTextContent('Some place names');
});
