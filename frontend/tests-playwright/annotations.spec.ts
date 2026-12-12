import { T } from './helpers/timeouts';
import { test, expect } from './fixtures';
import { recreateTestUsers, loginAsTestUser } from './helpers/testUsers';

import { uploadPhoto, testPhotos } from './helpers/photoUpload';
import { ensureSourceEnabled } from './helpers/sourceHelpers';
import { BACKEND_URL } from './helpers/adminAuth';

// ─── Helpers ───────────────────────────────────────────────────────────

type Page = import('@playwright/test').Page;

/** Fetch current annotations for a photo from the API. */
async function apiAnnotations(photoId: string) {
  const res = await fetch(`${BACKEND_URL}/api/annotations/photos/${photoId}`);
  expect(res.ok, `Fetching annotations for ${photoId}: ${res.status}`).toBeTruthy();
  return res.json();
}

/** Get the bounding box of the OSD canvas — waits for it to be visible. */
async function canvasBox(page: Page) {
  const canvas = page.locator('.openseadragon-canvas');
  await canvas.waitFor({ state: 'visible' });
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();
  return box!;
}

/**
 * Draw a rectangle on the OSD canvas at the given fractional region
 * and fill the label via the edit panel.
 */
async function drawAnnotation(
  page: Page,
  label: string,
  region = { x1: 0.3, y1: 0.3, x2: 0.6, y2: 0.6 },
) {
  // Ensure OSD viewer is open before interacting with canvas
  await expect(page.locator('[data-testid="osd-viewer-overlay"]')).toBeVisible({ timeout: T(5000) });

  // Draw mode is one-shot (turns off after each shape), so re-enter it
  await enterDrawMode(page);

  const box = await canvasBox(page);

  const startX = box.x + box.width * region.x1;
  const startY = box.y + box.height * region.y1;
  const endX = box.x + box.width * region.x2;
  const endY = box.y + box.height * region.y2;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 10 });
  await page.mouse.up();

  // The edit panel opens automatically after drawing
  const editPanel = page.locator('[data-testid="osd-edit-body-panel"]');
  await editPanel.waitFor({ state: 'visible', timeout: T(10000) });

  // Fill label and save
  const input = page.locator('[data-testid="osd-edit-body-input"]');
  await input.fill(label);
  await page.click('[data-testid="osd-edit-body-save"]');
  // Save closes the panel only after the API persist has completed.
  await expect(editPanel).not.toBeVisible({ timeout: T(5000) });

  return box;
}

/**
 * Click the center of the given fractional region on the canvas.
 * Used to select an annotation we drew at that region.
 */
async function clickRegion(page: Page, region = { x1: 0.3, y1: 0.3, x2: 0.6, y2: 0.6 }) {
  const box = await canvasBox(page);
  const cx = box.x + box.width * ((region.x1 + region.x2) / 2);
  const cy = box.y + box.height * ((region.y1 + region.y2) / 2);
  await page.mouse.click(cx, cy);
}

/**
 * Drag from the center of `fromRegion` by `(dx, dy)` fraction of canvas size.
 * Used to move an annotation that's already selected for editing.
 */
async function dragAnnotation(
  page: Page,
  fromRegion: { x1: number; y1: number; x2: number; y2: number },
  dx: number,
  dy: number,
) {
  const box = await canvasBox(page);
  const startX = box.x + box.width * ((fromRegion.x1 + fromRegion.x2) / 2);
  const startY = box.y + box.height * ((fromRegion.y1 + fromRegion.y2) / 2);
  const endX = startX + box.width * dx;
  const endY = startY + box.height * dy;

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, endY, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
}

/** Wait for the edit panel to appear. */
async function waitForEditPanel(page: Page) {
  const panel = page.locator('[data-testid="osd-edit-body-panel"]');
  await panel.waitFor({ state: 'visible', timeout: T(10000) });
  return panel;
}

/** Open the OSD viewer by clicking the main photo. */
async function openViewer(page: Page) {
  const mainPhoto = page.locator('[data-testid="main-photo"]');
  await mainPhoto.waitFor({ state: 'visible', timeout: T(30000) });
  await mainPhoto.click();
  await page.locator('[data-testid="osd-viewer-overlay"]').waitFor({ state: 'visible', timeout: T(15000) });
  // Wait for OpenSeadragon canvas to initialize (tiled mode)
  await page.locator('.openseadragon-canvas').waitFor({ state: 'visible', timeout: T(15000) });
  // Wait for the annotation toolbar to appear (signals annotorious is ready)
  await page.locator('[data-testid="osd-annotate-draw"]').waitFor({ state: 'visible', timeout: T(10000) });
}

/** Close the OSD viewer. */
async function closeViewer(page: Page) {
  await page.click('[data-testid="osd-viewer-close"]');
  await expect(page.locator('[data-testid="osd-viewer-overlay"]')).not.toBeVisible({ timeout: T(5000) });
}

/** Enter edit mode (idempotent — won't toggle off if already active). */
async function enterEditMode(page: Page) {
  const btn = page.locator('[data-testid="osd-annotate-edit"]');
  await btn.waitFor({ state: 'visible', timeout: T(5000) });
  const isActive = await btn.evaluate(el => el.classList.contains('active'));
  if (!isActive) await btn.click();
}

/** Enter draw mode (idempotent — won't toggle off if already active). */
async function enterDrawMode(page: Page) {
  const btn = page.locator('[data-testid="osd-annotate-draw"]');
  await btn.waitFor({ state: 'visible', timeout: T(5000) });
  const isActive = await btn.evaluate(el => el.classList.contains('active'));
  if (!isActive) await btn.click();
}

/** Select an annotation in edit mode and wait for panel. */
async function selectAnnotation(page: Page, region = { x1: 0.3, y1: 0.3, x2: 0.6, y2: 0.6 }) {
  await clickRegion(page, region);
  return waitForEditPanel(page);
}

/** Read the current value from the edit panel input. */
async function editPanelValue(page: Page) {
  return page.locator('[data-testid="osd-edit-body-input"]').inputValue();
}

/** Save the current edit via the panel button. */
async function clickSave(page: Page) {
  await page.click('[data-testid="osd-edit-body-save"]');
  await expect(page.locator('[data-testid="osd-edit-body-panel"]')).not.toBeVisible({ timeout: T(5000) });
}

/** Cancel the current edit via the panel button. */
async function clickCancel(page: Page) {
  await page.click('[data-testid="osd-edit-body-cancel"]');
  await expect(page.locator('[data-testid="osd-edit-body-panel"]')).not.toBeVisible({ timeout: T(5000) });
}

/** Delete via the edit panel button. */
async function clickDelete(page: Page) {
  await page.click('[data-testid="osd-edit-body-delete"]');
  await expect(page.locator('[data-testid="osd-edit-body-panel"]')).not.toBeVisible({ timeout: T(5000) });
}

/** Change the label text in the edit panel (clear + fill). */
async function setLabel(page: Page, text: string) {
  const input = page.locator('[data-testid="osd-edit-body-input"]');
  await input.clear();
  await input.fill(text);
}

// ─── Tests ─────────────────────────────────────────────────────────────

test.describe('Annotation Tests', () => {
  test.describe.configure({ mode: 'serial' });

  let photoId: string;

  test.beforeEach(async ({ page, testUsers }) => {

    // Recreate test users (also cleans photos)
    await recreateTestUsers();

    // Login
    await loginAsTestUser(page, testUsers.passwords.test);

    // Upload a geotagged test photo
    await uploadPhoto(page, testPhotos[0]);

    // Navigate to the map centred on the test photo's GPS coords
    await page.goto('/?lat=50.1153&lon=14.4938&zoom=18');

    // Enable Hillview source
    await ensureSourceEnabled(page, 'hillview', true);

    // Wait for the gallery photo to appear
    const mainPhoto = page.locator('[data-testid="main-photo"]');
    await mainPhoto.waitFor({ state: 'visible', timeout: T(30000) });

    // Extract photo_id
    photoId = await mainPhoto.evaluate((el) => {
      const data = JSON.parse(el.getAttribute('data-photo') || '{}');
      return data.id;
    });
    expect(photoId).toBeTruthy();

    // Open the OSD zoom view (waits for OSD canvas to initialize)
    await openViewer(page);
  });

  // ── Basic CRUD ──

  test('should create an annotation on a photo', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'test-label');

    const annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('test-label');
  });

  test('should edit an annotation label', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'original-label');

    await enterEditMode(page);
    await selectAnnotation(page);
    await setLabel(page, 'updated-label');
    await clickSave(page);

    const annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('updated-label');
  });

  test('should delete an annotation via edit panel', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'to-delete');

    let annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);

    await enterEditMode(page);
    await selectAnnotation(page);
    await clickDelete(page);

    annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(0);
  });

  // ── Cancel reverts ──

  test('should cancel a label edit without persisting', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'keep-me');

    await enterEditMode(page);
    await selectAnnotation(page);

    // Verify the input shows the current label
    expect(await editPanelValue(page)).toBe('keep-me');

    // Change text then cancel
    await setLabel(page, 'nope-changed');
    await clickCancel(page);

    // API should still have the original label
    const annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('keep-me');
  });

  test('should cancel a new annotation without persisting', async ({ page }) => {
    await enterDrawMode(page);

    // Start drawing but cancel instead of saving
    const box = await canvasBox(page);
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 10 });
    await page.mouse.up();

    await waitForEditPanel(page);
    await setLabel(page, 'will-be-cancelled');
    await clickCancel(page);

    // Nothing should be persisted
    const annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(0);
  });

  // ── Viewer open/close round-trips ──

  test('should persist annotation across viewer close/reopen', async ({ page }) => {
    // Create
    await enterDrawMode(page);
    await drawAnnotation(page, 'survives-close');

    // Close and reopen
    await closeViewer(page);
    await openViewer(page);

    // Switch to edit mode and verify the annotation is still clickable
    await enterEditMode(page);
    await selectAnnotation(page);
    expect(await editPanelValue(page)).toBe('survives-close');
    await clickCancel(page);
  });

  test('should handle multiple create-close-reopen cycles', async ({ page }) => {
    // Round 1: create annotation, close viewer
    await enterDrawMode(page);
    await drawAnnotation(page, 'round-1');
    await closeViewer(page);

    // Round 2: reopen, create a second annotation in a different spot
    await openViewer(page);
    await enterDrawMode(page);
    await drawAnnotation(page, 'round-2', { x1: 0.1, y1: 0.6, x2: 0.35, y2: 0.85 });
    await closeViewer(page);

    // Verify both persisted
    const annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(2);
    const bodies = annotations.map((a: any) => a.body).sort();
    expect(bodies).toEqual(['round-1', 'round-2']);

    // Round 3: reopen, edit one, close, verify
    await openViewer(page);
    await enterEditMode(page);
    await selectAnnotation(page); // clicks center of default region = round-1
    await setLabel(page, 'round-1-edited');
    await clickSave(page);
    await closeViewer(page);

    const updated = await apiAnnotations(photoId);
    expect(updated).toHaveLength(2);
    const updatedBodies = updated.map((a: any) => a.body).sort();
    expect(updatedBodies).toEqual(['round-1-edited', 'round-2']);
  });

  // ── Move + save / move + cancel ──

  test('should persist position change after move + save', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'moveable');

    // Grab the original target from API
    let annotations = await apiAnnotations(photoId);
    const originalTarget = annotations[0].target;

    // Edit mode: select, move, save
    await enterEditMode(page);
    await selectAnnotation(page);
    await dragAnnotation(page, { x1: 0.3, y1: 0.3, x2: 0.6, y2: 0.6 }, 0.1, 0.1);
    await clickSave(page);

    // Verify position changed on server
    annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('moveable');
    expect(annotations[0].target).not.toEqual(originalTarget);
  });

  test('should revert position change after move + cancel', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'stay-put');

    // Grab the original target
    let annotations = await apiAnnotations(photoId);
    const originalTarget = annotations[0].target;

    // Edit mode: select, move, cancel
    await enterEditMode(page);
    await selectAnnotation(page);
    await dragAnnotation(page, { x1: 0.3, y1: 0.3, x2: 0.6, y2: 0.6 }, 0.15, 0.15);
    await clickCancel(page);

    // Position should be unchanged on server
    annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('stay-put');
    expect(annotations[0].target).toEqual(originalTarget);
  });

  // ── Complex multi-step workflows ──

  test('should handle create → move → cancel → move → save → edit text → save', async ({ page }) => {
    const region = { x1: 0.3, y1: 0.3, x2: 0.6, y2: 0.6 };

    // Step 1: Create
    await enterDrawMode(page);
    await drawAnnotation(page, 'workflow-label', region);

    let annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    const targetAfterCreate = annotations[0].target;

    // Step 2: Move and cancel — position should revert
    await enterEditMode(page);
    await selectAnnotation(page, region);
    await dragAnnotation(page, region, 0.1, 0.1);
    await clickCancel(page);

    annotations = await apiAnnotations(photoId);
    expect(annotations[0].target).toEqual(targetAfterCreate);

    // Step 3: Move and save — position should update
    await selectAnnotation(page, region);
    await dragAnnotation(page, region, -0.05, -0.05);
    await clickSave(page);

    annotations = await apiAnnotations(photoId);
    expect(annotations[0].target).not.toEqual(targetAfterCreate);
    const targetAfterMove = annotations[0].target;

    // Step 4: Edit text only, save
    await selectAnnotation(page, region);
    await setLabel(page, 'workflow-renamed');
    await clickSave(page);

    annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('workflow-renamed');
    // Target should be approximately the same (no move this time)
    expect(annotations[0].target).toEqual(targetAfterMove);
  });

  test('should handle multiple annotations: create, edit different ones, delete one', async ({ page }) => {
    const regionA = { x1: 0.1, y1: 0.15, x2: 0.3, y2: 0.35 };
    const regionB = { x1: 0.4, y1: 0.4, x2: 0.65, y2: 0.65 };
    const regionC = { x1: 0.7, y1: 0.15, x2: 0.9, y2: 0.35 };

    // Create three annotations in different spots
    await enterDrawMode(page);
    await drawAnnotation(page, 'alpha', regionA);
    await drawAnnotation(page, 'beta', regionB);
    await drawAnnotation(page, 'gamma', regionC);

    let annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(3);

    // Edit beta's label
    await enterEditMode(page);
    await selectAnnotation(page, regionB);
    expect(await editPanelValue(page)).toBe('beta');
    await setLabel(page, 'beta-v2');
    await clickSave(page);

    // Delete gamma
    await selectAnnotation(page, regionC);
    expect(await editPanelValue(page)).toBe('gamma');
    await clickDelete(page);

    // Verify: alpha unchanged, beta updated, gamma gone
    annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(2);
    const bodies = annotations.map((a: any) => a.body).sort();
    expect(bodies).toEqual(['alpha', 'beta-v2']);
  });

  test('should survive: create → close → reopen → edit → cancel → edit → save → close → reopen → delete', async ({ page }) => {
    // Create
    await enterDrawMode(page);
    await drawAnnotation(page, 'resilient');

    // Close and reopen
    await closeViewer(page);
    await openViewer(page);

    // Edit label but cancel
    await enterEditMode(page);
    await selectAnnotation(page);
    expect(await editPanelValue(page)).toBe('resilient');
    await setLabel(page, 'nope');
    await clickCancel(page);

    // Verify cancel didn't persist
    let annotations = await apiAnnotations(photoId);
    expect(annotations[0].body).toBe('resilient');

    // Edit label and save this time
    await selectAnnotation(page);
    await setLabel(page, 'resilient-v2');
    await clickSave(page);

    annotations = await apiAnnotations(photoId);
    expect(annotations[0].body).toBe('resilient-v2');

    // Close and reopen again
    await closeViewer(page);
    await openViewer(page);

    // Delete
    await enterEditMode(page);
    await selectAnnotation(page);
    expect(await editPanelValue(page)).toBe('resilient-v2');
    await clickDelete(page);

    annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(0);
  });

  test('should handle rapid mode switching without breaking state', async ({ page }) => {
    // Create an annotation
    await enterDrawMode(page);
    await drawAnnotation(page, 'mode-test');

    // Rapidly switch modes
    await enterEditMode(page);
    await enterDrawMode(page);
    await enterEditMode(page);
    await enterDrawMode(page);
    await enterEditMode(page);

    // After all the switching, the annotation should still be selectable
    await selectAnnotation(page);
    expect(await editPanelValue(page)).toBe('mode-test');
    await clickCancel(page);

    // And still persisted
    const annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('mode-test');
  });

  test('should handle draw → cancel → draw → save cycle', async ({ page }) => {
    await enterDrawMode(page);

    // Draw and cancel
    const box = await canvasBox(page);
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 10 });
    await page.mouse.up();
    await waitForEditPanel(page);
    await clickCancel(page);

    // Nothing persisted
    let annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(0);

    // Draw again and save this time
    await drawAnnotation(page, 'second-attempt');

    annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('second-attempt');
  });

  test('should auto-save when clicking away from annotation in edit mode', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'auto-save-me');

    await enterEditMode(page);
    await selectAnnotation(page);
    await setLabel(page, 'auto-saved');

    // Click on empty area (far corner) instead of pressing Save
    const box = await canvasBox(page);
    await page.mouse.click(box.x + box.width * 0.95, box.y + box.height * 0.95);

    // Panel should close (auto-save on deselect)
    await expect(page.locator('[data-testid="osd-edit-body-panel"]')).not.toBeVisible({ timeout: T(5000) });

    const annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('auto-saved');
  });

  test('should handle move + text change + save together', async ({ page }) => {
    const region = { x1: 0.3, y1: 0.3, x2: 0.6, y2: 0.6 };

    await enterDrawMode(page);
    await drawAnnotation(page, 'combo-test', region);

    let annotations = await apiAnnotations(photoId);
    const originalTarget = annotations[0].target;

    // Select, move, change text, save — all in one edit session
    await enterEditMode(page);
    await selectAnnotation(page, region);
    await dragAnnotation(page, region, 0.05, 0.05);
    await setLabel(page, 'combo-updated');
    await clickSave(page);

    annotations = await apiAnnotations(photoId);
    expect(annotations).toHaveLength(1);
    expect(annotations[0].body).toBe('combo-updated');
    expect(annotations[0].target).not.toEqual(originalTarget);
  });

  test('should handle Escape key to cancel edit', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'escape-test');

    await enterEditMode(page);
    await selectAnnotation(page);
    await setLabel(page, 'should-not-persist');
    await page.keyboard.press('Escape');

    await expect(page.locator('[data-testid="osd-edit-body-panel"]')).not.toBeVisible({ timeout: T(5000) });

    const annotations = await apiAnnotations(photoId);
    expect(annotations[0].body).toBe('escape-test');
  });

  test('should handle Enter key to save edit', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'enter-test');

    await enterEditMode(page);
    await selectAnnotation(page);
    await setLabel(page, 'enter-saved');

    // Focus the input and press Enter
    await page.locator('[data-testid="osd-edit-body-input"]').focus();
    await page.keyboard.press('Enter');

    await expect(page.locator('[data-testid="osd-edit-body-panel"]')).not.toBeVisible({ timeout: T(5000) });

    const annotations = await apiAnnotations(photoId);
    expect(annotations[0].body).toBe('enter-saved');
  });

  // ── Label layout (canvas-rendered) ──

  /**
   * Read the resolved label draw commands exposed by the debug hook.
   * Returns an empty array if labels haven't rendered yet.
   */
  async function getLabelCmds(page: Page) {
    return page.evaluate(() => (window as any).__labelDebugCmds ?? []);
  }

  /**
   * Wait until __labelDebugCmds has at least `count` entries.
   * Labels are drawn on rAF after annotations sync, so we poll briefly.
   */
  async function waitForLabels(page: Page, count: number, timeoutMs = 5000) {
    await page.waitForFunction(
      (n) => ((window as any).__labelDebugCmds ?? []).length >= n,
      count,
      { timeout: T(timeoutMs) },
    );
    return getLabelCmds(page);
  }

  test('labels appear for each annotation', async ({ page }) => {
    await enterDrawMode(page);
    await drawAnnotation(page, 'label-A', { x1: 0.2, y1: 0.2, x2: 0.4, y2: 0.4 });
    await drawAnnotation(page, 'label-B', { x1: 0.6, y1: 0.6, x2: 0.8, y2: 0.8 });

    const cmds = await waitForLabels(page, 2);
    expect(cmds).toHaveLength(2);
    const labels = cmds.map((c: any) => c.label).sort();
    expect(labels).toEqual(['label-A', 'label-B']);
  });

  // A label is a slat: a pill of pillW × pillH whose near end sits at
  // (ox, oy), a short leader above its box, rising to the right at `angle`.
  type Slat = { id: string; label: string; cx: number; cy: number; ox: number; oy: number; pillW: number; pillH: number; angle: number; forced?: boolean };

  /** The four corners of a slat, in canvas pixels. */
  function slatCorners(c: Slat) {
    const cos = Math.cos(c.angle);
    const sin = Math.sin(c.angle);
    // along the slat: (cos, -sin); across it, up and to the left: (-sin, -cos)
    return [[0, 0], [c.pillW, 0], [c.pillW, c.pillH], [0, c.pillH]].map(([along, across]) => ({
      x: c.ox + along * cos - across * sin,
      y: c.oy - along * sin - across * cos,
    }));
  }

  /** Whether two slats (all rise at the same angle) cover a common area. */
  function slatsOverlap(a: Slat, b: Slat) {
    const cos = Math.cos(a.angle);
    const sin = Math.sin(a.angle);
    const dx = b.ox - a.ox;
    const dy = b.oy - a.oy;
    const along = dx * cos - dy * sin;
    const across = -dx * sin - dy * cos;
    return along < a.pillW && along + b.pillW > 0 && across < a.pillH && across + b.pillH > 0;
  }

  test('labels of neighbouring annotations do not overlap', async ({ page }) => {
    // Three boxes in a row, close enough that their slats run side by side
    await enterDrawMode(page);
    await drawAnnotation(page, 'L1', { x1: 0.2, y1: 0.4, x2: 0.28, y2: 0.5 });
    await drawAnnotation(page, 'L2', { x1: 0.3, y1: 0.4, x2: 0.38, y2: 0.5 });
    await drawAnnotation(page, 'L3', { x1: 0.4, y1: 0.4, x2: 0.48, y2: 0.5 });

    const cmds: Slat[] = await waitForLabels(page, 3);
    expect(cmds).toHaveLength(3);

    // every label rises from the top of its own box: left to right, like the boxes
    const sorted = [...cmds].sort((a, b) => a.cx - b.cx);
    expect(sorted.map((c) => c.label)).toEqual(['L1', 'L2', 'L3']);

    for (let i = 0; i < cmds.length; i++) {
      for (let j = i + 1; j < cmds.length; j++) {
        expect(slatsOverlap(cmds[i], cmds[j]), `${cmds[i].label} over ${cmds[j].label}`).toBe(false);
      }
    }
  });

  test('labels stay within canvas bounds', async ({ page }) => {
    // Boxes near the corners: a slat rises up and to the right of its box, so
    // the top and the right edge are where it could leave the canvas
    await enterDrawMode(page);
    await drawAnnotation(page, 'TL', { x1: 0.05, y1: 0.15, x2: 0.18, y2: 0.28 });
    await drawAnnotation(page, 'BR', { x1: 0.82, y1: 0.72, x2: 0.95, y2: 0.85 });

    const cmds: Slat[] = await waitForLabels(page, 2);
    expect(cmds).toHaveLength(2);

    // The canvas in CSS pixels, the unit labels are laid out in (its bitmap
    // is devicePixelRatio times larger)
    const dims = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="osd-label-canvas"]') as HTMLCanvasElement | null;
      return c ? { w: c.clientWidth, h: c.clientHeight } : null;
    });
    expect(dims).toBeTruthy();

    for (const cmd of cmds) {
      for (const corner of slatCorners(cmd)) {
        expect(corner.x, `${cmd.label} x`).toBeGreaterThanOrEqual(0);
        expect(corner.y, `${cmd.label} y`).toBeGreaterThanOrEqual(0);
        expect(corner.x, `${cmd.label} x`).toBeLessThanOrEqual(dims!.w);
        expect(corner.y, `${cmd.label} y`).toBeLessThanOrEqual(dims!.h);
      }
    }
  });

  test('labels update after annotation is moved', async ({ page }) => {
    // The label belongs to its box: drawn on the left, it is on the left
    const regionLeft = { x1: 0.05, y1: 0.4, x2: 0.15, y2: 0.6 };
    await enterDrawMode(page);
    const box = await drawAnnotation(page, 'mover', regionLeft);

    let cmds: Slat[] = await waitForLabels(page, 1);
    expect(cmds[0].cx).toBeLessThan(box.width / 2);

    // Move annotation to the right side
    await enterEditMode(page);
    await selectAnnotation(page, regionLeft);
    await dragAnnotation(page, regionLeft, 0.7, 0);
    await clickSave(page);

    // Labels redraw on rAF after saving, so wait for the label to follow.
    await expect.poll(async () => (await getLabelCmds(page))[0]?.cx ?? 0, { timeout: T(5000) }).toBeGreaterThan(box.width / 2);
    cmds = await getLabelCmds(page);
    expect(cmds).toHaveLength(1);
    expect(cmds[0].label).toBe('mover');
  });

  // Where two labels would cover each other only one is drawn. The other is
  // not lost: its box stays, a count says a label is missing, and pointing at
  // the box shows it. A `?` (a box nobody has named yet) waits its turn: it
  // has all the room it needs here, and still is not drawn while a name is
  // missing — nor counted, being no name.
  test('a label with no room shows on hover and is counted', async ({ page }) => {
    await enterDrawMode(page);
    const box = await canvasBox(page);
    // Box B's top sits on the line box A's slat rises along (up and to the
    // right at 45°), so the two labels want the same strip of the photo.
    // In pixels, because 45° on screen is not 45° in canvas fractions.
    const ax = box.width * 0.4;
    const ay = box.height * 0.6;
    const region = (x1: number, y1: number, x2: number, y2: number) => ({
      x1: x1 / box.width, y1: y1 / box.height, x2: x2 / box.width, y2: y2 / box.height,
    });
    const regionA = region(ax - 30, ay, ax + 30, ay + 60);
    const regionB = region(ax + 30, ay - 50, ax + 70, ay - 10);
    await drawAnnotation(page, 'crowded label one', regionA);
    await drawAnnotation(page, 'crowded label two', regionB);
    await drawAnnotation(page, '?', region(box.width * 0.8, box.height * 0.5, box.width * 0.8 + 60, box.height * 0.5 + 60));
    await enterViewMode(page);

    const corner = { x: box.x + 5, y: box.y + box.height - 5 };
    await page.mouse.move(corner.x, corner.y);
    const chip = page.locator('[data-testid="osd-labels-hidden-count"]');
    await expect(chip).toHaveText(/1 of 2 labels shown/, { timeout: T(5000) });
    let cmds: Slat[] = await getLabelCmds(page);
    expect(cmds).toHaveLength(1);
    expect(cmds[0].label).toMatch(/^crowded label/);

    // point at the box that went without
    const hidden = cmds[0].label === 'crowded label one'
      ? { label: 'crowded label two', region: regionB }
      : { label: 'crowded label one', region: regionA };
    await page.mouse.move(
      box.x + box.width * ((hidden.region.x1 + hidden.region.x2) / 2),
      box.y + box.height * ((hidden.region.y1 + hidden.region.y2) / 2),
    );
    await expect.poll(async () => (await getLabelCmds(page)).length, { timeout: T(5000) }).toBe(2);
    cmds = await getLabelCmds(page);
    expect(cmds.filter((c) => c.forced).map((c) => c.label)).toEqual([hidden.label]);
    // the count is about what the layout had room for, not about the pointer
    await expect(chip).toHaveText(/1 of 2 labels shown/);

    await page.mouse.move(corner.x, corner.y);
    await expect.poll(async () => (await getLabelCmds(page)).length, { timeout: T(5000) }).toBe(1);

    // the count is also the way to the rest where there is no pointer to
    // hover with: it lists the missing names, and picking one shows it
    await chip.click();
    const entries = page.locator('[data-testid="osd-hidden-labels-list"] button');
    await expect(entries).toHaveText([hidden.label], { timeout: T(5000) });
    await entries.first().click();
    await expect(page.locator('[data-testid="osd-hidden-labels-menu"]')).toHaveCount(0);
    await expect
      .poll(async () => (await getLabelCmds(page)).map((c: Slat) => c.label), { timeout: T(5000) })
      .toContain(hidden.label);
  });

  // ── View-mode context menu ──

  /** Leave draw/edit mode by switching off whichever toggle is active. */
  async function enterViewMode(page: Page) {
    for (const id of ['osd-annotate-draw', 'osd-annotate-edit']) {
      const btn = page.locator(`[data-testid="${id}"]`);
      if (await btn.evaluate((el) => el.classList.contains('active'))) await btn.click();
    }
  }

  // In view mode the shape IS the affordance: selecting it opens the menu, with
  // no intermediate "..." button to find and click.
  test('clicking an annotation shape opens its context menu directly', async ({ page }) => {
    await drawAnnotation(page, 'Ještěd');
    await enterViewMode(page);
    await clickRegion(page);

    await expect(page.locator('[data-testid="annotation-context-menu"]')).toBeVisible({
      timeout: T(5000),
    });
    await expect(page.locator('[data-testid="annotation-menu-btn"]')).toHaveCount(0);
  });

  // A coordinate segment becomes its own menu entry pointing at the map. It is
  // an <a> so middle/ctrl-click get native open-in-new-tab; the primary click
  // opens externally rather than navigating this tab away from the viewer.
  test('coordinate segment gets a map link menu item', async ({ page }) => {
    await drawAnnotation(page, 'Ještěd | 50.732N, 15.008E');
    await enterViewMode(page);
    await clickRegion(page);

    const coordsItem = page.locator('[data-testid="annotation-menu-coords-1"]');
    await expect(coordsItem).toBeVisible({ timeout: T(5000) });
    await expect(coordsItem).toHaveText(/50\.732N, 15\.008E/);

    const href = await coordsItem.getAttribute('href');
    expect(href).toContain('lat=50.732');
    expect(href).toContain('lon=15.008');
    expect(href).toContain('zoom=16');
  });

  // Bodies without coordinates must not grow a phantom map entry.
  test('plain annotation gets no map link menu item', async ({ page }) => {
    await drawAnnotation(page, 'just a label');
    await enterViewMode(page);
    await clickRegion(page);

    await expect(page.locator('[data-testid="annotation-context-menu"]')).toBeVisible({
      timeout: T(5000),
    });
    await expect(page.locator('[data-testid^="annotation-menu-coords-"]')).toHaveCount(0);
  });

  // ── Rating shortcuts ──

  // The zoom view has no on-screen like/dislike buttons, so '*'/'&' are the
  // only way to rate here and a toast is the only feedback. Pressing the same
  // key twice must toggle off, which only works if the rating state tracks the
  // server response.
  test('should like/dislike with * and & keyboard shortcuts and toast', async ({ page }) => {
    const toast = page.locator('[data-testid="osd-rating-toast"]');

    // '*' likes; '*' again removes the like.
    await page.keyboard.press('*');
    await expect(toast).toHaveText('Liked', { timeout: T(5000) });
    await page.keyboard.press('*');
    await expect(toast).toHaveText('Like removed', { timeout: T(5000) });

    // '&' dislikes; '&' again removes the dislike.
    await page.keyboard.press('&');
    await expect(toast).toHaveText('Disliked', { timeout: T(5000) });
    await page.keyboard.press('&');
    await expect(toast).toHaveText('Dislike removed', { timeout: T(5000) });
  });

  // ── Cleanup ──

  // No afterEach needed — beforeEach calls recreateTestUsers() which
  // resets all state, and logs in fresh each time.
});
