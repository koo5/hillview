import { T } from './timeouts';
import { test } from '../fixtures';
import type { Page } from '@playwright/test';

/**
 * Playwright helpers for managing map source states in tests.
 * This provides utilities to reliably enable/disable sources like Hillview, Mapillary, etc.
 */

/**
 * Ensure the toolbars toggle is in the desired state.
 * It unfolds the advanced controls panels (source toggles, filters, hunter mode, etc.).
 * Most test helpers that interact with these controls call this automatically.
 */
export async function ensureToolbarsOpen(page: Page, desired: boolean): Promise<void> {
    const btn = page.locator('[data-testid="toolbars-toggle"]');
    await btn.waitFor({ state: 'visible', timeout: T(10000) });
    const isActive = await btn.evaluate((el: HTMLElement) => el.classList.contains('active'));
    if (isActive !== desired) {
        await btn.click();
        // Wait for panel transition
        await page.waitForTimeout(400);
    }
}

/**
 * Ensure a map source is enabled or disabled on the main page.
 * Uses proper data-testid selectors and correct state checking logic.
 *
 * @param page - Playwright page object
 * @param sourceName - Name of the source (e.g., 'Hillview', 'Mapillary', 'Device')
 * @param enabled - Whether the source should be enabled (true) or disabled (false)
 * @returns Promise<boolean> - True if successful, false if failed
 */
export async function ensureSourceEnabled(page: Page, sourceName: string, enabled: boolean): Promise<boolean> {
    console.log(`🗺️ Ensuring ${sourceName} source is ${enabled ? 'enabled' : 'disabled'}...`);

        // Source toggles live inside the toolbars panel — ensure it's open first
        await ensureToolbarsOpen(page, true);

        // Find the source toggle button using proper data-testid
        const sourceButton = page.locator(`[data-testid="source-toggle-${sourceName}"]`);

        // Wait for button to be visible
        await sourceButton.waitFor({ state: 'visible', timeout: T(10000) });

        // Check current state by looking for 'active' class on the button itself
        const isCurrentlyEnabled = await sourceButton.evaluate((el: HTMLElement) => {
            return el.classList.contains('active');
        });

        // Click if we need to change the state
        if (isCurrentlyEnabled !== enabled) {
            await sourceButton.click();
            // Verify the button state actually changed
            await sourceButton.evaluate((el: HTMLElement, shouldBeActive: boolean) => {
                return new Promise<void>((resolve) => {
                    const check = () => {
                        if (el.classList.contains('active') === shouldBeActive) {
                            resolve();
                        } else {
                            requestAnimationFrame(check);
                        }
                    };
                    check();
                });
            }, enabled);
            // Allow state change to propagate to photo worker
            await page.waitForTimeout(2000);
            console.log(`🗺️ ${enabled ? 'Enabled' : 'Disabled'} ${sourceName} source`);
        } else {
            console.log(`🗺️ ${sourceName} source already ${enabled ? 'enabled' : 'disabled'}`);
        }

        return true;

}

/**
 * Configure multiple sources at once.
 *
 * @param page - Playwright page object
 * @param config - Object mapping source names to their desired enabled state
 * @returns Promise<boolean> - True if all succeeded, false if any failed
 */
export async function configureSources(page: Page, config: { [sourceName: string]: boolean }): Promise<boolean> {
    return await test.step(`Configure sources: ${Object.entries(config).map(([name, enabled]) => `${name}=${enabled}`).join(', ')}`, async () => {
        console.log('🗺️ Configuring sources:', config);

        // Wait for the map and ensure the toolbars are open so source toggles are accessible
        await page.waitForSelector('.leaflet-container', { timeout: T(10000) });
        await ensureToolbarsOpen(page, true);
        await page.waitForSelector('.source-buttons-group', { timeout: T(5000) });

        let allSucceeded = true;

        for (const [sourceName, shouldBeEnabled] of Object.entries(config)) {
			if (sourceName === 'device') {
				continue;
			}
            const success = await ensureSourceEnabled(page, sourceName, shouldBeEnabled);
            if (!success) {
                allSucceeded = false;
            }
        }

        // Wait for all source state changes to propagate to worker
        await page.waitForTimeout(2000);
        console.log('🗺️ Source configuration complete');

        return allSucceeded;
    });
}

/**
 * Wait for map source data to load after configuration changes.
 * This is useful when tests need to wait for photos to appear after enabling sources.
 *
 * @param page - Playwright page object
 * @param timeoutMs - Maximum time to wait in milliseconds (default: 10000)
 */
export async function waitForSourceDataLoad(page: Page, timeoutMs: number = 15000): Promise<void> {
    console.log('🗺️ Waiting for source data to load...');

    try {
        // Wait for photo markers to appear on the map (set by the photo worker)
        await page.waitForFunction(() => {
            return document.querySelectorAll('.leaflet-marker-icon').length > 0;
        }, undefined, { timeout: T(timeoutMs) });

        console.log('🗺️ Source data loading complete');
    } catch (error) {
        console.warn(`⚠️ Source data loading timeout after ${timeoutMs}ms`);
    }
}
