import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVisiblePoller } from './visiblePoller';

const INTERVAL = 60_000;
let visibility: DocumentVisibilityState;
let finish: Array<() => void>;
let check: ReturnType<typeof vi.fn<() => Promise<void>>>;
let poller: ReturnType<typeof createVisiblePoller>;

function setVisibility(state: DocumentVisibilityState) {
	visibility = state;
	document.dispatchEvent(new Event('visibilitychange'));
}

/** Let the oldest unfinished check complete. */
async function finishCheck() {
	finish.shift()!();
	await vi.advanceTimersByTimeAsync(0);
}

describe('createVisiblePoller', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
		visibility = 'visible';
		vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
		finish = [];
		check = vi.fn(() => new Promise<void>((resolve) => finish.push(resolve)));
		poller = createVisiblePoller(check, INTERVAL);
	});

	afterEach(() => {
		poller.stop();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('checks at once and then on every interval', async () => {
		poller.start();
		poller.start();
		expect(check).toHaveBeenCalledTimes(1);
		await finishCheck();
		await vi.advanceTimersByTimeAsync(INTERVAL);
		expect(check).toHaveBeenCalledTimes(2);
	});

	it('does not pile up checks behind one that is stuck', async () => {
		poller.start();
		await vi.advanceTimersByTimeAsync(10 * INTERVAL);
		expect(check).toHaveBeenCalledTimes(1);
		await finishCheck();
		expect(check).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(INTERVAL);
		expect(check).toHaveBeenCalledTimes(2);
	});

	it('is quiet while hidden and checks once on return', async () => {
		poller.start();
		await finishCheck();
		setVisibility('hidden');
		await vi.advanceTimersByTimeAsync(10 * INTERVAL);
		expect(check).toHaveBeenCalledTimes(1);
		setVisibility('visible');
		window.dispatchEvent(new Event('focus'));
		expect(check).toHaveBeenCalledTimes(2);
	});

	it('goes on after a check that failed', async () => {
		check.mockRejectedValueOnce(new Error('offline'));
		poller.start();
		await vi.advanceTimersByTimeAsync(INTERVAL);
		expect(check).toHaveBeenCalledTimes(2);
	});

	it('stops, and a restart does not wait for the old check', async () => {
		poller.start();
		poller.stop();
		await vi.advanceTimersByTimeAsync(INTERVAL);
		window.dispatchEvent(new Event('focus'));
		expect(check).toHaveBeenCalledTimes(1);
		poller.start();
		expect(check).toHaveBeenCalledTimes(2);
		// the old check finishing does not free the slot of the new one
		await finishCheck();
		await vi.advanceTimersByTimeAsync(INTERVAL);
		expect(check).toHaveBeenCalledTimes(2);
	});
});
