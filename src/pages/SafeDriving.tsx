import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import { GoogleMap, useJsApiLoader } from '@react-google-maps/api';
import { getMapLoaderConfig } from '../components/maps/mapConfig';
import {
  Navigation,
  AlertTriangle,
  Clock,
  Truck,
  ShieldAlert,
  PhoneCall,
  CheckCircle2,
  Circle,
  Camera,
  Loader2
} from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import type { RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { apiAuthHeader } from '../lib/apiAuth';
import { randomId } from '../utils/randomId';
import { logger } from '../utils/logger';
import { DriverScoringTabs } from '../components/drivingSafety/DriverScoringTabs';
import { VehicleDocsTab } from '../components/drivingSafety/VehicleDocsTab';
import { EmergencyAuthorityCallPanel } from '../components/emergency/EmergencyAuthorityCallPanel';
import { humanErrorMessage } from '../lib/humanError';


const containerStyle = {
  width: '100%',
  height: '100%',
  maxWidth: '100%',
  overflow: 'hidden',
  borderRadius: '2rem',
  boxSizing: 'border-box' as const
};

const defaultCenter = {
  lat: -33.4489,
  lng: -70.6693
};

type IncidentKind = 'Accidente' | 'Falla Mecánica';

interface StoredDrivingDraft {
  description: string;
  incidentType: IncidentKind | null;
  idempotencyKey: string;
}

function draftStorageKey(projectId: string): string {
  return `praeventio:safeDriving:draft:${projectId}`;
}

function loadProjectDraft(projectId: string | null | undefined): StoredDrivingDraft | null {
  if (!projectId || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(draftStorageKey(projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDrivingDraft> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const incidentType =
      parsed.incidentType === 'Accidente' || parsed.incidentType === 'Falla Mecánica'
        ? parsed.incidentType
        : null;
    const description = typeof parsed.description === 'string' ? parsed.description : '';
    const idempotencyKey =
      typeof parsed.idempotencyKey === 'string' && parsed.idempotencyKey.startsWith('drv-')
        ? parsed.idempotencyKey
        : `drv-${randomId()}`;
    return { description, incidentType, idempotencyKey };
  } catch {
    return null;
  }
}

function saveProjectDraft(projectId: string, draft: StoredDrivingDraft): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (!draft.description && !draft.incidentType) {
      localStorage.removeItem(draftStorageKey(projectId));
      return;
    }
    localStorage.setItem(draftStorageKey(projectId), JSON.stringify(draft));
  } catch {
    // Storage quota or private mode — degrade gracefully to in-memory state.
  }
}

function clearProjectDraft(projectId: string | null | undefined): void {
  if (!projectId || typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(draftStorageKey(projectId));
  } catch {
    // Best-effort cleanup.
  }
}

export interface SafeDrivingZkSummary {
  total: number;
  fleetAssets: number;
  driverFatigue: number;
  roadWeather: number;
}

const DRIVING_FLEET_KINDS = new Set([
  'asset-camion-tolva',
  'asset-camion-cisterna',
  'asset-camion-pluma',
  'asset-cargador-frontal',
  'asset-bulldozer',
  'asset-excavadora',
]);

const DRIVING_FATIGUE_KINDS = new Set([
  'fatigue-alert',
  'circadian-alertness-assessment',
  'worker-overtime-alert',
  'ai-prediction-fatigue',
  'ai-recommendation-route',
]);

const DRIVING_WEATHER_KINDS = new Set([
  'fog-low-visibility',
  'snowfall-event',
  'hail-event',
  'dust-storm-event',
  'sandstorm-event',
]);

export function summarizeSafeDrivingZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): SafeDrivingZkSummary {
  let fleetAssets = 0;
  let driverFatigue = 0;
  let roadWeather = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (DRIVING_FLEET_KINDS.has(kind)) {
      fleetAssets += 1;
    } else if (DRIVING_FATIGUE_KINDS.has(kind)) {
      driverFatigue += 1;
    } else if (DRIVING_WEATHER_KINDS.has(kind)) {
      roadWeather += 1;
    }
  }

  return {
    total: fleetAssets + driverFatigue + roadWeather,
    fleetAssets,
    driverFatigue,
    roadWeather,
  };
}

export function SafeDriving() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const activeProjectId = selectedProject?.id ?? null;
  const { nodes: zkNodes = [] } = useRiskEngine();
  const drivingZkSummary = useMemo(
    () => summarizeSafeDrivingZkNodes(zkNodes, activeProjectId ?? undefined),
    [zkNodes, activeProjectId],
  );

  const initialDraft = useRef<StoredDrivingDraft | null | undefined>(undefined);
  if (initialDraft.current === undefined) {
    initialDraft.current = loadProjectDraft(activeProjectId);
  }

  const [activeTab, setActiveTab] = useState<'route' | 'rutasCriticas' | 'conductores' | 'ranking' | 'vehiculos' | 'report'>('route');
  const [description, setDescription] = useState(() => initialDraft.current?.description ?? '');
  const [incidentType, setIncidentType] = useState<IncidentKind | null>(
    () => initialDraft.current?.incidentType ?? null,
  );
  const [loading, setLoading] = useState(false);
  const [reported, setReported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setMap] = useState<google.maps.Map | null>(null);
  const [showChecklistDetail, setShowChecklistDetail] = useState(false);
  const [showAuthorityPanel, setShowAuthorityPanel] = useState(false);
  const [attachedPhoto, setAttachedPhoto] = useState<{ name: string; previewUrl: string | null } | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  const [idempotencyKey, setIdempotencyKey] = useState(
    () => initialDraft.current?.idempotencyKey ?? `drv-${randomId()}`,
  );

  const prevProjectIdRef = useRef<string | null>(activeProjectId);
  const currentProjectIdRef = useRef<string | null>(activeProjectId);
  const lastSubmittedFingerprintRef = useRef<string | null>(null);
  currentProjectIdRef.current = activeProjectId;

  const preDriverChecklist = [
    'Luces delanteras y traseras funcionando',
    'Nivel de aceite y agua verificado',
    'Neumáticos en buen estado y presión correcta',
    'Frenos revisados',
    'Cinturones de seguridad operativos',
    'Extintor vigente a bordo',
    'Botiquín de primeros auxilios',
    'Triángulos de emergencia',
  ];

  useEffect(() => {
    return () => {
      if (previewUrlRef.current && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
    };
  }, []);

  const clearAttachedPhoto = useCallback(() => {
    if (previewUrlRef.current && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setAttachedPhoto(null);
    if (photoInputRef.current) {
      photoInputRef.current.value = '';
    }
  }, []);

  useEffect(() => {
    if (prevProjectIdRef.current === activeProjectId) return;
    prevProjectIdRef.current = activeProjectId;
    lastSubmittedFingerprintRef.current = null;

    const restored = loadProjectDraft(activeProjectId);
    setDescription(restored?.description ?? '');
    setIncidentType(restored?.incidentType ?? null);
    setIdempotencyKey(restored?.idempotencyKey ?? `drv-${randomId()}`);
    setReported(false);
    setError(null);
    setLoading(false);
    clearAttachedPhoto();
  }, [activeProjectId, clearAttachedPhoto]);

  useEffect(() => {
    if (!activeProjectId) return;
    saveProjectDraft(activeProjectId, {
      description,
      incidentType,
      idempotencyKey,
    });
  }, [activeProjectId, description, incidentType, idempotencyKey]);

  const rotateKeyIfEditedAfterSubmit = useCallback(
    (nextType: IncidentKind | null, nextDescription: string) => {
      if (lastSubmittedFingerprintRef.current === null) return;
      const nextFingerprint = `${activeProjectId ?? ''}|${nextType ?? ''}|${nextDescription}`;
      if (nextFingerprint !== lastSubmittedFingerprintRef.current) {
        lastSubmittedFingerprintRef.current = null;
        setIdempotencyKey(`drv-${randomId()}`);
      }
    },
    [activeProjectId],
  );

  const handleSelectIncidentType = (nextType: IncidentKind) => {
    setIncidentType(nextType);
    setReported(false);
    rotateKeyIfEditedAfterSubmit(nextType, description);
  };

  const handleDescriptionChange = (nextDescription: string) => {
    setDescription(nextDescription);
    setReported(false);
    rotateKeyIfEditedAfterSubmit(incidentType, nextDescription);
  };

  const handlePhotoChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (previewUrlRef.current && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    const nextUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : null;
    previewUrlRef.current = nextUrl;
    setAttachedPhoto({ name: file.name, previewUrl: nextUrl });
  }, []);

  const { isLoaded } = useJsApiLoader(getMapLoaderConfig());

  const onLoad = useCallback(function callback(loadedMap: google.maps.Map) {
    setMap(loadedMap);
  }, []);

  const onUnmount = useCallback(function callback(_map: google.maps.Map) {
    setMap(null);
  }, []);

  const mapCenter = selectedProject?.coordinates
    ? { lat: selectedProject.coordinates.lat, lng: selectedProject.coordinates.lng }
    : defaultCenter;

  const handleSendReport = async () => {
    if (!incidentType || !description || !selectedProject) return;
    const targetProjectId = selectedProject.id;
    const submittedType = incidentType;
    const submittedDescription = description;
    const submittedKey = idempotencyKey;
    lastSubmittedFingerprintRef.current = `${targetProjectId}|${submittedType}|${submittedDescription}`;

    setLoading(true);
    setError(null);
    try {
      let locationString = 'Ubicación desconocida';
      try {
        const position = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 10000 });
        });
        locationString = `Lat: ${position.coords.latitude.toFixed(4)}, Lng: ${position.coords.longitude.toFixed(4)}`;
      } catch (geoError) {
        logger.warn("No se pudo obtener la ubicación:", geoError);
        locationString = 'Ubicación no disponible (Permiso denegado o error)';
      }

      const authHeader = await apiAuthHeader();
      const res = await fetch(
        `/api/sprint-k/${targetProjectId}/driving/incidents`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(authHeader ? { 'Authorization': authHeader } : {}),
            'Idempotency-Key': submittedKey,
          },
          body: JSON.stringify({
            type: submittedType,
            description: submittedDescription,
            location: locationString,
          }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        logger.error('driving_incident_report_failed', { status: res.status, error: body.error });
        if (currentProjectIdRef.current !== targetProjectId) return;
        setError(t(
          'safeDriving.incident.errorServer',
          'No pudimos registrar el reporte. Inténtalo de nuevo — el formulario conserva lo que escribiste.',
        ));
        return;
      }

      clearProjectDraft(targetProjectId);
      if (currentProjectIdRef.current !== targetProjectId) return;
      lastSubmittedFingerprintRef.current = null;
      setReported(true);
      setDescription('');
      setIncidentType(null);
      setIdempotencyKey(`drv-${randomId()}`);
    } catch (err) {
      logger.error('driving_incident_report_failed', { error: err });
      if (currentProjectIdRef.current !== targetProjectId) return;
      setError(
        t(
          'safeDriving.incident.errorUnconfirmed',
          'No se pudo confirmar si el reporte llegó al servidor. Reintenta: no se duplicará.',
        ),
      );
    } finally {
      if (currentProjectIdRef.current === targetProjectId) {
        setLoading(false);
      }
    }
  };

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6 w-full overflow-hidden box-border">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="w-14 h-14 rounded-2xl bg-blue-500/10 flex items-center justify-center border border-blue-500/20">
            <Truck className="w-8 h-8 text-blue-500" />
          </div>
          <div>
            <h1 className="text-2xl sm:text-3xl font-black text-primary-token uppercase tracking-tighter">{t('safeDriving.title', 'Conducción Segura')}</h1>
            <p className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">{t('safeDriving.subtitle', 'Gestión de Rutas y Logística')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 bg-zinc-100 dark:bg-zinc-900 p-1 rounded-xl">
          <button
            onClick={() => setActiveTab('route')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all ${
              activeTab === 'route' ? 'bg-surface text-blue-600 dark:text-blue-400 shadow-sm' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {t('safeDriving.tabs.route', 'Ruta Activa')}
          </button>
          <button
            onClick={() => setActiveTab('rutasCriticas')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all ${
              activeTab === 'rutasCriticas' ? 'bg-surface text-blue-600 dark:text-blue-400 shadow-sm' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {'Rutas Críticas'}
          </button>
          <button
            onClick={() => setActiveTab('conductores')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all ${
              activeTab === 'conductores' ? 'bg-surface text-blue-600 dark:text-blue-400 shadow-sm' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {'Conductores'}
          </button>
          <button
            onClick={() => setActiveTab('ranking')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all ${
              activeTab === 'ranking' ? 'bg-surface text-blue-600 dark:text-blue-400 shadow-sm' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {'Ranking'}
          </button>
          <button
            onClick={() => setActiveTab('vehiculos')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all ${
              activeTab === 'vehiculos' ? 'bg-surface text-blue-600 dark:text-blue-400 shadow-sm' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {'Vehículos'}
          </button>
          <button
            onClick={() => setActiveTab('report')}
            className={`px-4 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest transition-all ${
              activeTab === 'report' ? 'bg-red-500 text-white shadow-sm' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'
            }`}
          >
            {t('safeDriving.tabs.report', 'Reportar Incidente')}
          </button>
        </div>
      </div>

      {drivingZkSummary.total > 0 && (
        <div
          data-testid="safe-driving-zk-summary"
          className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
        >
          <span className="font-semibold">
            Contexto ZK Conducción Segura ({drivingZkSummary.total})
          </span>
          {drivingZkSummary.fleetAssets > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Flota/Equipos: {drivingZkSummary.fleetAssets}
            </span>
          )}
          {drivingZkSummary.driverFatigue > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Fatiga/Rutas IA: {drivingZkSummary.driverFatigue}
            </span>
          )}
          {drivingZkSummary.roadWeather > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Clima vial: {drivingZkSummary.roadWeather}
            </span>
          )}
        </div>
      )}

      {activeTab === 'route' ? (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 w-full min-w-0">
          {/* Map Area — no fabricated destination or truck marker */}
          <div className="lg:col-span-2 bg-zinc-100 dark:bg-zinc-900 rounded-[2rem] border border-default-token overflow-hidden relative min-h-[400px] flex flex-col w-full max-w-full min-w-0">
            <div className="absolute top-4 left-4 z-10 bg-white/90 dark:bg-zinc-950/90 backdrop-blur-md p-3 rounded-2xl shadow-lg border border-default-token">
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-full bg-zinc-500/15 flex items-center justify-center">
                  <Navigation className="w-4 h-4 text-zinc-500" />
                </div>
                <div>
                  <p className="text-[10px] font-black uppercase tracking-widest text-zinc-500">{t('safeDriving.destination.label', 'Destino Actual')}</p>
                  <p className="text-sm font-bold text-secondary-token" data-testid="safe-driving-destination">
                    {'Sin destino asignado'}
                  </p>
                </div>
              </div>
            </div>

            {/* Real Map without fabricated truck marker */}
            <div className="flex-1 w-full h-full bg-[#e5e3df] dark:bg-[#1e1e1e] flex items-center justify-center relative">
              {isLoaded ? (
                <GoogleMap
                  mapContainerStyle={containerStyle}
                  center={mapCenter}
                  zoom={12}
                  onLoad={onLoad}
                  onUnmount={onUnmount}
                  options={{
                    disableDefaultUI: false,
                    zoomControl: true,
                    mapTypeControl: false,
                    streetViewControl: false,
                    fullscreenControl: true,
                    styles: [
                      {
                        featureType: "all",
                        elementType: "labels.text.fill",
                        stylers: [{ color: "#ffffff" }]
                      },
                      {
                        featureType: "all",
                        elementType: "labels.text.stroke",
                        stylers: [{ color: "#000000" }, { lightness: 13 }]
                      },
                      {
                        featureType: "administrative",
                        elementType: "geometry.fill",
                        stylers: [{ color: "#000000" }]
                      },
                      {
                        featureType: "administrative",
                        elementType: "geometry.stroke",
                        stylers: [{ color: "#144b53" }, { lightness: 14 }, { weight: 1.4 }]
                      },
                      {
                        featureType: "landscape",
                        elementType: "all",
                        stylers: [{ color: "#08304b" }]
                      },
                      {
                        featureType: "poi",
                        elementType: "geometry",
                        stylers: [{ color: "#0c4152" }, { lightness: 5 }]
                      },
                      {
                        featureType: "road.highway",
                        elementType: "geometry.fill",
                        stylers: [{ color: "#000000" }]
                      },
                      {
                        featureType: "road.highway",
                        elementType: "geometry.stroke",
                        stylers: [{ color: "#0b434f" }, { lightness: 25 }]
                      },
                      {
                        featureType: "road.arterial",
                        elementType: "geometry.fill",
                        stylers: [{ color: "#000000" }]
                      },
                      {
                        featureType: "road.arterial",
                        elementType: "geometry.stroke",
                        stylers: [{ color: "#0b3d51" }, { lightness: 16 }]
                      },
                      {
                        featureType: "road.local",
                        elementType: "geometry",
                        stylers: [{ color: "#000000" }]
                      },
                      {
                        featureType: "transit",
                        elementType: "all",
                        stylers: [{ color: "#146474" }]
                      },
                      {
                        featureType: "water",
                        elementType: "all",
                        stylers: [{ color: "#021019" }]
                      }
                    ]
                  }}
                />
              ) : (
                <div className="flex flex-col items-center justify-center text-zinc-500">
                  <Loader2 className="w-8 h-8 animate-spin mb-2" />
                  <span className="text-xs font-bold uppercase tracking-widest">{t('safeDriving.map.loading', 'Cargando Mapa...')}</span>
                </div>
              )}
            </div>
          </div>

          {/* Logistics Panel — honest empty/unregistered states */}
          <div className="space-y-4">
            <div className="bg-surface border border-default-token rounded-[2rem] p-6 shadow-sm">
              <h3 className="text-xs font-black uppercase tracking-widest text-zinc-500 mb-4">{t('safeDriving.trip.status', 'Estado del Viaje')}</h3>

              <div className="space-y-4">
                <div className="flex items-center justify-between p-3 bg-zinc-50 dark:bg-zinc-950 rounded-xl border border-zinc-100 dark:border-zinc-800">
                  <div className="flex items-center gap-3">
                    <Clock className="w-5 h-5 text-zinc-400" />
                    <div>
                      <p className="text-[9px] font-bold uppercase tracking-widest text-zinc-500">Tiempo Estimado</p>
                      <p className="text-sm font-black text-secondary-token" data-testid="safe-driving-eta">
                        {'Sin estimación'}
                      </p>
                    </div>
                  </div>
                  <span className="text-xs font-bold text-zinc-500" data-testid="safe-driving-eta-status">
                    {'Sin estado'}
                  </span>
                </div>

                <div className="flex items-center justify-between p-3 bg-zinc-50 dark:bg-zinc-950 rounded-xl border border-zinc-100 dark:border-zinc-800">
                  <div className="flex items-center gap-3">
                    <Circle className="w-5 h-5 text-zinc-400" />
                    <div>
                      <p className="text-[9px] font-bold uppercase tracking-widest text-zinc-500">Checklist Vehículo</p>
                      <p className="text-sm font-black text-secondary-token" data-testid="safe-driving-checklist-status">
                        {'Sin checklist'}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowChecklistDetail(v => !v)}
                    className="text-[10px] font-bold text-blue-500 hover:underline"
                  >{showChecklistDetail ? 'Ocultar' : 'Ver'}</button>
                </div>
                {showChecklistDetail && (
                  <div
                    data-testid="safe-driving-checklist-detail"
                    className="mt-3 space-y-1.5 pl-2 border-l-2 border-zinc-300 dark:border-zinc-700"
                  >
                    <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                      {'Lista de verificación — no registrada'}
                    </p>
                    {preDriverChecklist.map((item, i) => (
                      <div key={i} className="flex items-center gap-2 text-xs text-secondary-token">
                        <Circle className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                        <span>{item}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                disabled
                aria-disabled="true"
                data-testid="safe-driving-finish-route"
                title="El cierre de ruta requiere un tipo de evento que el servidor aún no acepta"
                className="w-full mt-6 bg-zinc-200 dark:bg-zinc-800 text-zinc-500 py-3 rounded-xl text-[10px] font-black uppercase tracking-widest cursor-not-allowed opacity-60"
              >
                {t('safeDriving.trip.finish', 'Finalizar Ruta')}
              </button>
            </div>

            <div
              data-testid="safe-driving-route-alert"
              className="bg-zinc-50 dark:bg-zinc-900/40 border border-default-token rounded-[2rem] p-6"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-zinc-400 shrink-0" />
                <div>
                  <h4 className="text-[10px] font-black uppercase tracking-widest text-zinc-500 mb-1">{t('safeDriving.alert.title', 'Alerta de Ruta')}</h4>
                  <p className="text-xs text-zinc-500 font-medium leading-relaxed">
                    {'Sin alertas de ruta'}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : activeTab === 'report' ? (
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="max-w-2xl mx-auto bg-surface border border-red-100 dark:border-red-900/30 rounded-[2rem] p-6 sm:p-8 shadow-xl shadow-red-500/5"
        >
          <div className="flex items-center gap-4 mb-8 pb-6 border-b border-zinc-100 dark:border-zinc-800">
            <div className="w-16 h-16 bg-red-500/10 rounded-2xl flex items-center justify-center text-red-500">
              <ShieldAlert className="w-8 h-8" />
            </div>
            <div>
              <h2 className="text-xl font-black text-primary-token uppercase tracking-tight">{t('safeDriving.incident.title', 'Reporte de Incidente en Ruta')}</h2>
              <p className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest mt-1">{t('safeDriving.incident.subtitle', 'Protocolo de Emergencia Inmediato')}</p>
            </div>
          </div>

          <div className="space-y-6">
            {error && (
              <div
                role="alert"
                className="p-4 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-800 dark:text-rose-200 text-sm flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                <span>{humanErrorMessage(error)}</span>
              </div>
            )}
            <div className="grid grid-cols-2 gap-4">
              <button
                onClick={() => handleSelectIncidentType('Accidente')}
                className={`flex flex-col items-center justify-center gap-3 p-6 rounded-2xl border-2 transition-all group ${
                  incidentType === 'Accidente' ? 'border-red-500 bg-red-50 dark:bg-red-500/10' : 'border-default-token hover:border-red-500 hover:bg-red-50 dark:hover:bg-red-500/10'
                }`}
              >
                <AlertTriangle className={`w-8 h-8 ${incidentType === 'Accidente' ? 'text-red-500' : 'text-zinc-400 group-hover:text-red-500'}`} />
                <span className={`text-[10px] font-black uppercase tracking-widest ${incidentType === 'Accidente' ? 'text-red-600 dark:text-red-400' : 'text-secondary-token group-hover:text-red-600 dark:group-hover:text-red-400'}`}>Accidente</span>
              </button>
              <button
                onClick={() => handleSelectIncidentType('Falla Mecánica')}
                className={`flex flex-col items-center justify-center gap-3 p-6 rounded-2xl border-2 transition-all group ${
                  incidentType === 'Falla Mecánica' ? 'border-amber-500 bg-amber-50 dark:bg-amber-500/10' : 'border-default-token hover:border-amber-500 hover:bg-amber-50 dark:hover:bg-amber-500/10'
                }`}
              >
                <Truck className={`w-8 h-8 ${incidentType === 'Falla Mecánica' ? 'text-amber-500' : 'text-zinc-400 group-hover:text-amber-500'}`} />
                <span className={`text-[10px] font-black uppercase tracking-widest ${incidentType === 'Falla Mecánica' ? 'text-amber-600 dark:text-amber-400' : 'text-secondary-token group-hover:text-amber-600 dark:group-hover:text-amber-400'}`}>Falla Mecánica</span>
              </button>
            </div>

            <div>
              <label className="block text-[10px] font-black text-zinc-500 uppercase tracking-widest mb-2">Descripción Rápida</label>
              <textarea
                rows={3}
                value={description}
                onChange={(e) => handleDescriptionChange(e.target.value)}
                className="w-full bg-zinc-50 dark:bg-zinc-950 border border-default-token rounded-xl p-4 text-sm text-primary-token focus:ring-2 focus:ring-red-500/50 outline-none resize-none"
                placeholder="Describa brevemente la situación..."
              />
            </div>

            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              onChange={handlePhotoChange}
              data-testid="safe-driving-photo-input"
              className="hidden"
            />

            {attachedPhoto && (
              <div
                data-testid="safe-driving-photo-preview"
                className="p-3 rounded-2xl bg-zinc-50 dark:bg-zinc-950 border border-default-token flex items-center gap-3"
              >
                {attachedPhoto.previewUrl && (
                  <img
                    src={attachedPhoto.previewUrl}
                    alt={attachedPhoto.name}
                    className="w-12 h-12 rounded-xl object-cover shrink-0 border border-default-token"
                  />
                )}
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-bold text-primary-token truncate">
                    Foto adjunta: {attachedPhoto.name}
                  </p>
                  <p className="text-[11px] text-zinc-500 leading-snug">
                    {'Vista previa local — no se envía con el reporte'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={clearAttachedPhoto}
                  className="px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-widest text-rose-500 hover:bg-rose-500/10 transition-colors shrink-0"
                >
                  Quitar
                </button>
              </div>
            )}

            <div className="flex gap-4">
              <button
                type="button"
                onClick={() => photoInputRef.current?.click()}
                className="flex-1 bg-zinc-100 dark:bg-zinc-800 text-secondary-token py-4 rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors flex items-center justify-center gap-2"
              >
                <Camera className="w-4 h-4" />
                {attachedPhoto ? 'Cambiar Foto' : 'Adjuntar Foto'}
              </button>
              <button
                type="button"
                onClick={handleSendReport}
                disabled={loading || !incidentType || !description || reported}
                className="flex-1 bg-red-500 text-white py-4 rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-red-600 transition-colors shadow-lg shadow-red-500/20 disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : reported ? <CheckCircle2 className="w-4 h-4" /> : null}
                {reported ? 'Reportado' : 'Enviar Reporte'}
              </button>
            </div>

            <div className="pt-6 border-t border-zinc-100 dark:border-zinc-800 space-y-4">
              <button
                type="button"
                onClick={() => setShowAuthorityPanel((prev) => !prev)}
                aria-expanded={showAuthorityPanel}
                className="w-full bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 py-4 rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-colors flex items-center justify-center gap-2"
              >
                <PhoneCall className="w-4 h-4" />
                Llamar a Central de Emergencias
              </button>
              {showAuthorityPanel && (
                <EmergencyAuthorityCallPanel
                  regionCode={selectedProject?.country}
                  coords={
                    selectedProject?.coordinates
                      ? { lat: selectedProject.coordinates.lat, lng: selectedProject.coordinates.lng }
                      : undefined
                  }
                />
              )}
            </div>
          </div>
        </motion.div>
      ) : activeTab === 'vehiculos' ? (
        <VehicleDocsTab projectId={selectedProject?.id ?? null} />
      ) : (
        <DriverScoringTabs
          projectId={selectedProject?.id ?? null}
          tab={activeTab === 'rutasCriticas' ? 'rutas' : activeTab}
        />
      )}
    </div>
  );
}
