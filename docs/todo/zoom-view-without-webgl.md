# Zoom view without WebGL

Parked 2026-12-30. Where the browser cannot create a WebGL context, the zoom
view opens and shows the photo, but silently loses most of its functions.

## What happens

`createOSDAnnotator` in `OpenSeadragonViewer.svelte` draws through PixiJS 7,
which throws `Unable to auto-detect a suitable renderer.` when there is no
WebGL. Nothing catches it, so the viewer's initialization stops at that line
and everything after it is missing:

- drawing and editing annotations (the Draw button does not activate)
- the label and terrain canvases, so no annotation labels, horizon or peaks
- `x1`/`y1`/`x2`/`y2` in the URL as the view moves
- Shift+wheel fine zoom and whatever else is registered further down

The user gets no message.

## What to do

- Catch the failure of `createOSDAnnotator` and carry on with the rest of the
  initialization. Only what needs Annotorious should be missing: shapes,
  drawing, editing. Labels, terrain and the view bounds in the URL are our own
  2D canvases and OpenSeadragon handlers.
- Every use of `annotator` has to cope with it being absent.
- Disable Draw and Edit, and say why.
- Playwright test: make `getContext('webgl' | 'webgl2' | 'experimental-webgl')`
  return null in an init script, open the zoom view, check that the bounds
  reach the URL, the labels canvas exists and Draw is disabled.

## How it was found

Eight Firefox tests failed in the full Playwright run of 2026-12-30. The
NVIDIA libraries had been upgraded (580.196.11) under a running older kernel
module (580.196.07), and Firefox could not create a WebGL context at all, with
or without Hillview. `nvidia-smi` reports it as `Driver/library version
mismatch`; a reboot should clear it. Until then Firefox can run on Mesa's
software renderer:

```fish
env LIBGL_ALWAYS_SOFTWARE=1 __GLX_VENDOR_LIBRARY_NAME=mesa __EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/50_mesa.json node_modules/.bin/playwright test --project=firefox
```

`Failed to create WebGL context` in a trace's console is the thing to look for.
