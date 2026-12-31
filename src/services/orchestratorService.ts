import { WeatherData, SeismicData, EnvironmentContext } from '../types';
import type {
  OrchestratorAiZkNodeType,
  OrchestratorHazardZkNodeType,
  RiskNodePayload,
  RiskNodeSeverity,
} from './zettelkasten/types';

const OPENWEATHER_API_KEY = (() => {
  try {
    return typeof import.meta !== 'undefined' && import.meta.env
      ? import.meta.env.VITE_OPENWEATHER_API_KEY
      : undefined;
  } catch {
    return undefined;
  }
})();

export const CANONICAL_CLIMATE_NODE_TYPES = [
  'heat-wave-window',
  'cold-snap-window',
  'fog-low-visibility',
  'snowfall-event',
  'lightning-strike-proximate',
] as const;

export type CanonicalClimateNodeType =
  (typeof CANONICAL_CLIMATE_NODE_TYPES)[number];

export interface CanonicalClimateSignalInput {
  conditionCode: string;
  riskFactors: readonly string[];
}

/**
 * Maps a climate forecast condition and its assessed risk factors to the
 * canonical Zettelkasten climate catalog node types (F6-2).
 *
 * Factors without a dedicated catalog type (`slippery-surface`,
 * `falling-objects`, `electrical-hazard`) are intentionally omitted — they
 * remain on the primary `CLIMATE_RISK` assessment metadata/description.
 */
export function resolveCanonicalClimateNodeTypes(
  input: CanonicalClimateSignalInput,
): CanonicalClimateNodeType[] {
  const out = new Set<CanonicalClimateNodeType>();
  const factors = new Set(input.riskFactors);
  const cond = input.conditionCode;

  if (factors.has('heat-stress') || cond === 'extreme-heat') {
    out.add('heat-wave-window');
  }
  if (factors.has('hypothermia') || cond === 'cold-snap') {
    out.add('cold-snap-window');
  }
  if (factors.has('reduced-visibility') || cond === 'fog') {
    out.add('fog-low-visibility');
  }
  if (cond === 'snow') {
    out.add('snowfall-event');
  }
  if (factors.has('lightning-exposure') || cond === 'stormy') {
    out.add('lightning-strike-proximate');
  }

  return Array.from(out);
}

export const ORCHESTRATOR_HAZARD_NODE_META: Readonly<
  Record<
    OrchestratorHazardZkNodeType,
    { title: string; reference: string; defaultSeverity: RiskNodeSeverity }
  >
> = {
  'seismic-event': { title: 'Sismo M>=4.0 en radio de faena', reference: 'USGS', defaultSeverity: 'high' },
  'seismic-aftershock-window': { title: 'Ventana de réplicas sísmicas (72h)', reference: 'USGS', defaultSeverity: 'medium' },
  'uv-extreme-window': { title: 'Ventana de radiación UV extrema', reference: 'DS-594', defaultSeverity: 'medium' },
  'volcanic-ash-fallout': { title: 'Caída de ceniza volcánica', reference: 'SERNAGEOMIN', defaultSeverity: 'high' },
  'tsunami-warning': { title: 'Aviso de tsunami en faena costera', reference: 'SHOA', defaultSeverity: 'critical' },
  'flood-watch': { title: 'Aviso de crecida o inundación local', reference: 'DGA', defaultSeverity: 'medium' },
  'wildfire-proximity': { title: 'Incendio forestal próximo (<=10 km)', reference: 'CONAF', defaultSeverity: 'high' },
  'hail-event': { title: 'Evento de granizo en faena', reference: 'DMC', defaultSeverity: 'medium' },
  'river-flood-stage': { title: 'Etapa de crecida fluvial', reference: 'DGA', defaultSeverity: 'medium' },
  'tide-extreme': { title: 'Marea extrema sobre referencia', reference: 'SHOA', defaultSeverity: 'medium' },
  'storm-surge': { title: 'Marejada por temporal', reference: 'SHOA', defaultSeverity: 'high' },
  'dust-storm-event': { title: 'Tormenta de polvo en faena', reference: 'DMC', defaultSeverity: 'medium' },
  'sandstorm-event': { title: 'Tormenta de arena en faena', reference: 'DMC', defaultSeverity: 'medium' },
  'avalanche-corridor': { title: 'Alerta en corredor de avalancha', reference: 'internal', defaultSeverity: 'high' },
  'lahar-corridor': { title: 'Alerta en corredor de lahar volcánico', reference: 'SERNAGEOMIN', defaultSeverity: 'critical' },
  'ozone-depletion-local': { title: 'Depresión local de ozono (UV elevado)', reference: 'DMC', defaultSeverity: 'medium' },
  'glacier-retreat-marker': { title: 'Marcador de retroceso glaciar', reference: 'DGA', defaultSeverity: 'low' },
};

/**
 * Pure zero-PII ZK payload builder for orchestrator climate/geophysical hazards (PR F9-5).
 * Never embeds raw GPS coordinates or personal identifiers.
 */
export function buildOrchestratorHazardZkSignal(input: {
  projectId: string;
  kind: OrchestratorHazardZkNodeType;
  severity?: RiskNodeSeverity;
  measuredValue?: number;
  unit?: string;
  summary?: string;
}): RiskNodePayload | null {
  const projectId = input.projectId.trim();
  if (!projectId) return null;
  const meta = ORCHESTRATOR_HAZARD_NODE_META[input.kind];
  const description = input.summary?.trim() || `${meta.title} (${meta.reference}).`;
  return {
    title: meta.title,
    description,
    type: input.kind,
    severity: input.severity ?? meta.defaultSeverity,
    metadata: {
      source: 'orchestrator',
      measuredValue: typeof input.measuredValue === 'number' && Number.isFinite(input.measuredValue)
        ? input.measuredValue
        : null,
      unit: input.unit?.trim() || null,
    },
    connections: [projectId],
    references: [meta.reference],
  };
}

export const ORCHESTRATOR_AI_NODE_META: Readonly<
  Record<
    OrchestratorAiZkNodeType,
    { title: string; reference: string; defaultSeverity: RiskNodeSeverity }
  >
> = {
  'ai-prediction-accident': { title: 'Predicción AI de probabilidad de accidente', reference: 'internal', defaultSeverity: 'medium' },
  'ai-prediction-equipment-failure': { title: 'Predicción AI de falla de equipo', reference: 'internal', defaultSeverity: 'medium' },
  'ai-prediction-weather': { title: 'Predicción AI acoplada al clima', reference: 'internal', defaultSeverity: 'medium' },
  'ai-prediction-fatigue': { title: 'Predicción AI de fatiga del trabajador', reference: 'SUSESO', defaultSeverity: 'medium' },
  'ai-prediction-non-compliance': { title: 'Predicción AI de no conformidad', reference: 'ISO-45001', defaultSeverity: 'medium' },
  'ai-alert-acknowledged': { title: 'Alerta AI reconocida por humano', reference: 'internal', defaultSeverity: 'info' },
  'ai-alert-dismissed': { title: 'Alerta AI descartada por humano', reference: 'internal', defaultSeverity: 'info' },
  'ai-alert-false-positive-flag': { title: 'Alerta AI marcada como falso positivo', reference: 'internal', defaultSeverity: 'low' },
  'orchestrator-call-weather': { title: 'Llamada de orchestrator a adaptador meteorológico', reference: 'internal', defaultSeverity: 'info' },
  'orchestrator-call-seismic': { title: 'Llamada de orchestrator a adaptador sísmico', reference: 'USGS', defaultSeverity: 'info' },
  'orchestrator-call-aqi': { title: 'Llamada de orchestrator a adaptador AQI', reference: 'EPA', defaultSeverity: 'info' },
  'gran-maestro-output-json': { title: 'Salida JSON estructurada del Gran Maestro', reference: 'internal', defaultSeverity: 'info' },
  'embedding-document': { title: 'Embedding vectorial de documento', reference: 'internal', defaultSeverity: 'info' },
  'embedding-incident-narrative': { title: 'Embedding vectorial de narrativa de incidente', reference: 'internal', defaultSeverity: 'info' },
  'embedding-image': { title: 'Embedding vectorial de imagen', reference: 'internal', defaultSeverity: 'info' },
  'cluster-similar-incidents': { title: 'Cluster de incidentes similares', reference: 'internal', defaultSeverity: 'low' },
  'cluster-similar-near-misses': { title: 'Cluster de cuasi-accidentes similares', reference: 'internal', defaultSeverity: 'low' },
  'anomaly-detection-sensor': { title: 'Anomalía detectada en sensor IoT', reference: 'internal', defaultSeverity: 'high' },
  'anomaly-detection-behavior': { title: 'Anomalía detectada en comportamiento', reference: 'internal', defaultSeverity: 'medium' },
  'anomaly-detection-shift': { title: 'Anomalía detectada en patrón de turno', reference: 'internal', defaultSeverity: 'medium' },
  'forecast-accident-risk-7d': { title: 'Pronóstico de riesgo de accidente a 7 días', reference: 'internal', defaultSeverity: 'medium' },
  'forecast-fatigue-rolling-72h': { title: 'Pronóstico de fatiga acumulada 72h', reference: 'SUSESO', defaultSeverity: 'medium' },
  'forecast-weather-coupled-risk': { title: 'Pronóstico de riesgo acoplado al clima', reference: 'internal', defaultSeverity: 'medium' },
  'forecast-seismic-aftershock': { title: 'Pronóstico de réplicas sísmicas', reference: 'USGS', defaultSeverity: 'medium' },
  'model-drift-warning': { title: 'Advertencia de drift en modelo desplegado', reference: 'internal', defaultSeverity: 'high' },
  'model-retrain-event': { title: 'Evento de reentrenamiento de modelo', reference: 'internal', defaultSeverity: 'info' },
  'model-version-deployed': { title: 'Despliegue de nueva versión de modelo', reference: 'internal', defaultSeverity: 'info' },
  'feature-flag-experiment': { title: 'Experimento activo vía feature flag', reference: 'internal', defaultSeverity: 'info' },
  'a-b-test-cohort': { title: 'Cohorte de prueba A/B registrada', reference: 'internal', defaultSeverity: 'info' },
  'a-b-test-result': { title: 'Resultado de prueba A/B registrado', reference: 'internal', defaultSeverity: 'info' },
};

/**
 * Pure zero-PII ZK payload builder for orchestrator AI/ML/Forecast/ModelOps events (PR F9-6).
 * Never embeds personal identifiers, raw prompts, or raw GPS coordinates.
 */
export function buildOrchestratorAiZkSignal(input: {
  projectId: string;
  kind: OrchestratorAiZkNodeType;
  severity?: RiskNodeSeverity;
  score?: number;
  modelVersion?: string;
  summary?: string;
}): RiskNodePayload | null {
  const projectId = input.projectId.trim();
  if (!projectId) return null;
  const meta = ORCHESTRATOR_AI_NODE_META[input.kind];
  const description = input.summary?.trim() || `${meta.title} (${meta.reference}).`;
  return {
    title: meta.title,
    description,
    type: input.kind,
    severity: input.severity ?? meta.defaultSeverity,
    metadata: {
      source: 'orchestrator-ai',
      score: typeof input.score === 'number' && Number.isFinite(input.score) ? input.score : null,
      modelVersion: input.modelVersion?.trim() || null,
    },
    connections: [projectId],
    references: [meta.reference],
  };
}

function normalizeCoordinates(
  lat: unknown,
  lon: unknown,
): { lat: number; lng: number } | null {
  const valid =
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    typeof lon === 'number' &&
    Number.isFinite(lon) &&
    lon >= -180 &&
    lon <= 180;
  return valid ? { lat, lng: lon } : null;
}

/** WMO weather-code → es-CL condition text (Open-Meteo `weather_code`). */
const WMO_CONDITION_ES: Record<number, string> = {
  0: 'Despejado',
  1: 'Mayormente despejado',
  2: 'Parcialmente nublado',
  3: 'Nublado',
  45: 'Niebla',
  48: 'Niebla con escarcha',
  51: 'Llovizna ligera',
  53: 'Llovizna',
  55: 'Llovizna intensa',
  56: 'Llovizna helada',
  57: 'Llovizna helada intensa',
  61: 'Lluvia ligera',
  63: 'Lluvia',
  65: 'Lluvia intensa',
  66: 'Lluvia helada',
  67: 'Lluvia helada intensa',
  71: 'Nieve ligera',
  73: 'Nieve',
  75: 'Nieve intensa',
  77: 'Granos de nieve',
  80: 'Chubascos ligeros',
  81: 'Chubascos',
  82: 'Chubascos violentos',
  85: 'Chubascos de nieve',
  86: 'Chubascos de nieve intensos',
  95: 'Tormenta eléctrica',
  96: 'Tormenta con granizo',
  99: 'Tormenta con granizo intenso',
};

interface MeteoReading {
  temp: number;
  condition: string;
  humidity: number;
  /** REAL UV index from Open-Meteo (`uv_index`), or null if the field is absent. */
  uv: number | null;
  windKmh: number;
  sunrise?: number;
  sunset?: number;
}

/**
 * REAL weather from Open-Meteo — keyless, CORS-enabled, and (crucially) it
 * returns a measured `uv_index`. This is the primary measurement source: the
 * app no longer needs an OpenWeather key to show real temperature/humidity/
 * wind/UV. Returns null only when the API is unreachable at runtime.
 */
async function fetchOpenMeteoWeather(lat: number, lon: number): Promise<MeteoReading | null> {
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,relative_humidity_2m,wind_speed_10m,uv_index,weather_code` +
      `&daily=sunrise,sunset&wind_speed_unit=kmh&timezone=auto&forecast_days=1`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const json = await res.json();
    const c = json?.current;
    if (!c || typeof c.temperature_2m !== 'number') return null;
    const code = typeof c.weather_code === 'number' ? c.weather_code : -1;
    const sr = json?.daily?.sunrise?.[0];
    const ss = json?.daily?.sunset?.[0];
    return {
      temp: Math.round(c.temperature_2m),
      condition: WMO_CONDITION_ES[code] ?? 'Despejado',
      humidity: Math.round(c.relative_humidity_2m ?? 0),
      uv: typeof c.uv_index === 'number' ? Math.round(c.uv_index * 10) / 10 : null,
      windKmh: Math.round((c.wind_speed_10m ?? 0) * 10) / 10,
      sunrise: typeof sr === 'string' ? Date.parse(sr) : undefined,
      sunset: typeof ss === 'string' ? Date.parse(ss) : undefined,
    };
  } catch {
    return null;
  }
}

interface OpenWeatherEnhance {
  temp: number;
  condition: string;
  humidity: number;
  location: string | null;
  windSpeed: number;
  sunrise?: number;
  sunset?: number;
}

/**
 * Optional ENHANCER: OpenWeather adds a reverse-geocoded city name + a
 * localized condition string + sunrise/sunset. Only used when a key is
 * present; the real measurements (incl. UV) come from Open-Meteo. Doubles as
 * a full fallback reading if Open-Meteo is unreachable. Returns null when the
 * key is missing or the request fails (never fabricates).
 */
async function fetchOpenWeatherEnhance(lat: number, lon: number): Promise<OpenWeatherEnhance | null> {
  if (!OPENWEATHER_API_KEY) return null;
  try {
    const response = await fetch(
      `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${OPENWEATHER_API_KEY}&units=metric&lang=es`,
    );
    if (!response.ok) return null;
    const data = await response.json();
    if (typeof data?.main?.temp !== 'number') return null;
    return {
      temp: Math.round(data.main.temp),
      condition: data.weather?.[0]?.description || 'Despejado',
      humidity: data.main.humidity,
      location: typeof data.name === 'string' && data.name.length > 0 ? data.name : null,
      windSpeed: (data.wind?.speed ?? 0) * 3.6, // m/s → km/h
      sunrise: typeof data.sys?.sunrise === 'number' ? data.sys.sunrise * 1000 : undefined,
      sunset: typeof data.sys?.sunset === 'number' ? data.sys.sunset * 1000 : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Fetches REAL weather. Open-Meteo (keyless) is the measurement source and
 * provides the real UV index; OpenWeather (when keyed) only enhances the city
 * name + localized condition + AQI. Weather works without any API key. We fall
 * back to the honest `unavailable: true` payload ONLY when BOTH real sources
 * are unreachable at runtime — never to fabricated numbers.
 */
export const fetchWeatherData = async (
  lat?: number,
  lon?: number,
): Promise<WeatherData> => {
  const coordinates = normalizeCoordinates(lat, lon);
  if (!coordinates) {
    return getMockWeatherData();
  }

  const [meteo, ow, airQuality] = await Promise.all([
    fetchOpenMeteoWeather(coordinates.lat, coordinates.lng),
    fetchOpenWeatherEnhance(coordinates.lat, coordinates.lng),
    fetchAirQualityLabel(coordinates.lat, coordinates.lng),
  ]);

  if (!meteo && !ow) {
    // Both real sources unreachable at this moment → honest empty state.
    return getMockWeatherData();
  }

  // Prefer Open-Meteo's measurements (real UV); OpenWeather fills the city
  // name / localized condition and serves as a full reading if OM is down.
  const temp = meteo?.temp ?? ow!.temp;
  const windSpeed = meteo?.windKmh ?? ow!.windSpeed;
  return {
    temp,
    condition: ow?.condition ?? meteo!.condition,
    humidity: meteo?.humidity ?? ow!.humidity,
    uv: meteo?.uv ?? null, // REAL UV from Open-Meteo (null only if OM unreachable)
    airQuality, // real AQI label or null (never fabricated)
    altitude: null, // requires a separate elevation API — not wired; null = truth
    location: ow?.location ?? null,
    windSpeed,
    recommendations: generateWeatherRecommendations(temp, windSpeed ?? 0),
    sunrise: meteo?.sunrise ?? ow?.sunrise,
    sunset: meteo?.sunset ?? ow?.sunset,
    sourceCoordinates: coordinates,
    measuredAt: Date.now(),
  };
};

/**
 * Fetches recent seismic data from USGS Earthquake Catalog.
 * Returns the most significant recent earthquake within a radius.
 */
export const fetchSeismicData = async (lat?: number, lon?: number, radiusKm: number = 500): Promise<SeismicData | null> => {
  const coordinates = normalizeCoordinates(lat, lon);
  if (!coordinates) return null;
  try {
    // Look for earthquakes in the last 24 hours
    const startTime = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    
    const response = await fetch(
      `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&latitude=${coordinates.lat}&longitude=${coordinates.lng}&maxradiuskm=${radiusKm}&starttime=${startTime}&minmagnitude=3.0&limit=1&orderby=magnitude`
    );

    if (!response.ok) {
      throw new Error(`Seismic API error: ${response.statusText}`);
    }

    const data = await response.json();

    if (data.features && data.features.length > 0) {
      const quake = data.features[0];
      const mag = quake.properties.mag;
      
      let alertLevel: 'green' | 'yellow' | 'orange' | 'red' = 'green';
      if (mag >= 6.0) alertLevel = 'red';
      else if (mag >= 5.0) alertLevel = 'orange';
      else if (mag >= 4.0) alertLevel = 'yellow';

      return {
        magnitude: mag,
        location: quake.properties.place,
        time: quake.properties.time,
        depth: quake.geometry.coordinates[2],
        alertLevel,
        url: quake.properties.url
      };
    }

    return null; // No significant earthquakes
  } catch (error) {
    // Silently fail to avoid console clutter on network errors
    // logger.error('Failed to fetch seismic data:', error);
    return null; // Fail gracefully
  }
};

/**
 * Orchestrates the fetching of all environmental data.
 */
export const fetchEnvironmentContext = async (lat?: number, lon?: number): Promise<EnvironmentContext> => {
  const [weather, seismic] = await Promise.all([
    fetchWeatherData(lat, lon),
    fetchSeismicData(lat, lon)
  ]);

  return {
    weather,
    seismic,
    lastUpdated: Date.now()
  };
};

// --- Helpers & Mocks ---

/**
 * Fetch AQI from OpenWeatherMap Air Pollution endpoint and map the
 * 1–5 scale to a human-readable es-CL label. Returns `null` if the
 * key is missing or the request fails — callers surface the honest
 * empty state.
 */
const AQI_LABELS: Record<number, string> = {
  1: 'Buena',
  2: 'Aceptable',
  3: 'Moderada',
  4: 'Mala',
  5: 'Muy mala',
};

const fetchAirQualityLabel = async (lat: number, lon: number): Promise<string | null> => {
  if (!OPENWEATHER_API_KEY) return null;
  try {
    const response = await fetch(
      `https://api.openweathermap.org/data/2.5/air_pollution?lat=${lat}&lon=${lon}&appid=${OPENWEATHER_API_KEY}`
    );
    if (!response.ok) return null;
    const data = await response.json();
    const aqi = data?.list?.[0]?.main?.aqi;
    if (typeof aqi !== 'number') return null;
    return AQI_LABELS[aqi] ?? null;
  } catch {
    return null;
  }
};

/**
 * Round 18 (R6): honest empty-state fallback.
 *
 * Previously this function fabricated numbers (24°C, 55 km/h, AQI
 * "Moderada", altitude 1200 m, "Faena Minera") whenever the
 * OPENWEATHER_API_KEY was missing. Round 17 made the success path
 * truthful (null airQuality / null altitude); the mock fallback was
 * still lying. Now every field is `null` and `unavailable: true` is
 * set so the UI renders "Datos no disponibles — verifique
 * configuración OPENWEATHER_API_KEY" instead of plotting fictional
 * telemetry that crews could mistake for real readings.
 *
 * Numeric/string fields on `WeatherData` are typed non-null for
 * callers that read them on the success path; the cast at the return
 * site is intentional and safe because consumers MUST short-circuit
 * on `unavailable === true` before dereferencing them.
 */
const getMockWeatherData = (): WeatherData => {
  return {
    temp: null as unknown as number,
    condition: null as unknown as string,
    humidity: null as unknown as number,
    uv: null,
    airQuality: null,
    altitude: null,
    location: null,
    windSpeed: undefined,
    recommendations: [],
    sunrise: undefined,
    sunset: undefined,
    sourceCoordinates: null,
    measuredAt: null,
    unavailable: true,
  };
};

const generateWeatherRecommendations = (temp: number, windSpeedKmH: number): string[] => {
  const recs: string[] = [];
  
  if (temp > 30) {
    recs.push('Alerta de calor: Hidratación obligatoria cada 30 min.');
    recs.push('Programar tareas pesadas en horarios de menor temperatura.');
  } else if (temp < 5) {
    recs.push('Alerta de frío: Uso de ropa térmica obligatoria.');
    recs.push('Revisar congelamiento en superficies de tránsito.');
  }

  if (windSpeedKmH > 40) {
    recs.push('Alerta de viento: Suspender trabajos en altura e izajes.');
    recs.push('Asegurar materiales sueltos en terreno.');
  }

  if (recs.length === 0) {
    recs.push('Condiciones normales. Mantener precauciones estándar.');
  }

  return recs;
};
