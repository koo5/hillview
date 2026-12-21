import { test, expect } from './fixtures';
import { loginAs } from './helpers/testUsers';
import { addCaptureInit, ensureAutoUpload, captureAt, waitNewUpload } from './helpers/captureSeed';
import { BACKEND_URL } from './helpers/adminAuth';

/**
 * NOT a test: seeds a manual playground for featured photos / hunter mode / the
 * timeline walk, and leaves it in the dev DB. Skipped unless SEED_PLAYGROUND=1, so
 * normal runs never execute it:
 *
 *   SEED_PLAYGROUND=1 bun run test -- seed-playground.spec.ts --project=chromium
 *
 * It creates, for user `test` (captured through the fake camera, see helpers/captureSeed):
 *   - a ring: photos at one spot, bearings spread around the compass (left/right browsing)
 *   - a trail: photos leading away from the ring (marker clicks, a walk that leaves range)
 * and features a few of them. All are one user's photos in capture order, so 't' on any
 * of them opens a timeline walk through ring then trail.
 *
 * Like every spec, starting it recreates the test users (their old photos go), and so
 * does any spec run afterwards — the playground lasts until the next Playwright run.
 */

const RING = { lat: 50.1156, lng: 14.494 };
const RING_BEARINGS = [0, 45, 90, 135, 180, 225, 270, 315];
// ~15 m steps heading north-east, each looking further along the trail
const TRAIL = [1, 2, 3, 4, 5].map(i => ({ lat: RING.lat + i * 0.0001, lng: RING.lng + i * 0.00015, bearing: 56+i }));
// Which captures get featured (indices into the capture order: ring first, then trail)
const FEATURED = [0, 3, RING_BEARINGS.length + TRAIL.length - 1];

test('seed: featured/hunter/timeline playground', async ({ page, testUsers, browserName }) => {
	test.skip(!process.env.SEED_PLAYGROUND, 'Seeder, not a test — run with SEED_PLAYGROUND=1');
	test.skip(browserName !== 'chromium', 'Capture/fake-camera is Chromium-only');
	test.setTimeout(20 * 60_000);

	await addCaptureInit(page);
	await loginAs(page, 'test', testUsers.passwords.test);
	await ensureAutoUpload(page);

	// Capture + wait per photo: the next capture's page reload would interrupt an
	// upload in flight. Ring photos are co-located, so match new uploads by id.
	const ids: string[] = [];
	const shots = [
		...RING_BEARINGS.map(bearing => ({ ...RING, bearing })),
		...TRAIL,
	];
	for (const shot of shots) {
		await captureAt(page, shot.lat, shot.lng, shot.bearing);
		ids.push(await waitNewUpload(page, new Set(ids)));
	}
	expect(new Set(ids).size).toBe(shots.length);

	for (const i of FEATURED) {
		const res = await fetch(
			`${BACKEND_URL}/api/debug/set-featured?photo_id=${encodeURIComponent(ids[i])}&featured=true`,
			{ method: 'POST' },
		);
		expect(res.ok, `set-featured ${ids[i]}`).toBe(true);
	}

	console.log(`\nPlayground seeded: ${shots.length} photos, ${FEATURED.length} featured.`);
	console.log(`Log in as test / ${testUsers.passwords.test} and open:`);
	console.log(`  /?lat=${RING.lat}&lon=${RING.lng}&zoom=19&bearing=0\n`);
});
