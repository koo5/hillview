/**
 * Runs `check` at once, then every `intervalMs` while the page is visible, and
 * again when the user comes back to it. For background refreshes such as the
 * menu badges.
 *
 * Never runs two checks at a time: a tick that comes while one is still waiting
 * is dropped. Checks used to pile up behind a stuck token refresh in a tab left
 * in the background and all go out together once it cleared. It also makes one
 * check of the `visibilitychange` + `focus` pair a returning tab fires.
 *
 * `start` and `stop` may be called repeatedly. `check` must bound its own
 * request (`timeoutMs` in http.ts); a check that never settles stops the poller
 * until the next `start`.
 */
export function createVisiblePoller(check: () => Promise<void>, intervalMs: number) {
	let timer: ReturnType<typeof setInterval> | null = null;
	// The check now running. Forgotten on stop, so that a new session's first
	// check does not wait for the previous session's.
	let running: object | null = null;

	async function run(): Promise<void> {
		if (running || document.visibilityState === 'hidden') return;
		const mine = {};
		running = mine;
		try {
			await check();
		} catch {
			// a failed check is not an error here: the next one tries again
		} finally {
			if (running === mine) running = null;
		}
	}

	const onWake = () => void run();

	function start(): void {
		if (timer) return;
		timer = setInterval(onWake, intervalMs);
		window.addEventListener('focus', onWake);
		document.addEventListener('visibilitychange', onWake);
		void run();
	}

	function stop(): void {
		if (!timer) return;
		clearInterval(timer);
		timer = null;
		running = null;
		window.removeEventListener('focus', onWake);
		document.removeEventListener('visibilitychange', onWake);
	}

	return { start, stop };
}
