import { T } from './helpers/timeouts';
import { test, expect } from './fixtures';
import { loginAs, logoutUser } from './helpers/testUsers';
import { addCaptureInit, ensureAutoUpload, captureAt, waitUploadedAtCoord, openMap, clickMarker, openTimelineAnchoredOn } from './helpers/captureSeed';

/**
 * Timeline panel: refresh button (cross-user re-anchor) + cursor-follow. Photos are
 * capture-seeded at distinct positions so each is an individually clickable marker (see
 * helpers/captureSeed for the seeding rationale).
 */

// Distinct positions (~140m apart) so each photo is an individually clickable
// marker. A1/A2 belong to user `test` (the walk anchor + an in-window sibling);
// B1 belongs to `testuser` (a different owner → always out of test's window).
const CENTER = { lat: 50.1156, lng: 14.494 };
const A1 = { lat: 50.115, lng: 14.4932 };
const A2 = { lat: 50.1152, lng: 14.4952 };
const B1 = { lat: 50.1163, lng: 14.4943 };
// At zoom 18 the 70px range circle covers only ~27m: selecting A1 pans the
// map and can cull A2/B1 before the next click. Zoom 16 keeps all three inside
// the range circle, so these tests exercise selection without moving the map.
const SELECTION_ZOOM = 16;

// Two `admin` photos ~2km apart, for the stepping regression: centred on S1, S2 is far
// off-screen / out of range — the case where the cursor-follow guard must not hijack the
// step and snap the cursor back into the in-range set.
const S1 = { lat: 50.1, lng: 14.47 };
const S2 = { lat: 50.118, lng: 14.47 };

// Server photo ids, resolved during setup and reused by the behavior tests.
let idA1 = '';
let idA2 = '';
let idB1 = '';
let idS1 = '';
let idS2 = '';

test.describe('Timeline refresh + cursor-follow', () => {
	// Serial: behavior tests reuse the captured photos from setup.
	test.describe.configure({ mode: 'serial' });

	test.beforeEach(async ({ browserName }) => {
		// Capture pipeline needs the fake camera (Chromium flags) and stores photo
		// Blobs in IndexedDB (WebKitGTK can't); both make this Chromium-only.
		test.skip(browserName !== 'chromium', 'Capture/fake-camera is Chromium-only');
	});

	test('setup: capture photos for two users at distinct positions', async ({ page, testUsers }) => {
		test.setTimeout(300_000);
		await addCaptureInit(page);

		// Capture + wait per photo: the capture button is disabled while an upload is in
		// flight (frontendBusy), and the next capture's page reload would interrupt that
		// upload — so let each one settle before capturing the next.

		// Distinct capture bearings per photo. photoInFront picks the bearing-closest
		// in-range photo (uid tiebreak), so if every photo shares one bearing the front
		// photo is decided by a diff-0 tie and flips under marker churn. Giving each a
		// unique bearing — and steering the compass to it on selection — makes which
		// photo is "in front" deterministic.
		// User A (`test`): two photos → the walk anchor + an in-window sibling.
		await loginAs(page, 'test', testUsers.passwords.test);
		await ensureAutoUpload(page);
		await captureAt(page, A1.lat, A1.lng, 30);
		idA1 = await waitUploadedAtCoord(page, A1);
		await captureAt(page, A2.lat, A2.lng, 80);
		idA2 = await waitUploadedAtCoord(page, A2);

		// User B (`testuser`): one photo at a separate spot → an out-of-window pick.
		await logoutUser(page);
		await loginAs(page, 'testuser', testUsers.passwords.testuser);
		await ensureAutoUpload(page);
		await captureAt(page, B1.lat, B1.lng, 200);
		idB1 = await waitUploadedAtCoord(page, B1);

		// User C (`admin`): two photos ~2km apart for the stepping regression.
		await logoutUser(page);
		await loginAs(page, 'admin', testUsers.passwords.admin);
		await ensureAutoUpload(page);
		await captureAt(page, S1.lat, S1.lng, 120);
		idS1 = await waitUploadedAtCoord(page, S1);
		await captureAt(page, S2.lat, S2.lng, 300);
		idS2 = await waitUploadedAtCoord(page, S2);

		expect(new Set([idA1, idA2, idB1, idS1, idS2]).size).toBe(5);
	});

	test('selecting an in-window photo moves the cursor (no refresh button)', async ({ page, testUsers }) => {
		test.setTimeout(180_000);
		await loginAs(page, 'test', testUsers.passwords.test);
		await openMap(page, CENTER, [idA1, idA2, idB1], 30, SELECTION_ZOOM);

		// Anchor the walk on A1 (oldest of test's two photos → row 1 / 2).
		await openTimelineAnchoredOn(page, idA1);
		const status = page.getByTestId('timeline-status');
		await expect(status).toHaveText('1 / 2', { timeout: T(15000) });
		await expect(page.getByTestId('timeline-refresh')).toHaveCount(0);

		// Select the other in-window photo on the map → the cursor follows to it.
		await clickMarker(page, idA2);
		await expect(status).toHaveText('2 / 2', { timeout: T(15000) });
		// Still in-window → no refresh button.
		await expect(page.getByTestId('timeline-refresh')).toHaveCount(0);
	});

	test('selecting another user\'s photo shows refresh; clicking it switches the walk', async ({ page, testUsers }) => {
		test.setTimeout(180_000);
		await loginAs(page, 'test', testUsers.passwords.test);
		await openMap(page, CENTER, [idA1, idA2, idB1], 30, SELECTION_ZOOM);

		// Anchor on test's photo; the walk tracks only `test`.
		await openTimelineAnchoredOn(page, idA1);
		await expect(page.getByTestId('timeline-status')).toHaveText('1 / 2', { timeout: T(15000) });
		await expect(page.getByTestId('timeline-user')).toHaveText('test');
		await expect(page.getByTestId('timeline-refresh')).toHaveCount(0);

		// Select testuser's photo — outside test's window → refresh button appears,
		// and the cursor does NOT move (it isn't in the loaded walk).
		await clickMarker(page, idB1);
		await expect(page.getByTestId('timeline-refresh')).toBeVisible({ timeout: T(15000) });
		await expect(page.getByTestId('timeline-status')).toHaveText('1 / 2');

		// Refresh re-anchors on the new owner (drop-merge branch): walk switches to
		// testuser, the button clears, and the picked photo is now the in-window anchor.
		await page.getByTestId('timeline-refresh').click();
		await expect(page.getByTestId('timeline-refresh')).toHaveCount(0, { timeout: T(15000) });
		await expect(page.getByTestId('timeline-user')).toHaveText('testuser', { timeout: T(15000) });
		await expect(page.getByTestId('timeline-status')).toHaveText('1 / 1', { timeout: T(15000) });
	});

	test('navigating to a photo from /activity wins over an open walk (not clobbered)', async ({ page, testUsers }) => {
		test.setTimeout(180_000);
		await loginAs(page, 'test', testUsers.passwords.test);
		await openMap(page, CENTER, [idA1, idA2, idB1], 30, SELECTION_ZOOM);

		// Open the walk anchored on test's A1 → cursor on the oldest of test's two photos.
		await openTimelineAnchoredOn(page, idA1);
		const status = page.getByTestId('timeline-status');
		await expect(status).toHaveText('1 / 2', { timeout: T(15000) });

		// Leave the map for /activity via the in-app menu. This must be a client-side
		// navigation (a full reload would drop the in-memory walk) so the walk stays open.
		await page.getByTestId('hamburger-menu').click();
		await page.getByTestId('nav-activity-link').click();
		await expect(page).toHaveURL(/\/activity/, { timeout: T(15000) });

		// Click testuser's photo (B1) in the feed → client-side nav back to the map at
		// ?photo=B1. B1 belongs to a user the walk doesn't track, so it's outside the
		// loaded window — the regression made the walk re-assert its own cursor (A1) on
		// remount and swallow this navigation.
		const photoLink = page.locator(`a[href*="photo=hillview-${idB1}"]`).first();
		await photoLink.waitFor({ state: 'visible', timeout: T(15000) });
		await photoLink.click();
		await expect(page).toHaveURL(new RegExp(`photo=hillview-${idB1}`), { timeout: T(15000) });

		// The navigated-to photo must win: B1 becomes the selected/front photo, and
		// because it's out of the walk's window the walk goes stale (refresh button) —
		// it must NOT snap the map back to its own cursor photo (A1).
		await page.waitForFunction(
			(pid: string) => !!document.querySelector(`.marker-container[data-photo-id="${pid}"] .bearing-circle.selected`),
			idB1,
			{ timeout: T(15000) },
		);
		await expect(page.getByTestId('timeline-refresh')).toBeVisible({ timeout: T(15000) });
		await expect(page.locator(`.marker-container[data-photo-id="${idA1}"] .bearing-circle.selected`)).toHaveCount(0);
		// The walk stays open and unmoved (cursor never left A1).
		await expect(page.getByTestId('timeline-panel')).toBeVisible();
		await expect(status).toHaveText('1 / 2');
	});

	test('clicking the active panel row re-centers the map on the cursor photo', async ({ page, testUsers }) => {
		test.setTimeout(180_000);
		await loginAs(page, 'test', testUsers.passwords.test);
		await openMap(page, CENTER, [idA1, idA2, idB1], 30, SELECTION_ZOOM);

		await openTimelineAnchoredOn(page, idA1);
		const status = page.getByTestId('timeline-status');
		await expect(status).toHaveText('1 / 2', { timeout: T(15000) });

		// Drag the map well away from the cursor photo. The walk pins its photos, so
		// the marker may stay loaded off-screen — the URL's lat/lon (synced on every
		// move) is the reliable re-center observable, not marker presence.
		const box = await page.locator('.leaflet-container').boundingBox();
		if (!box) throw new Error('map container has no bounding box');
		// Start each drag in the upper-left quadrant, away from the marker cluster at
		// screen center, so the mousedown grabs the map pane and not a marker.
		const cx = box.x + box.width * 0.2;
		const cy = box.y + box.height * 0.25;
		for (let i = 0; i < 3; i++) {
			await page.mouse.move(cx, cy);
			await page.mouse.down();
			await page.mouse.move(cx + 300, cy + 200, { steps: 8 });
			await page.mouse.up();
		}
		await page.waitForFunction(
			(a1: { lat: number; lng: number }) => {
				const q = new URLSearchParams(window.location.search);
				const lat = parseFloat(q.get('lat') || '');
				const lon = parseFloat(q.get('lon') || '');
				return Math.abs(lat - a1.lat) > 0.002 || Math.abs(lon - a1.lng) > 0.002;
			},
			A1,
			{ timeout: T(15000) },
		);

		// Click the active row (the photo the cursor already points at) — the map
		// must fly back to it. The walk itself doesn't move.
		await page.locator('[data-testid="timeline-row"].active').click();
		await page.waitForFunction(
			(a1: { lat: number; lng: number }) => {
				const q = new URLSearchParams(window.location.search);
				const lat = parseFloat(q.get('lat') || '');
				const lon = parseFloat(q.get('lon') || '');
				return Math.abs(lat - a1.lat) < 0.0005 && Math.abs(lon - a1.lng) < 0.0005;
			},
			A1,
			{ timeout: T(15000) },
		);
		await expect(status).toHaveText('1 / 2');
	});

	test('stepping advances through out-of-range photos without cycling or looping', async ({ page, testUsers }) => {
		test.setTimeout(180_000);
		await loginAs(page, 'admin', testUsers.passwords.admin);
		// Centre near S1; S2 is ~2km away, so it's out of the map's range — the case where
		// the cursor-follow used to drag the cursor back into the in-range set and loop.
		// ~11m off S1, not on it: clicking the front photo's marker when it is already under
		// the centre opens the zoom view instead of selecting it.
		await openMap(page, { lat: S1.lat + 0.0001, lng: S1.lng }, [idS1]);

		await openTimelineAnchoredOn(page, idS1);
		const status = page.getByTestId('timeline-status');
		await expect(status).toHaveText('1 / 2', { timeout: T(15000) });

		// Step forward onto the out-of-range photo: the cursor must advance and STAY there
		// (the map flies to it) rather than snapping back to S1.
		await page.getByTestId('timeline-next').click();
		await expect(status).toHaveText('2 / 2', { timeout: T(15000) });
		// And back.
		await page.getByTestId('timeline-prev').click();
		await expect(status).toHaveText('1 / 2', { timeout: T(15000) });
	});
});
