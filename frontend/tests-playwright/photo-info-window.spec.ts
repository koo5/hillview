import { T } from './helpers/timeouts';
import { test, expect } from './fixtures';
import { loginAsTestUser, recreateTestUsers } from './helpers/testUsers';
import { uploadPhoto, testPhotos } from './helpers/photoUpload';
import { ensureSourceEnabled } from './helpers/sourceHelpers';

/**
 * Coverage for the photo info window (the 'i' key toggle).
 *
 * A single persisted store (`showPhotoInfoWindow`) drives two overlays at once:
 * one over the map pane and one in the corner of the zoom view. Either window's
 * 'x' button closes both. Camera/lens EXIF is fetched (cached) from the public
 * photo endpoint for hillview photos; base metadata comes off the local photo.
 */

const INFO_WINDOW = '[data-testid="photo-info-window"]';
const MAP_INFO_WINDOW = `.map-panel ${INFO_WINDOW}`;
// Test-asset location (testPhotos[0] sits near here — see bearing-url-param.spec).
const AT_PHOTO = '/?lat=50.1153&lon=14.4938&zoom=18';

// The EXIF test stubs the public-photo response with page.route(). On WebKit,
// interception stops working the moment the service worker takes control of the
// page (Playwright only intercepts service-worker traffic in Chromium), so the
// stub silently fell through to the real backend — which returns exif: null for
// the test assets, rendering "No camera EXIF". Blocking the SW keeps routing
// alive; nothing here depends on it (it only proxies map tiles).
test.use({ serviceWorkers: 'block' });

test.describe('Photo info window (i key)', () => {
  test('i toggles the window over the map; both i and the x button close it', async ({ page }) => {
    await page.goto(AT_PHOTO);
    await page.waitForSelector('.leaflet-container', { timeout: T(15000) });

    const win = page.locator(MAP_INFO_WINDOW);
    await expect(win).not.toBeVisible();

    // Open with 'i'.
    await page.keyboard.press('i');
    await expect(win).toBeVisible({ timeout: T(5000) });

    // 'i' again closes it.
    await page.keyboard.press('i');
    await expect(win).not.toBeVisible();

    // Reopen, then close with the window's own 'x' button.
    await page.keyboard.press('i');
    await expect(win).toBeVisible({ timeout: T(5000) });
    await win.locator('[data-testid="photo-info-close"]').click();
    await expect(win).not.toBeVisible();
  });

  test('window visibility persists across a reload', async ({ page }) => {
    await page.goto(AT_PHOTO);
    await page.waitForSelector('.leaflet-container', { timeout: T(15000) });

    await page.keyboard.press('i');
    await expect(page.locator(MAP_INFO_WINDOW)).toBeVisible({ timeout: T(5000) });

    await page.reload();
    await page.waitForSelector('.leaflet-container', { timeout: T(15000) });

    // The persisted flag re-opens the window without another keypress.
    await expect(page.locator(MAP_INFO_WINDOW)).toBeVisible({ timeout: T(5000) });
  });

  test('shows EXIF for the hillview photo in front and mirrors into the zoom view', async ({ page, testUsers }) => {
    // Inject deterministic curated EXIF into the public-photo response the window
    // fetches — the test-asset JPEGs carry only a GPS direction, no camera tags.
    // Shaped like a pipeline pano: aperture varies within the bracket (range),
    // ISO is the same within each position but not across them (mixed), and
    // the source-frame count is reported. Real pixel dimensions ride along on the
    // same record (the local photo's sizes.full is only a rendition).
    await page.route('**/photos/public/**', route =>
      route.fulfill({
        json: {
          width: 66897,
          height: 5133,
          pitch: 6.5,
          roll: -4.2,
          exif: {
            focal_length: 24,
            focal_length_35mm: 36,
            f_number_range: [8, 11],
            iso: 200,
            iso_mixed: true,
            exposure_time: 0.004,
            frames: 6,
            positions: 2,
            make: 'Canon',
            model: 'Canon EOS R6',
            lens: 'RF24-70mm F2.8 L IS USM',
          },
        },
      })
    );

    await loginAsTestUser(page, testUsers.passwords.test);
    await uploadPhoto(page, testPhotos[0]);

    await page.goto(AT_PHOTO);
    await ensureSourceEnabled(page, 'hillview', true);

    // main-photo visible == photoInFront resolved to the uploaded hillview photo.
    const mainPhoto = page.locator('[data-testid="main-photo"]').first();
    await mainPhoto.waitFor({ state: 'visible', timeout: T(30000) });

    // Open the info window over the map.
    await page.keyboard.press('i');
    const mapWin = page.locator(MAP_INFO_WINDOW);
    await expect(mapWin).toBeVisible({ timeout: T(5000) });

    // Curated EXIF, rendered precisely by the formatters.
    await expect(mapWin).toContainText('24 mm (36 mm eq.)');
    await expect(mapWin).toContainText('ƒ/8–11');
    await expect(mapWin).toContainText('ISO 200 + other');
    await expect(mapWin).toContainText('1/250 s');
    await expect(mapWin.locator('[data-testid="photo-info-frames"]')).toHaveText('6 (2 positions)');
    await expect(mapWin).toContainText('Canon EOS R6');
    await expect(mapWin).toContainText('66897 × 5133');
    // Base metadata comes off the local photo object (no fetch needed).
    await expect(mapWin).toContainText('Bearing');
    await expect(mapWin.getByTestId('photo-info-pitch')).toHaveText('+6.5°');
    await expect(mapWin.getByTestId('photo-info-roll')).toHaveText('-4.2°');

    // The same store must also render a corner window inside the zoom view.
    await mainPhoto.click();
    const osd = page.locator('[data-testid="osd-viewer-overlay"]');
    await osd.waitFor({ state: 'visible', timeout: T(15000) });
    const zoomWin = osd.locator(INFO_WINDOW);
    await expect(zoomWin).toBeVisible({ timeout: T(5000) });
    await expect(zoomWin).toContainText('24 mm (36 mm eq.)');
    await expect(zoomWin.getByTestId('photo-info-pitch')).toHaveText('+6.5°');
    await expect(zoomWin.getByTestId('photo-info-roll')).toHaveText('-4.2°');

    // The 'x' on the zoom-view window closes the shared store (both windows).
    await zoomWin.locator('[data-testid="photo-info-close"]').click();
    await expect(zoomWin).not.toBeVisible();
    // The zoom view itself stays open — only the info window closed.
    await expect(osd).toBeVisible();
  });

  test('the map and zoom-view toolbar buttons drive the same window', async ({ page, testUsers }) => {
    // uploads dedupe per user by MD5 and the EXIF test above already uploaded
    // testPhotos[0] as this user: a fresh user, as in zoomview-print.spec
    await recreateTestUsers();
    await loginAsTestUser(page, testUsers.passwords.test);
    await uploadPhoto(page, testPhotos[0]);

    await page.goto(AT_PHOTO);
    // also opens the toolbars, where the map's Info button lives
    await ensureSourceEnabled(page, 'hillview', true);

    const mapBtn = page.getByTestId('photo-info-toggle');
    const mapWin = page.locator(MAP_INFO_WINDOW);
    await expect(mapBtn).toBeVisible({ timeout: T(10000) });
    await expect(mapWin).not.toBeVisible();

    await mapBtn.click();
    await expect(mapWin).toBeVisible({ timeout: T(5000) });
    await expect(mapBtn).toHaveClass(/active/);

    // The zoom view's own toolbar button reflects the shared store...
    const mainPhoto = page.locator('[data-testid="main-photo"]').first();
    await mainPhoto.waitFor({ state: 'visible', timeout: T(30000) });
    await mainPhoto.click();
    const osd = page.locator('[data-testid="osd-viewer-overlay"]');
    await osd.waitFor({ state: 'visible', timeout: T(15000) });
    const zoomBtn = page.getByTestId('osd-photo-info-toggle');
    await expect(zoomBtn).toHaveClass(/active/);
    await expect(osd.locator(INFO_WINDOW)).toBeVisible({ timeout: T(5000) });

    // ...and closes it, leaving the zoom view itself open.
    await zoomBtn.click();
    await expect(osd.locator(INFO_WINDOW)).not.toBeVisible();
    await expect(zoomBtn).not.toHaveClass(/active/);
    await expect(osd).toBeVisible();

    await zoomBtn.click();
    await expect(osd.locator(INFO_WINDOW)).toBeVisible({ timeout: T(5000) });
  });
});
