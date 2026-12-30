import { describe, expect, it } from 'vitest';
import { isDuplicateMapPhotoUrl } from './seo';

const dup = (path: string) => isDuplicateMapPhotoUrl(new URL(path, 'https://hillview.cz'));

describe('isDuplicateMapPhotoUrl', () => {
	it('is true for a map URL naming a photo', () => {
		expect(dup('/?photo=hillview-1')).toBe(true);
		expect(dup('/?lat=50&lon=14&zoom=20&bearing=1&photo=hillview-1&activity=view')).toBe(true);
	});

	it('is false for a zoomed-in view of a photo', () => {
		expect(dup('/?photo=hillview-1&x1=0.1&y1=0.1&x2=0.2&y2=0.2')).toBe(false);
	});

	it('is false for the home page and plain map positions', () => {
		expect(dup('/')).toBe(false);
		expect(dup('/?lat=50&lon=14&zoom=16')).toBe(false);
		expect(dup('/?photo=')).toBe(false);
	});
});
