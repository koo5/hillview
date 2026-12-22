/**
 * The 3D world's frame cost, as viewers' devices see it (recon ea31): each burst of moving frames the scene summarizes
 * (WorldScene's onperf) goes to Umami as `world3dPerf`, a few per visit at most. It carries no GPU name, only whether
 * the frame is drawn in software.
 */
import { track } from '$lib/analytics';
import type { ScenePerf } from '$world/framePerf';

/** at most one report a minute, five a page load: enough to see a device's sluggishness, not a stream */
export const PERF_INTERVAL_MS = 60_000;
export const PERF_PER_PAGE = 5;

type Data = Record<string, string | number | boolean>;

/** the event's data: Umami keeps strings, numbers and booleans; what the browser did not say is left out */
export function perfData(p: ScenePerf): Data {
	const data: Data = {};
	for (const [k, v] of Object.entries(p)) if (v !== null) data[k] = v;
	return data;
}

/** the scene's onperf for this page: sends a burst unless one went out less than PERF_INTERVAL_MS ago or the page has
 * sent PERF_PER_PAGE already. A perf test's bursts (ScenePerf.bench) go each as `world3dBench`: the viewer asked for
 * that run, and every move of it is the measurement; false tells the scene that one could not be sent */
export function perfReporter(send: (event: string, data: Data) => boolean = track, now: () => number = Date.now):
	(p: ScenePerf) => boolean | void {
	let sent = 0;
	let last = -Infinity;
	return (p) => {
		if (p.bench !== null) {
			return send('world3dBench', perfData(p));
		}
		const t = now();
		if (sent >= PERF_PER_PAGE || t - last < PERF_INTERVAL_MS) return;
		sent++;
		last = t;
		send('world3dPerf', perfData(p));
	};
}
