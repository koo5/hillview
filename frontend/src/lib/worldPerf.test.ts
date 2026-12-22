import { describe, expect, it } from 'vitest';
import type { ScenePerf } from '$world/framePerf';
import { PERF_INTERVAL_MS, PERF_PER_PAGE, perfData, perfReporter } from './worldPerf';

const burst: ScenePerf = {
	frames: 40, ms: 900, gapP50: 17, gapP95: 60, gapMax: 140, cpuP50: 5, cpuP95: 12, cpuMax: 30, longTasks: null, namesP50: 2, namesP95: 4, namesChecks: 1, checkCpuP50: 9,
	longTaskMs: null, calls: 300, triangles: 1_200_000, points: 2_000_000, layers: 'bare+ortho+names',
	quality: 'move0.75+no-aa+names-at-rest+terrain3-coarser-moving+photo1+clear-buildings', dpr: 2,
	viewport: '1600x900', width: 1600, height: 900, software: true, bench: null, settleMs: null, atlas: null, at: null
};

describe('world3dPerf', () => {
	it('sends what the browser said, leaving out what it did not', () => {
		const data = perfData(burst);
		expect(data).not.toHaveProperty('longTasks');
		expect(data).not.toHaveProperty('longTaskMs');
		expect(data).toMatchObject({ frames: 40, gapP95: 60, layers: 'bare+ortho+names', software: true });
		expect(perfData({ ...burst, longTasks: 2, longTaskMs: 180, software: null })).toMatchObject({ longTasks: 2 });
		expect(perfData({ ...burst, software: null })).not.toHaveProperty('software');
	});

	it('sends one a minute at most, and only so many a page', () => {
		const sent: string[] = [];
		let t = 0;
		const report = perfReporter((event) => { sent.push(event); return true; }, () => t);
		report(burst);
		t += PERF_INTERVAL_MS - 1;
		report(burst);
		expect(sent).toEqual(['world3dPerf']);
		for (let i = 0; i < PERF_PER_PAGE + 3; i++) {
			t += PERF_INTERVAL_MS;
			report(burst);
		}
		expect(sent.length).toBe(PERF_PER_PAGE);
	});

	it('a perf test sends every move, unthrottled, as world3dBench, its tag with it; the page\'s own count untouched', () => {
		const sent: { event: string; bench: unknown }[] = [];
		const report = perfReporter((event, data) => { sent.push({ event, bench: data.bench }); return true; }, () => 0);
		for (let i = 0; i < PERF_PER_PAGE + 3; i++) report({ ...burst, bench: `r|defaults|move${i}` });
		expect(sent.length).toBe(PERF_PER_PAGE + 3);
		expect(sent.every((s) => s.event === 'world3dBench')).toBe(true);
		expect(sent[0].bench).toBe('r|defaults|move0');
		report(burst);
		expect(sent.at(-1)!.event).toBe('world3dPerf');
	});

	it('a perf test is told when its result could not be sent', () => {
		expect(perfReporter(() => false)({ ...burst, bench: 'r|defaults|turn' })).toBe(false);
		expect(perfReporter(() => true)({ ...burst, bench: 'r|defaults|turn' })).toBe(true);
	});
});
