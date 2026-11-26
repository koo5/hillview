import { releaseTestLock } from './testLock';
import { restoreLiveMapillary } from './mapillaryMocks';

async function globalTeardown() {
  // Before the lock goes: the next holder resets the mock itself, but a
  // person browsing the dev stack afterwards should get real Mapillary back.
  await restoreLiveMapillary();
  releaseTestLock();
}

export default globalTeardown;
