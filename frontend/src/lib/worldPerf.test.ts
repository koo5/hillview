import { describe, expect, it } from 'vitest';
import type { ScenePerf } from '$world/framePerf';
import { PERF_INTERVAL_MS, PERF_PER_PAGE, perfData, perfReporter } from './worldPerf';

const burst: ScenePerf = {
	frames: 40, ms: 900, gapP50: 17, gapP95: 60, gapMax: 140, cpuP50: 5, cpuP95: 12, cpuMax: 30, longTasks: null,
	longTaskMs: null, calls: 300, triangles: 1_200_000, points: 2_000_000, layers: 'bare+ortho+names',
	quality: 'move0.75+no-aa+names-at-rest+terrain3-coarser-moving+photo1+clear-buildings', dpr: 2,
	width: 1600, height: 900, software: true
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
		const report = perfReporter((event) => sent.push(event), () => t);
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
});
