/**
 * The 3D world activity (recon ea05): the shared viewer from hillview_common ($world) over the
 * earth service, pointed at via VITE_EARTH_URL. The mode button only appears when it is set.
 */
export const earthUrl: string | null = import.meta.env.VITE_EARTH_URL || null;
/** which of earth's channels the world draws (each names one release per layer) */
export const earthChannel: string = import.meta.env.VITE_EARTH_CHANNEL || 'prod';
export const worldModeAvailable = !!earthUrl;
/** a published atlas (atlas.hillview.cz) drawn in the 3D world; unset = terrain and orthophoto only */
export const atlasUrl: string | null = import.meta.env.VITE_ATLAS_URL || null;
/** the atlas versions a viewer may choose between (its channels, comma-separated), the default first */
export const atlasChannels: string[] = (import.meta.env.VITE_ATLAS_CHANNELS || 'prod').split(',').map((c: string) => c.trim()).filter(Boolean);
/** An optional, versioned release of authored meshes for the 3D world. */
const authoredModelsManifestUrl = import.meta.env.VITE_AUTHORED_MODELS_MANIFEST_URL?.trim();
export const authoredModels = authoredModelsManifestUrl ? { manifestUrl: authoredModelsManifestUrl } : null;
/** An optional, versioned release of single objects (statues, fountains) drawn as splats in the 3D world. */
const objectsManifestUrl = import.meta.env.VITE_OBJECTS_MANIFEST_URL?.trim();
export const worldObjects = objectsManifestUrl ? { manifestUrl: objectsManifestUrl } : null;
/** what draws them, a chunk of its own: fetched when one comes into view */
export const splatDrawing = async () => (await import('$world/atlasSplatRenderer')).AtlasSplatRenderer;
