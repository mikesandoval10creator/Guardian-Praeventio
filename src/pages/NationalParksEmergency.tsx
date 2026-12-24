import React, { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { TreePine, ShieldAlert, AlertTriangle, Info, Droplet, CloudSnow, Sun, CloudLightning, ThermometerSnowflake, Cloud } from 'lucide-react';
import { Card } from '../components/shared/Card';
import { useProject } from '../contexts/ProjectContext';
import { fetchWeatherData } from '../services/orchestratorService';
import { logger } from '../utils/logger';
// Regla #3 (usuario 2026-05-15): si OpenWeather no responde, NO mostramos
// menos días — usamos climatología chilena REAL (DMC normales 30-año) como
// fallback determinístico. El forecast SIEMPRE tiene 3 días.
import { getClimatologyForecast } from '../services/environment/chileClimatology';
import { apiAuthHeader } from '../lib/apiAuth';

interface ForecastDay {
  date: string;        // ISO YYYY-MM-DD
  tempMinC: number;
  tempMaxC: number;
  windKmh: number;
  precipMm: number;
  condition: string;   // 'sunny' | 'cloudy' | 'rain' | etc.
}

type CardRiskLevel = 'unknown' | 'medium' | 'high' | 'critical';

function pickIcon(condition: string | null | undefined, tempC: number | null | undefined) {
  if (typeof tempC === 'number' && Number.isFinite(tempC)) {
    if (tempC < 0) return CloudSnow;
    if (tempC > 25 && condition === 'sunny') return Sun;
  }
  if (condition === 'storm' || condition === 'thunderstorm') return CloudLightning;
  if (condition === 'rain') return Droplet;
  return Cloud;
}

function riskForDay(d: ForecastDay): { risk: string; riskLevel: 'medium' | 'high' | 'critical' } {
  if (d.windKmh > 60) return { risk: 'Vientos críticos', riskLevel: 'critical' };
  if (d.windKmh > 40) return { risk: 'Vientos fuertes', riskLevel: 'high' };
  if (d.tempMinC < 0) return { risk: 'Hielo negro', riskLevel: 'high' };
  if (d.precipMm > 20) return { risk: 'Lluvia intensa', riskLevel: 'high' };
  return { risk: 'Normal', riskLevel: 'medium' };
}

export function NationalParksEmergency() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  // P146-01: neutral initial state — never boot into an active simulated
  // incident ("spill"/"restricted" + "Zona Cero"). User picks a scenario explicitly.
  const [incidentType, setIncidentType] = useState<'fire' | 'spill' | null>(null);
  const [parkStatus, setParkStatus] = useState<'open' | 'restricted' | 'closed' | null>(null);
  const [weatherData, setWeatherData] = useState<any>(null);
  const [forecastDays, setForecastDays] = useState<ForecastDay[]>([]);
  const [forecastSource, setForecastSource] = useState<'openweather' | 'climatology'>('climatology');
  const [forecastNotice, setForecastError] = useState<string | null>(null);

  // Coords default — Torres del Paine (fallback cuando el proyecto no tiene coordenadas).
  const PARK_LAT = -51.0;
  const PARK_LNG = -73.0;

  const projectId = selectedProject?.id ?? null;
  const hasProjectCoords =
    typeof selectedProject?.coordinates?.lat === 'number' &&
    Number.isFinite(selectedProject.coordinates.lat) &&
    typeof selectedProject?.coordinates?.lng === 'number' &&
    Number.isFinite(selectedProject.coordinates.lng);
  const targetLat = hasProjectCoords ? selectedProject!.coordinates!.lat : PARK_LAT;
  const targetLng = hasProjectCoords ? selectedProject!.coordinates!.lng : PARK_LNG;

  useEffect(() => {
    let cancelled = false;

    const loadClimate = async () => {
      try {
        const data = await fetchWeatherData(targetLat, targetLng);
        if (cancelled) return;
        setWeatherData(data);

        const authHeader = await apiAuthHeader();
        if (cancelled) return;

        let backendForecast: ForecastDay[] = [];
        let backendNotice: string | null = null;

        if (authHeader) {
          try {
            // P146-02 (Daniel, 2026-12-24): the park page must work for ANY
            // signed-in user, with or without a project. A park is a place, not
            // a project: without a projectId we send the validated park
            // coordinates instead of failing (misc.ts accepts both paths).
            const scope = projectId
              ? `projectId=${encodeURIComponent(projectId)}`
              : `lat=${encodeURIComponent(String(targetLat))}&lng=${encodeURIComponent(String(targetLng))}`;
            const res = await fetch(
              `/api/environment/forecast?days=3&${scope}`,
              {
                headers: { Authorization: authHeader },
              },
            );
            if (res.ok) {
              const json = (await res.json()) as { forecast?: ForecastDay[] };
              if (Array.isArray(json.forecast) && json.forecast.length > 0) {
                backendForecast = json.forecast;
              } else {
                backendNotice =
                  'El pronóstico en tiempo real no devolvió datos; se muestra climatología histórica de referencia.';
              }
            } else {
              logger.warn('forecast_backend_http_error', { status: res.status, projectId });
              backendNotice =
                'El pronóstico en tiempo real no está disponible en este momento; se muestra climatología histórica de referencia.';
            }
          } catch (err) {
            logger.warn('forecast_backend_failed', err);
            backendNotice =
              'No se pudo conectar con el servicio de pronóstico en tiempo real; se muestra climatología histórica de referencia.';
          }
        }

        if (cancelled) return;

        if (backendForecast.length >= 2) {
          setForecastDays(backendForecast);
          setForecastSource('openweather');
          setForecastError(null);
        } else {
          const climatology = getClimatologyForecast(
            targetLat,
            targetLng,
            3,
            new Date(),
          );
          const futureClimatology = climatology.slice(1).map((c) => ({
            date: c.date,
            tempMinC: c.tempMinC,
            tempMaxC: c.tempMaxC,
            windKmh: c.windKmh,
            precipMm: c.precipMm,
            condition: c.condition,
          })) as ForecastDay[];
          setForecastDays(futureClimatology);
          setForecastSource('climatology');
          setForecastError(backendNotice);
        }
      } catch (error) {
        logger.error("Failed to load climate:", error);
        if (!cancelled) {
          setForecastError(
            'No se pudieron cargar las condiciones climáticas actuales; los datos mostrados pueden estar incompletos.',
          );
        }
      }
    };
    void loadClimate();

    return () => {
      cancelled = true;
    };
  }, [projectId, targetLat, targetLng]);

  // P146-02: evaluate null/undefined BEFORE comparing thresholds — in JS,
  // `null < 0` and `undefined > 40` both evaluate to false and would otherwise
  // fall through into a misleading `'Normal'` risk label.
  const hasValidTemp =
    typeof weatherData?.temp === 'number' && Number.isFinite(weatherData.temp);
  const hasValidWind =
    typeof weatherData?.windSpeed === 'number' && Number.isFinite(weatherData.windSpeed);

  const todayCard: {
    day: string;
    temp: number | null;
    condition: string;
    icon: typeof Cloud;
    risk: string;
    riskLevel: CardRiskLevel;
  } = weatherData
    ? (() => {
        let risk: string;
        let riskLevel: CardRiskLevel;
        if (hasValidWind && weatherData.windSpeed > 40) {
          risk = 'Vientos Fuertes';
          riskLevel = weatherData.windSpeed > 60 ? 'critical' : 'high';
        } else if (hasValidTemp && weatherData.temp < 0) {
          risk = 'Hielo Negro';
          riskLevel = 'high';
        } else if (!hasValidTemp || !hasValidWind) {
          risk = 'Sin dato';
          riskLevel = 'unknown';
        } else {
          risk = 'Normal';
          riskLevel = 'medium';
        }
        return {
          day: 'Hoy',
          temp: hasValidTemp ? weatherData.temp : null,
          condition:
            typeof weatherData.condition === 'string' && weatherData.condition.trim().length > 0
              ? weatherData.condition
              : 'Sin dato',
          icon: pickIcon(weatherData.condition, hasValidTemp ? weatherData.temp : null),
          risk,
          riskLevel,
        };
      })()
    : {
        day: 'Hoy',
        temp: null,
        condition: 'Cargando...',
        icon: Cloud,
        risk: 'Sin dato',
        riskLevel: 'unknown',
      };

  const futureCards = forecastDays.slice(0, 2).map((d, idx) => {
    const r = riskForDay(d);
    return {
      day: idx === 0 ? 'Mañana' : 'Día 3',
      temp: Math.round((d.tempMinC + d.tempMaxC) / 2) as number | null,
      condition: d.condition,
      icon: pickIcon(d.condition, (d.tempMinC + d.tempMaxC) / 2),
      risk: r.risk,
      riskLevel: r.riskLevel as CardRiskLevel,
    };
  });

  const forecast = [todayCard, ...futureCards];

  const statusBadgeClasses =
    parkStatus === 'closed'
      ? 'text-rose-500 bg-rose-500/10 border-rose-500/20'
      : parkStatus === 'restricted'
        ? 'text-amber-500 bg-amber-500/10 border-amber-500/20'
        : parkStatus === 'open'
          ? 'text-emerald-500 bg-emerald-500/10 border-emerald-500/20'
          : 'text-zinc-400 bg-zinc-500/10 border-zinc-500/20';

  const statusBadgeLabel =
    parkStatus === 'closed'
      ? 'Escenario simulado: Cerrado'
      : parkStatus === 'restricted'
        ? 'Escenario simulado: Restringido'
        : parkStatus === 'open'
          ? 'Escenario simulado: Abierto'
          : 'Sin estado seleccionado (Simulacro)';

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8">
      {/* P146-01: Permanent DEMO / SIMULATION disclosure banner */}
      <div
        role="status"
        data-testid="national-parks-demo-banner"
        className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 flex items-start gap-3 text-amber-700 dark:text-amber-300"
      >
        <Info className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
        <p className="text-xs sm:text-sm font-bold leading-relaxed">
          {'MODO DEMOSTRACIÓN — datos simulados, sin conexión con CONAF ni con un parque real. Los controles inferiores son solo para simular escenarios y no envían notificaciones.'}
        </p>
      </div>

      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
        <div>
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight flex items-center gap-3">
            <TreePine className="w-8 h-8 text-emerald-500" />
            {t('nationalParks.title', 'Parques Nacionales')}
          </h1>
          <p className="text-[9px] sm:text-[10px] font-bold text-muted-token uppercase tracking-[0.2em] sm:tracking-[0.3em] mt-2">
            {t('nationalParks.subtitle', 'Gestión de Emergencias y Clima Predictivo')}
          </p>
        </div>
        <div
          data-testid="national-parks-status-badge"
          className={`px-4 py-2 rounded-xl border flex items-center gap-2 ${statusBadgeClasses}`}
        >
          <ShieldAlert className="w-5 h-5" />
          <span className="font-bold uppercase tracking-wider text-sm">
            {statusBadgeLabel}
          </span>
        </div>
      </div>

      {/* Predictive Weather Section */}
      <div className="flex flex-wrap items-center gap-2 text-[10px] uppercase tracking-widest">
        <span className={`px-2 py-1 rounded font-bold ${
          forecastSource === 'openweather'
            ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
            : 'bg-sky-500/15 text-sky-400 border border-sky-500/30'
        }`} data-testid="forecast-source-badge">
          {forecastSource === 'openweather'
            ? t('nationalParks.forecastReal', 'Predicción · OpenWeather')
            : t('nationalParks.forecastClimatology', 'Climatología · DMC 1981-2010')}
        </span>
        <span className="text-muted-token">
          {forecastSource === 'openweather'
            ? t('nationalParks.forecastRealDesc', 'pronóstico en tiempo real para tu ubicación')
            : t('nationalParks.forecastClimatologyDesc', 'promedio histórico 30-año (sin API key OpenWeather)')}
        </span>
      </div>

      {forecastNotice && (
        <div
          role="alert"
          data-testid="national-parks-forecast-error"
          className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 flex items-start gap-3 text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-xs sm:text-sm font-medium leading-relaxed">{forecastNotice}</p>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {forecast.map((day, idx) => {
          const Icon = day.icon;
          const isFreezing = day.temp !== null && day.temp < 0;
          return (
            <motion.div
              key={day.day}
              data-testid={`forecast-card-${idx}`}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: idx * 0.1 }}
              className="bg-surface border border-default-token rounded-2xl p-5 relative overflow-hidden group hover:border-emerald-500/30 transition-colors"
            >
              <div className={`absolute inset-0 opacity-10 ${isFreezing ? 'bg-gradient-to-br from-blue-500 to-cyan-500' : 'bg-gradient-to-br from-amber-500 to-orange-500'}`} />
              
              <div className="relative z-10 flex justify-between items-start mb-4">
                <div>
                  <h3 className="text-sm font-black text-primary-token uppercase tracking-widest">{day.day}</h3>
                  <p className="text-xs font-bold text-muted-token uppercase tracking-wider mt-1">{day.condition}</p>
                </div>
                <Icon className={`w-8 h-8 ${isFreezing ? 'text-blue-400' : 'text-amber-400'}`} />
              </div>
              
              <div className="relative z-10 flex items-end justify-between">
                <div className="flex items-start">
                  <span className="text-3xl font-black text-primary-token tracking-tighter">
                    {day.temp !== null ? day.temp : '—'}
                  </span>
                  {day.temp !== null && (
                    <span className="text-sm font-bold text-muted-token mt-1">°C</span>
                  )}
                </div>
                
                <div className={`px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5 ${
                  day.riskLevel === 'critical' ? 'bg-rose-500/20 text-rose-400 border border-rose-500/30' :
                  day.riskLevel === 'high' ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30' :
                  day.riskLevel === 'unknown' ? 'bg-zinc-500/20 text-zinc-400 border border-zinc-500/30' :
                  'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                }`}>
                  {day.riskLevel === 'critical' ? <AlertTriangle className="w-3 h-3" /> : <ThermometerSnowflake className="w-3 h-3" />}
                  {day.risk}
                </div>
              </div>
            </motion.div>
          );
        })}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Controls Panel — explicitly labeled as simulated scenario */}
        <Card className="p-6 border-default-token space-y-6">
          <h2 className="text-lg font-bold text-primary-token flex items-center gap-2">
            <AlertTriangle className="w-5 h-5 text-emerald-500" />
            {'Escenario simulado'}
          </h2>

          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-muted-token mb-2">
                {'Tipo de incidente (escenario simulado)'}
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  data-testid="national-parks-incident-spill"
                  onClick={() => setIncidentType((prev) => (prev === 'spill' ? null : 'spill'))}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold uppercase tracking-wider border ${incidentType === 'spill' ? 'bg-violet-500/20 text-violet-400 border-violet-500/50' : 'bg-surface border-default-token text-muted-token'}`}
                >
                  Derrame Hazmat
                </button>
                <button
                  type="button"
                  data-testid="national-parks-incident-fire"
                  onClick={() => setIncidentType((prev) => (prev === 'fire' ? null : 'fire'))}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold uppercase tracking-wider border ${incidentType === 'fire' ? 'bg-orange-500/20 text-orange-400 border-orange-500/50' : 'bg-surface border-default-token text-muted-token'}`}
                >
                  Incendio Forestal
                </button>
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-muted-token mb-2">
                {'Estado de acceso (escenario simulado)'}
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  data-testid="national-parks-status-open"
                  onClick={() => setParkStatus('open')}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold uppercase tracking-wider border ${parkStatus === 'open' ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/50' : 'bg-surface border-default-token text-muted-token'}`}
                >
                  Abierto
                </button>
                <button
                  type="button"
                  data-testid="national-parks-status-restricted"
                  onClick={() => setParkStatus('restricted')}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold uppercase tracking-wider border ${parkStatus === 'restricted' ? 'bg-amber-500/20 text-amber-400 border-amber-500/50' : 'bg-surface border-default-token text-muted-token'}`}
                >
                  Restringido
                </button>
                <button
                  type="button"
                  data-testid="national-parks-status-closed"
                  onClick={() => setParkStatus('closed')}
                  className={`flex-1 py-2 rounded-lg text-xs font-bold uppercase tracking-wider border ${parkStatus === 'closed' ? 'bg-rose-500/20 text-rose-400 border-rose-500/50' : 'bg-surface border-default-token text-muted-token'}`}
                >
                  Cerrado
                </button>
              </div>
            </div>
          </div>

          <div className="pt-4 border-t border-default-token" data-testid="national-parks-safety-guide">
            <h3 className="text-sm font-bold text-primary-token mb-3 flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-emerald-500" />
              {'Guía de seguridad ambiental'}
            </h3>
            <ul className="space-y-2 text-sm text-muted-token">
              {(incidentType === null || incidentType === 'spill') && (
                <>
                  <li className="flex items-start gap-2">
                    <div className="w-1.5 h-1.5 rounded-full bg-violet-500 mt-1.5 shrink-0" />
                    <span>Contención inmediata para evitar filtración a napas subterráneas.</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <div className="w-1.5 h-1.5 rounded-full bg-violet-500 mt-1.5 shrink-0" />
                    <span>Prohibido el uso de dispersantes químicos sin autorización.</span>
                  </li>
                </>
              )}
              {(incidentType === null || incidentType === 'fire') && (
                <>
                  <li className="flex items-start gap-2">
                    <div className="w-1.5 h-1.5 rounded-full bg-orange-500 mt-1.5 shrink-0" />
                    <span>Evacuación inmediata de visitantes y guardaparques.</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <div className="w-1.5 h-1.5 rounded-full bg-orange-500 mt-1.5 shrink-0" />
                    <span>Establecer cortafuegos respetando especies endémicas si es posible.</span>
                  </li>
                </>
              )}
            </ul>
          </div>
        </Card>

        {/* Map Visualization (Simulated) */}
        <Card className="p-0 border-default-token lg:col-span-2 overflow-hidden relative min-h-[500px] bg-surface flex items-center justify-center">
          <div className="absolute inset-0 opacity-20" style={{
            backgroundImage: 'radial-gradient(circle at center, #3f3f46 1px, transparent 1px)',
            backgroundSize: '20px 20px'
          }} />

          {/* Park Geofence */}
          <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-96 h-96 rounded-3xl border-4 border-emerald-500/30 bg-emerald-500/5 flex items-center justify-center rotate-12">
            <div className="absolute top-4 text-[10px] font-bold text-emerald-500/50 uppercase tracking-widest -rotate-12">
              {'Perímetro de referencia (simulado)'}
            </div>
          </div>

          {incidentType === null ? (
            <div
              data-testid="national-parks-neutral-map"
              className="relative z-10 max-w-xs text-center rounded-xl border border-default-token bg-surface/90 p-4"
            >
              <p className="text-xs font-bold text-secondary-token">
                {'Sin incidente activo en el simulador. Selecciona un escenario simulado en el panel izquierdo para previsualizar el área de referencia.'}
              </p>
            </div>
          ) : (
            <>
              {/* Simulated Incident Marker */}
              <div
                data-testid="national-parks-simulated-marker"
                className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-10 flex flex-col items-center ml-10 mt-10"
              >
                <div className="relative">
                  {incidentType === 'spill' ? (
                    <Droplet className="w-8 h-8 text-violet-500 drop-shadow-[0_0_15px_rgba(139,92,246,0.5)]" />
                  ) : (
                    <AlertTriangle className="w-8 h-8 text-orange-500 drop-shadow-[0_0_15px_rgba(249,115,22,0.5)]" />
                  )}
                </div>
                <span className="mt-2 text-xs font-bold text-white bg-black/50 px-2 py-1 rounded backdrop-blur-sm">
                  {'Escenario simulado: área de referencia'}
                </span>
              </div>

              {/* Simulated Impact Zone */}
              <motion.div
                data-testid="national-parks-simulated-impact"
                className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full z-0 ml-10 mt-10"
                style={{
                  width: incidentType === 'spill' ? '150px' : '250px',
                  height: incidentType === 'spill' ? '150px' : '250px',
                  background: incidentType === 'spill'
                    ? 'radial-gradient(circle, rgba(139,92,246,0.4) 0%, rgba(139,92,246,0) 70%)'
                    : 'radial-gradient(circle, rgba(249,115,22,0.4) 0%, rgba(249,115,22,0) 70%)',
                }}
                animate={{
                  scale: [1, 1.1, 1],
                  opacity: [0.5, 0.8, 0.5],
                }}
                transition={{ duration: 3, repeat: Infinity, ease: "easeInOut" }}
              />
            </>
          )}

          <div className="absolute top-6 right-6 bg-black/50 backdrop-blur-md border border-default-token p-3 rounded-xl max-w-xs">
            <div className="flex items-start gap-2">
              <Info className="w-4 h-4 text-muted-token shrink-0 mt-0.5" />
              <p className="text-xs text-secondary-token">
                Las emergencias dentro de áreas silvestres protegidas tienen implicancias legales severas. Se debe priorizar la contención para evitar daño a la flora y fauna endémica.
              </p>
            </div>
          </div>
        </Card>
      </div>
    </div>
  );
}
