import { writable } from 'svelte/store';
import type { WorldView } from '$world/worldView';

/** The scene's rendered camera, like the terrain pane's viewport rect; cleared when the pane closes. */
export const worldView = writable<WorldView | null>(null);

/** The 3D view is moving (flight, a drag): the map follows it, but its photo work on the new place (the area's photos,
 * the markers' graying) waits until the view rests, then runs once (ea31). False while the pane is closed. */
export const worldMoving = writable(false);
