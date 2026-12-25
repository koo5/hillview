import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { panZoom } from './panZoom';

describe('panZoom action', () => {
	let node: HTMLDivElement;
	let lastState: { scale: number; translateX: number; translateY: number };
	let zoomChanges: boolean[];

	function createAction(overrides = {}) {
		const defaults = {
			onUpdate: (state: any) => { lastState = state; },
			onZoomChange: (isZoomed: boolean) => { zoomChanges.push(isZoomed); },
			initialScale: 1,
			minScale: 0.5,
			maxScale: 5,
			imageWidth: 800,
			imageHeight: 600,
			containerWidth: 400,
			containerHeight: 300,
		};
		return panZoom(node, { ...defaults, ...overrides });
	}

	beforeEach(() => {
		node = document.createElement('div');
		node.getBoundingClientRect = () => ({
			x: 30, y: 40, width: 400, height: 300,
			top: 40, left: 30, right: 430, bottom: 340,
			toJSON: () => {},
		});
		document.body.appendChild(node);
		lastState = { scale: 1, translateX: 0, translateY: 0 };
		zoomChanges = [];
	});

	afterEach(() => {
		document.body.removeChild(node);
	});

	describe('initialization', () => {
		it('calls onUpdate on init with scale 1', () => {
			const action = createAction();
			expect(lastState.scale).toBe(1);
			action.destroy();
		});

		it('does not call onUpdate on init in embedded mode', () => {
			const spy = vi.fn();
			const action = createAction({ isEmbedded: true, onUpdate: spy });
			expect(spy).not.toHaveBeenCalled();
			action.destroy();
		});
	});

	describe('wheel zoom', () => {
		it('zooms in on wheel up', () => {
			const action = createAction();
			const initialScale = lastState.scale;
			node.dispatchEvent(new WheelEvent('wheel', {
				deltaY: -100, clientX: 200, clientY: 150, bubbles: true,
			}));
			expect(lastState.scale).toBeGreaterThan(initialScale);
			action.destroy();
		});

		it('zooms out on wheel down', () => {
			const action = createAction();
			// First zoom in so we can zoom out
			node.dispatchEvent(new WheelEvent('wheel', {
				deltaY: -100, clientX: 200, clientY: 150, bubbles: true,
			}));
			const zoomedScale = lastState.scale;
			node.dispatchEvent(new WheelEvent('wheel', {
				deltaY: 100, clientX: 200, clientY: 150, bubbles: true,
			}));
			expect(lastState.scale).toBeLessThan(zoomedScale);
			action.destroy();
		});

		it('respects maxScale', () => {
			const action = createAction({ maxScale: 2 });
			// Many zoom-in events
			for (let i = 0; i < 50; i++) {
				node.dispatchEvent(new WheelEvent('wheel', {
					deltaY: -100, clientX: 200, clientY: 150, bubbles: true,
				}));
			}
			expect(lastState.scale).toBeLessThanOrEqual(2);
			action.destroy();
		});

		it('respects minScale', () => {
			const action = createAction({ minScale: 0.5 });
			for (let i = 0; i < 50; i++) {
				node.dispatchEvent(new WheelEvent('wheel', {
					deltaY: 100, clientX: 200, clientY: 150, bubbles: true,
				}));
			}
			expect(lastState.scale).toBeGreaterThanOrEqual(0.5);
			action.destroy();
		});
	});

	describe('zoom change callback', () => {
		it('fires onZoomChange(true) when zooming past 1.01', () => {
			const action = createAction();
			// Zoom in
			for (let i = 0; i < 5; i++) {
				node.dispatchEvent(new WheelEvent('wheel', {
					deltaY: -100, clientX: 200, clientY: 150, bubbles: true,
				}));
			}
			expect(zoomChanges).toContain(true);
			action.destroy();
		});

		it('fires onZoomChange(false) when zooming back to ~1', () => {
			const action = createAction();
			// Zoom in
			for (let i = 0; i < 3; i++) {
				node.dispatchEvent(new WheelEvent('wheel', {
					deltaY: -100, clientX: 200, clientY: 150, bubbles: true,
				}));
			}
			// Zoom back out
			for (let i = 0; i < 30; i++) {
				node.dispatchEvent(new WheelEvent('wheel', {
					deltaY: 100, clientX: 200, clientY: 150, bubbles: true,
				}));
			}
			expect(zoomChanges).toContain(false);
			action.destroy();
		});
	});

	describe('reset', () => {
		it('resets to scale 1 and translate 0,0', () => {
			const action = createAction();
			// Zoom in
			node.dispatchEvent(new WheelEvent('wheel', {
				deltaY: -100, clientX: 200, clientY: 150, bubbles: true,
			}));
			expect(lastState.scale).not.toBe(1);
			action.reset();
			expect(lastState.scale).toBe(1);
			expect(lastState.translateX).toBe(0);
			expect(lastState.translateY).toBe(0);
			action.destroy();
		});
	});

	describe('embedded mode', () => {
		it('snaps back to 1x on wheel when scale drops below 1.01', () => {
			const action = createAction({ isEmbedded: true });
			// Zoom out — should snap back to 1
			node.dispatchEvent(new WheelEvent('wheel', {
				deltaY: 100, clientX: 200, clientY: 150, bubbles: true,
			}));
			expect(lastState.scale).toBe(1);
			expect(lastState.translateX).toBe(0);
			expect(lastState.translateY).toBe(0);
			action.destroy();
		});
	});

	describe('desktop pinch promotion', () => {
		function wheel(deltaY: number, ctrlKey = true) {
			// happy-dom's WheelEvent omits the inherited MouseEvent fields.
			const event = Object.assign(
				new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }),
				{ ctrlKey, clientX: 230, clientY: 190 },
			);
			node.dispatchEvent(event);
			return event;
		}

		function gesture(type: string, scale: number) {
			const event = Object.assign(new MouseEvent(type, {
				clientX: 200, clientY: 150, bubbles: true, cancelable: true,
			}), { scale });
			node.dispatchEvent(event);
			return event;
		}

		function withFakeTimers(run: () => void) {
			return () => {
				vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
				try {
					run();
				} finally {
					vi.useRealTimers();
				}
			};
		}

		it('previews Ctrl+wheel around the cursor and promotes once after the last update', withFakeTimers(() => {
			const onPinchEnd = vi.fn();
			const action = createAction({ isEmbedded: true, onPinchEnd });
			expect(wheel(-10).defaultPrevented).toBe(true);
			vi.advanceTimersByTime(100);
			wheel(-10);
			expect(lastState.scale).toBeCloseTo(Math.exp(0.2));
			expect(lastState.translateX).toBeCloseTo(200 * (1 - lastState.scale));
			vi.advanceTimersByTime(100);
			expect(onPinchEnd).not.toHaveBeenCalled();
			vi.runAllTimers();
			expect(onPinchEnd).toHaveBeenCalledTimes(1);
			action.destroy();
		}));

		it('snaps back when a Ctrl+wheel pinch returns to its starting scale', withFakeTimers(() => {
			const onPinchEnd = vi.fn();
			const action = createAction({ isEmbedded: true, onPinchEnd });
			wheel(-20);
			wheel(20);
			vi.runAllTimers();
			expect(lastState).toEqual({ scale: 1, translateX: 0, translateY: 0 });
			expect(onPinchEnd).not.toHaveBeenCalled();
			action.destroy();
		}));

		it('zooms inline on an ordinary wheel and promotes once it goes quiet', withFakeTimers(() => {
			const onPinchEnd = vi.fn();
			const action = createAction({ isEmbedded: true, onPinchEnd });
			expect(wheel(-100, false).defaultPrevented).toBe(true);
			expect(lastState.scale).toBeCloseTo(1.2);
			vi.advanceTimersByTime(100);
			wheel(-100, false);
			expect(lastState.scale).toBeCloseTo(1.44);
			vi.advanceTimersByTime(100);
			expect(onPinchEnd).not.toHaveBeenCalled();
			vi.runAllTimers();
			expect(onPinchEnd).toHaveBeenCalledTimes(1);
			action.destroy();
		}));

		it('keeps an ordinary wheel zoom inline where nothing takes a pinch', withFakeTimers(() => {
			const action = createAction({ isEmbedded: true });
			wheel(-100, false);
			vi.runAllTimers();
			expect(lastState.scale).toBeGreaterThan(1);
			action.destroy();
		}));

		it('snaps back when an ordinary wheel zooms out below the starting scale', withFakeTimers(() => {
			const onPinchEnd = vi.fn();
			const action = createAction({ isEmbedded: true, onPinchEnd });
			wheel(100, false);
			vi.runAllTimers();
			expect(lastState).toEqual({ scale: 1, translateX: 0, translateY: 0 });
			expect(onPinchEnd).not.toHaveBeenCalled();
			action.destroy();
		}));

		it('cancels a pending pinch when the photo leaves the front slot', withFakeTimers(() => {
			const onPinchEnd = vi.fn();
			const action = createAction({ isEmbedded: true, onPinchEnd });
			wheel(-20);
			action.update({ isEmbedded: true, onUpdate: vi.fn() });
			expect(wheel(-20).defaultPrevented).toBe(false);
			vi.runAllTimers();
			expect(lastState.scale).toBe(1);
			expect(onPinchEnd).not.toHaveBeenCalled();
			action.destroy();
		}));

		it('cancels a pending pinch on destroy', withFakeTimers(() => {
			const onPinchEnd = vi.fn();
			const action = createAction({ isEmbedded: true, onPinchEnd });
			wheel(-20);
			action.destroy();
			vi.runAllTimers();
			expect(onPinchEnd).not.toHaveBeenCalled();
		}));

		it('uses Safari’s cumulative scale and promotes on gestureend', () => {
			const onPinchEnd = vi.fn();
			const action = createAction({ isEmbedded: true, onPinchEnd });
			expect(gesture('gesturestart', 1).defaultPrevented).toBe(true);
			gesture('gesturechange', 1.1);
			gesture('gesturechange', 1.3);
			expect(lastState.scale).toBeCloseTo(1.3);
			expect(onPinchEnd).not.toHaveBeenCalled();
			gesture('gestureend', 1.3);
			expect(onPinchEnd).toHaveBeenCalledTimes(1);
			action.destroy();
		});

		it('lets touch own a touchscreen pinch and accepts trackpad input after cancellation', withFakeTimers(() => {
			const onPinchEnd = vi.fn();
			const action = createAction({ isEmbedded: true, onPinchEnd });
			node.dispatchEvent(Object.assign(new Event('touchstart'), {
				touches: [{ clientX: 100, clientY: 100 }, { clientX: 200, clientY: 100 }],
			}));
			expect(gesture('gesturestart', 1).defaultPrevented).toBe(false);
			gesture('gesturechange', 1.5);
			gesture('gestureend', 1.5);
			expect(lastState.scale).toBe(1);
			expect(onPinchEnd).not.toHaveBeenCalled();

			node.dispatchEvent(new Event('touchcancel'));
			wheel(-20);
			vi.runAllTimers();
			expect(onPinchEnd).toHaveBeenCalledTimes(1);
			action.destroy();
		}));
	});

	describe('constrainPan', () => {
		it('centers small images in container (non-embedded)', () => {
			// Image is smaller than container when at 1x
			const action = createAction({
				imageWidth: 200,
				imageHeight: 150,
				containerWidth: 400,
				containerHeight: 300,
			});
			// At scale 1, image (200x150) is smaller than container (400x300)
			// constrainPan should center: tx = (400-200)/2 = 100
			expect(lastState.translateX).toBeCloseTo(100);
			expect(lastState.translateY).toBeCloseTo(75);
			action.destroy();
		});

		it('allows panning when image is larger than container', () => {
			const action = createAction({
				imageWidth: 800,
				imageHeight: 600,
				containerWidth: 400,
				containerHeight: 300,
				initialScale: 1,
			});
			// Image 800x600 at scale 1 is larger than container 400x300
			// Pan should be constrained but not centered
			expect(lastState.scale).toBe(1);
			action.destroy();
		});
	});

	describe('update', () => {
		it('applies new options', () => {
			const action = createAction({ maxScale: 2 });
			// Update maxScale to 10
			action.update({
				onUpdate: (state: any) => { lastState = state; },
				maxScale: 10,
				imageWidth: 800, imageHeight: 600,
				containerWidth: 400, containerHeight: 300,
			});
			// Zoom beyond old limit
			for (let i = 0; i < 50; i++) {
				node.dispatchEvent(new WheelEvent('wheel', {
					deltaY: -100, clientX: 200, clientY: 150, bubbles: true,
				}));
			}
			expect(lastState.scale).toBeGreaterThan(2);
			expect(lastState.scale).toBeLessThanOrEqual(10);
			action.destroy();
		});
	});

	describe('destroy', () => {
		it('removes event listeners', () => {
			const spy = vi.fn();
			const action = createAction({ onUpdate: spy });
			const callCount = spy.mock.calls.length;
			action.destroy();
			node.dispatchEvent(new WheelEvent('wheel', {
				deltaY: -100, clientX: 200, clientY: 150, bubbles: true,
			}));
			expect(spy.mock.calls.length).toBe(callCount);
		});
	});
});
