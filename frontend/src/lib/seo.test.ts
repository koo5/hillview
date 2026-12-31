import { describe, expect, it } from 'vitest';
import { isMapPhotoUrl } from './seo';

const isPhoto = (path: string) => isMapPhotoUrl(new URL(path, 'https://hillview.cz'));

describe('isMapPhotoUrl', () => {
	it('is true for a map URL naming a photo', () => {
		expect(isPhoto('/?photo=hillview-1')).toBe(true);
		expect(isPhoto('/?lat=50&lon=14&zoom=20&bearing=1&photo=hillview-1&activity=view')).toBe(true);
	});

	it('is true for a zoomed-in view of a photo', () => {
		expect(isPhoto('/?photo=hillview-1&x1=0.1&y1=0.1&x2=0.2&y2=0.2')).toBe(true);
	});

	it('is false for the home page and plain map positions', () => {
		expect(isPhoto('/')).toBe(false);
		expect(isPhoto('/?lat=50&lon=14&zoom=16')).toBe(false);
		expect(isPhoto('/?photo=')).toBe(false);
	});
});
