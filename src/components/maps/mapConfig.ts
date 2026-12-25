// Praeventio Guard — Sprint 19 cost-opt R1.
//
// Centralized config for @react-google-maps/api loaders across the app.
//
// Why centralize: if two components request DIFFERENT libraries (or use
// different `id`s) in the same session, @react-google-maps/api re-loads
// the Maps JS, which counts as an additional map load (billing impact)
// and emits a console warning. One shared config = one load.
//
// Beneficio mantenibilidad: cambiar la lista de libraries en un solo lugar.

/**
 * Libraries cargadas por @react-google-maps/api.
 *
 * Recommended set para Praeventio (todas gratis, NO se cobran extra sobre el
 * map load):
 *   - 'geometry' — distancias, áreas (computar distancias entre nodos)
 *
 * P100: `'drawing'` fue eliminada porque Google retiró `DrawingManager` en
 * Maps JavaScript API 3.65+ (el loader `v=weekly` falla si se monta). Los
 * editores de polígonos ahora usan listeners nativos de click del mapa.
 *
 * NO cargamos:
 *   - 'drawing'       → retirada en Maps JS API 3.65+
 *   - 'places'        → cobra por request, usa Places API HTTP server-side
 *   - 'visualization' → no usamos heatmaps todavía
 *   - 'marker'        → V3 nuevo, deferred hasta que estabilice
 */
export const MAP_LIBRARIES: ('geometry')[] = ['geometry'];

/**
 * Loader ID. ALL useJsApiLoader hooks in the bundle MUST share this id and
 * MAP_LIBRARIES — else the Maps script re-loads and a console warning fires.
 */
export const MAP_LOADER_ID = 'praeventio-google-maps';

/**
 * Standard config helper for useJsApiLoader.
 *
 * Usage:
 *   const { isLoaded } = useJsApiLoader(getMapLoaderConfig());
 *
 * En lugar de:
 *   const { isLoaded } = useJsApiLoader({
 *     id: 'foo',
 *     googleMapsApiKey: import.meta.env.VITE_GOOGLE_MAPS_API_KEY,
 *     libraries: ['geometry'],
 *   });
 */
export const getMapLoaderConfig = () => ({
  id: MAP_LOADER_ID,
  googleMapsApiKey: import.meta.env.VITE_GOOGLE_MAPS_API_KEY ?? '',
  libraries: MAP_LIBRARIES,
});
