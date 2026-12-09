/**
 * Shared utilities for mocking Mapillary data across Playwright tests
 */
import { BACKEND_URL } from './adminAuth';
import { clearDatabase } from './testUsers';

export interface MockMapillaryPhoto {
  id: string;
  geometry: {
    type: "Point";
    coordinates: [number, number];
  };
  compass_angle: number;
  computed_compass_angle: number;
  computed_rotation: number;
  computed_altitude?: number;
  captured_at: string;
  is_pano: boolean;
  thumb_1024_url: string;
  creator: {
    username: string;
    id: string;
  };
  sequence_id?: string;
  organization_id?: string;
}

export interface MockMapillaryData {
  data: MockMapillaryPhoto[];
}

/**
 * Create mock Mapillary data with photos distributed around a center point
 */
export function createMockMapillaryData(
  centerLat = 50.0755,
  centerLng = 14.4378,
  photoCount = 15
): MockMapillaryData {
  const baseLatitude = centerLat;
  const baseLongitude = centerLng;
  const photos: MockMapillaryPhoto[] = [];

  for (let i = 1; i <= photoCount; i++) {
    // Distribute photos very close to center to ensure they're within bbox
    const angle = (i * 24) % 360; // Distribute in a circle
    const distance = 0.0001 * ((i % 3) + 1); // Very small distances (0.0001, 0.0002, 0.0003 degrees)
    const latOffset = distance * Math.sin(angle * Math.PI / 180);
    const lngOffset = distance * Math.cos(angle * Math.PI / 180);

    photos.push({
      id: `mock_mapillary_${i.toString().padStart(3, '0')}`,
      geometry: {
        type: "Point",
        coordinates: [baseLongitude + lngOffset, baseLatitude + latOffset]
      },
      compass_angle: (i * 24) % 360, // Vary angles
      computed_compass_angle: (i * 24) % 360,
      computed_rotation: 0.0,
      computed_altitude: 200.0 + (i * 10),
      captured_at: `2024-01-15T${String(10 + (i % 12)).padStart(2, '0')}:30:00Z`,
      is_pano: false,
      thumb_1024_url: `https://mock.mapillary.com/thumb${i.toString().padStart(3, '0')}.jpg`,
      creator: {
        username: `mock_creator_${((i - 1) % 3) + 1}`,
        id: `mock_creator_${((i - 1) % 3) + 1}`
      },
      sequence_id: `mock_sequence_${Math.floor((i - 1) / 5) + 1}`, // Group into sequences of 5
      organization_id: "mock_org_001"
    });
  }

  return { data: photos };
}

/**
 * Set mock Mapillary data via backend debug endpoint
 */
export async function setMockMapillaryData(page: any, mockData: MockMapillaryData) {
  const response = await page.request.post(`${BACKEND_URL}/api/debug/mock-mapillary`, {
    data: mockData
  });

  if (response.status() !== 200) {
    throw new Error(`Failed to set mock data: ${response.status()}`);
  }

  const result = await response.json();
  console.log(`✓ Set mock Mapillary data: ${result.details.photos_count} photos`);
  return result;
}

/**
 * The state every test starts from (the `page` fixture calls this): mock ON
 * with zero photos, and the Mapillary cache emptied. Enabling the Mapillary
 * source then streams nothing, never real photos.
 *
 * "Mock off" is not a clean slate. DELETE /api/debug/mock-mapillary means
 * "use the real API", so a test that cleared the mock used to load whatever
 * real Mapillary had at its view, and the next spec inherited that. Tests
 * that want photos seed on top of this with setupMockMapillaryData.
 *
 * The cache matters as much as the mock: the stream reads
 * mapillary_photo_cache before the mock, so real photos cached while
 * someone browsed the dev stack would still come through.
 */
export async function resetMockMapillary() {
  const mock = await fetch(`${BACKEND_URL}/api/debug/mock-mapillary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [] })
  });
  if (!mock.ok) throw new Error(`Failed to reset the Mapillary mock: ${mock.status}`);

  const cache = await fetch(`${BACKEND_URL}/api/mapillary/debug/cache`, { method: 'DELETE' });
  if (!cache.ok) throw new Error(`Failed to clear the Mapillary cache: ${cache.status}`);
}

export interface MockMapillaryStatus {
  active: boolean;
  photos_count: number;
  live_calls: number;
}

/** Whether a mock is active, and the backend's running count of real API calls (it only goes up). */
export async function mockMapillaryStatus(): Promise<MockMapillaryStatus> {
  const response = await fetch(`${BACKEND_URL}/api/debug/mock-mapillary`);
  if (!response.ok) throw new Error(`Failed to read the Mapillary mock status: ${response.status}`);
  return response.json();
}

/**
 * Switch the backend back to the real Mapillary API. Only globalTeardown calls
 * this, so the dev stack serves real photos again for manual browsing after a
 * run. Not for tests: see resetMockMapillary.
 */
export async function restoreLiveMapillary() {
  try {
    const response = await fetch(`${BACKEND_URL}/api/debug/mock-mapillary`, { method: 'DELETE' });
    console.log(response.ok ? '✓ Mapillary back on the real API' : `⚠ Could not restore live Mapillary: ${response.status}`);
  } catch (e) {
    console.log('⚠ Could not restore live Mapillary:', (e as Error).message);
  }
}

/**
 * Complete setup: set mock data, clear database cache, reload page
 * Use this for tests that need fresh Mapillary data
 */
export async function setupMockMapillaryData(page: any, mockData: MockMapillaryData) {
  // Clear database/cache first to remove any cached data (prevents cache+live duplication)
  // Must happen before setting mock data, since clear-database wipes PICS_DIR including mock images
  // clearDatabase throws on failure: a test must not carry on against a half-wiped DB.
  await clearDatabase();
  console.log('✓ Cleared database/cache');

  // Set mock data (generates mock images in PICS_DIR/mapillary-mock/)
  await setMockMapillaryData(page, mockData);

  // Reload page so frontend fetches the new mocked data. reload() already awaits
  // the 'load' event; callers then wait for concrete markers/elements, so no
  // networkidle wait is needed here (and it stalls under the dev server).
  await page.reload();
}

/**
 * Quick setup with default Prague data for most tests
 */
export async function setupDefaultMockMapillaryData(page: any) {
  const mockData = createMockMapillaryData();
  await setupMockMapillaryData(page, mockData);
  return mockData;
}