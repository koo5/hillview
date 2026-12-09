/**
 * Shared utilities for managing test users across Playwright tests
 */

import { request } from '@playwright/test';
import { T } from './timeouts';
import { BACKEND_URL } from './adminAuth';

export interface TestUserCredentials {
  test: string;
  admin: string;
  testuser: string;
  moderator: string;
}

// Removed global cache - each test should be independent

export interface TestUserSetupResult {
  passwords: TestUserCredentials;
  users_created: string[];
  users_deleted: number;
}

/**
 * POST a debug wipe endpoint with NO client timeout. On a full database the wipe
 * legitimately takes minutes, and a client that gives up disconnects, which makes the
 * backend cancel the handler and roll the wipe back, so the next attempt starts from
 * zero. Node's fetch can't do this: undici aborts after 5 min without response
 * headers, and only its own Agent (a separate package) lifts that. Playwright's
 * request context takes `timeout: 0`. A call made inside a test is still bounded by
 * the per-test timeout. That's fine because globalSetup does the big wipe, outside
 * any test.
 */
async function postWithoutTimeout(url: string) {
  const ctx = await request.newContext();
  try {
    const response = await ctx.post(url, { timeout: 0 });
    return { ok: response.ok(), status: response.status(), statusText: response.statusText(), text: await response.text() };
  } finally {
    await ctx.dispose();
  }
}

/**
 * Clear the entire database - use with caution!
 */
export async function clearDatabase(): Promise<void> {
  const response = await postWithoutTimeout(`${BACKEND_URL}/api/debug/clear-database`);

  if (!response.ok) {
    throw new Error(`Failed to clear database: ${response.status} ${response.statusText} ${response.text}`);
  }
}

/**
 * Create test users and return their credentials
 * Should be called after clearDatabase() for clean state
 */
export async function recreateTestUsers(): Promise<TestUserSetupResult> {
  const response = await postWithoutTimeout(`${BACKEND_URL}/api/debug/recreate-test-users`);

  if (!response.ok) {
    throw new Error(`Failed to create test users: ${response.status} ${response.statusText} ${response.text}`);
  }

  const result = JSON.parse(response.text);

  if (result.detail) {
    // Handle error responses
    throw new Error(`API error: ${result.detail}`);
  }

  const passwords = result.details?.user_passwords;
  if (!passwords?.test) {
    throw new Error(`Test user password not found in API response: ${JSON.stringify(result)}`);
  }

  return {
    passwords,
    users_created: result.details?.created_users || [],
    users_deleted: result.details?.users_deleted || 0
  };
}

/**
 * Clear database only - for global setup
 * Individual tests should call recreateTestUsers() as needed
 */
export async function setupCleanTestEnvironment(): Promise<void> {
  await clearDatabase();
}

/**
 * Login as any user by username and password.
 */
export async function loginAs(page: any, username: string, password: string) {
  await page.goto('/login');

  // Wait for the app's JS bundle to finish loading before interacting. On WebKit
  // (prod build, code-split chunks) the submit handler may not be wired until the
  // bundle settles, so clicking too early silently no-ops and login never
  // navigates. networkidle is reliable here — the login page is simple (no map,
  // no SSE stream), so it settles quickly and doesn't hang like the map pages do.
  await page.waitForLoadState('networkidle');

  // networkidle can resolve before the DOM is painted on WebKit, so also wait for
  // the form itself with an actionable timeout.
  await page.getByTestId('login-username-input').waitFor({ state: 'visible', timeout: T(15000) });

  await page.getByTestId('login-username-input').fill(username);
  await page.getByTestId('login-password-input').fill(password);
  await page.getByTestId('login-submit-button').click();

  // Wait for successful login redirect
  await page.waitForURL('/', { timeout: T(15000) });

  // …and then for the map to actually mount. The URL turns into '/' the moment the
  // app calls myGoto, while the map is only just starting its dynamic import, so
  // returning here hands back a page mid-import. Every caller whose next line is a
  // goto elsewhere then tears that import down, and on WebKit the wreckage shows up
  // as an "Unable to preload CSS" uncaught error followed ~3s later by
  // `page.goto: WebKit encountered an internal error` — the signature behind all 7
  // failures of the 2026-09-05 run, in 7 different specs, each on its first
  // navigation after logging in.
  //
  // Correlation is 7 of 7 traces; the mechanism is NOT proven — 24 synthetic
  // attempts (plain, with the chunks delayed to widen the window, and with tracing
  // on) reproduced it zero times, so something about a long-running suite is part of
  // it. This wait removes the tear-down entirely and costs ~240ms on WebKit, ~95ms
  // on chromium, which is worth it either way: no caller wants a half-loaded page.
  await page.locator('.leaflet-container').waitFor({ state: 'attached', timeout: T(15000) });
}

/**
 * Login as test user with provided credentials
 */
export async function loginAsTestUser(page: any, password: string) {
  await loginAs(page, 'test', password);
}

/**
 * Logout the current user via the navigation menu.
 */
export async function logoutUser(page: any) {
  await page.getByLabel('Toggle menu').click();
  await page.locator('button:has-text("Logout")').click();
  await page.waitForURL('/login', { timeout: T(15000) });
}
