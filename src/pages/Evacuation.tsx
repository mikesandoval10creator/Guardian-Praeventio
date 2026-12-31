import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { logger } from '../utils/logger';
import { motion, AnimatePresence } from 'framer-motion';
import { GoogleMap, useJsApiLoader, OverlayView, DirectionsService, DirectionsRenderer } from '@react-google-maps/api';
import { getMapLoaderConfig } from '../components/maps/mapConfig';
import {
  Map as MapIcon,
  Navigation,
  Shield,
  AlertCircle,
  ChevronRight,
  MapPin,
  Maximize2,
  Plus,
  Minus,
  Zap,
  Loader2,
  CheckCircle2,
  FileText,
  X,
  Brain
} from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useTranslation } from 'react-i18next';
import { useUniversalKnowledge } from '../contexts/UniversalKnowledgeContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { calculateDynamicEvacuationRoute, generateEmergencyPlan } from '../services/geminiService';
import { db, collection, addDoc, serverTimestamp, query, orderBy, limit, where } from '../services/firebase';
import { useFirestoreCollection } from '../hooks/useFirestoreCollection';
import { NodeType, type RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { WifiOff } from 'lucide-react';
import { useEmergency } from '../contexts/EmergencyContext';
import { useSeismicMonitor } from '../hooks/useSeismicMonitor';
import { get } from 'idb-keyval';
// Sprint 37 — Brecha B (SLM offline fallback). Ver `docs/slm-offline.md`
// + `product_strategic_gaps_2026-05-04.md`. El hook `useSlmOffline` ya
// implementa la política de decisión online→offline internamente: le
// pasamos una función `online(prompt)` que invoca Gemini y, si falla o
// `navigator.onLine === false`, el hook resuelve via TinyLlama 1.1B Q4
// ONNX en device. Aquí sólo cableamos la página `/evacuation` —
// `/driving` y `/inhospitable-guide` no hacen llamadas Gemini directas
// (la primera es un wrapper de Google Maps, la segunda contenido
// estático), y `/emergency` delega la generación al sub-page
// `EmergencyGenerator` cuyo `generateEmergencyPlanJSON` devuelve JSON
// estructurado que el SLM no puede reemplazar sin riesgo de schema
// drift — fallback queda fuera de scope.
import { useSlmOffline } from '../hooks/useSlmOffline';
import { humanErrorMessage } from '../lib/humanError';


const containerStyle = {
  width: '100%',
  height: '100%',
  borderRadius: '40px'
};

// Default center: Santiago, Chile
const defaultCenter = {
  lat: -33.4489,
  lng: -70.6693
};

const MANUAL_EMERGENCY_TYPES = [
  { value: 'sismo', label: 'Sismo' },
  { value: 'incendio', label: 'Incendio' },
  { value: 'fuga_gas', label: 'Fuga / Hazmat' },
  { value: 'derrumbe', label: 'Derrumbe' },
  { value: 'medica', label: 'Emergencia Médica' },
  { value: 'general', label: 'Emergencia General' },
] as const;

type ManualEmergencyType = (typeof MANUAL_EMERGENCY_TYPES)[number]['value'];

interface IoTEvent {
  id: string;
  type: 'wearable' | 'machinery';
  source: string;
  metric: string;
  value: number;
  unit: string;
  timestamp: any;
  status: 'normal' | 'warning' | 'critical';
}

export interface NormalizedEvacuationRoute {
  rutaSegura: string;
  rutasBloqueadas: string[];
  tiempoEstimado: string;
  nivelAlerta: 'Rojo' | 'Amarillo' | 'Verde';
  instrucciones: string[];
  puntoEncuentroNombre: string;
  startPoint: { lat: number; lng: number } | null;
  endPoint: { lat: number; lng: number } | null;
}

function normalizeLatLng(raw: unknown): { lat: number; lng: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as { lat?: unknown; lng?: unknown };
  if (typeof candidate.lat === 'number' && Number.isFinite(candidate.lat) &&
      typeof candidate.lng === 'number' && Number.isFinite(candidate.lng)) {
    return { lat: candidate.lat, lng: candidate.lng };
  }
  return null;
}

/**
 * Validate and normalize the untrusted payload returned by
 * `calculateDynamicEvacuationRoute` before storing it in React state.
 *
 * Why: `/api/gemini` can return a degraded string fallback (`{ result: fb.text, degraded: true }`),
 * an E2E mock object (`{ ok: true, mock: true, source: 'e2e-mode' }`), a partial
 * object without `instrucciones`, or `null`/`undefined`. Calling `.map()` on a
 * missing `instrucciones` crashed `/evacuation` straight into the global
 * ErrorBoundary ("SISTEMA INTERRUMPIDO").
 *
 * Returns `null` (honest no-route state) whenever no valid instructions are present.
 */
export function normalizeDynamicEvacuationRoute(raw: unknown): NormalizedEvacuationRoute | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'string') {
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) return null;
    return {
      rutaSegura: 'Ruta en modo degradado',
      rutasBloqueadas: [],
      tiempoEstimado: '--:--',
      nivelAlerta: 'Amarillo',
      instrucciones: lines,
      puntoEncuentroNombre: 'Zona de Seguridad (respuesta degradada)',
      startPoint: null,
      endPoint: null,
    };
  }

  if (typeof raw !== 'object' || Array.isArray(raw)) return null;

  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.instrucciones)) return null;

  const instrucciones = obj.instrucciones
    .filter((step): step is string => typeof step === 'string' && step.trim().length > 0)
    .map((step) => step.trim());

  if (instrucciones.length === 0) return null;

  const nivelAlerta: 'Rojo' | 'Amarillo' | 'Verde' =
    obj.nivelAlerta === 'Rojo' || obj.nivelAlerta === 'Amarillo' || obj.nivelAlerta === 'Verde'
      ? obj.nivelAlerta
      : 'Amarillo';

  const rutasBloqueadas = Array.isArray(obj.rutasBloqueadas)
    ? obj.rutasBloqueadas.filter((r): r is string => typeof r === 'string')
    : [];

  return {
    rutaSegura:
      typeof obj.rutaSegura === 'string' && obj.rutaSegura.trim().length > 0
        ? obj.rutaSegura.trim()
        : 'Ruta de Evacuación',
    rutasBloqueadas,
    tiempoEstimado:
      typeof obj.tiempoEstimado === 'string' && obj.tiempoEstimado.trim().length > 0
        ? obj.tiempoEstimado.trim()
        : '--:--',
    nivelAlerta,
    instrucciones,
    puntoEncuentroNombre:
      typeof obj.puntoEncuentroNombre === 'string' && obj.puntoEncuentroNombre.trim().length > 0
        ? obj.puntoEncuentroNombre.trim()
        : 'Zona de Seguridad',
    startPoint: normalizeLatLng(obj.startPoint),
    endPoint: normalizeLatLng(obj.endPoint),
  };
}

export const EVACUATION_PROTOCOL_ZK_KINDS = new Set([
  'evacuation-triggered',
  'evacuation-completed',
  'shelter-in-place-triggered',
  'lockdown-triggered',
]);

export const EVACUATION_DISPATCH_ZK_KINDS = new Set([
  'rescue-team-dispatched',
  'medevac-dispatched',
]);

export const EVACUATION_SAFE_SITE_ZK_KINDS = new Set([
  'site-punto-encuentro',
  'site-via-evacuacion',
  'site-zona-segura',
]);

export interface EvacuationZkSummary {
  protocols: number;
  dispatches: number;
  safeSites: number;
  total: number;
}

export function summarizeEvacuationZkNodes(
  nodes: readonly RiskNode[],
  projectId?: string | null,
): EvacuationZkSummary {
  if (!projectId) {
    return { protocols: 0, dispatches: 0, safeSites: 0, total: 0 };
  }
  let protocols = 0;
  let dispatches = 0;
  let safeSites = 0;
  for (const node of nodes) {
    if (node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        node.metadata?.canonicalKind,
        node.metadata?.flowStage,
      ) ??
      (typeof node.metadata?.sourceType === 'string'
        ? node.metadata.sourceType
        : undefined);
    const resolved = rawKind ? resolveCanonicalKind(rawKind) : null;
    if (!resolved) continue;
    if (EVACUATION_PROTOCOL_ZK_KINDS.has(resolved)) protocols += 1;
    else if (EVACUATION_DISPATCH_ZK_KINDS.has(resolved)) dispatches += 1;
    else if (EVACUATION_SAFE_SITE_ZK_KINDS.has(resolved)) safeSites += 1;
  }
  return {
    protocols,
    dispatches,
    safeSites,
    total: protocols + dispatches + safeSites,
  };
}

export function Evacuation() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const { nodes, loading: nodesLoading } = useUniversalKnowledge();
  const { addNode } = useRiskEngine();
  const zkSummary = useMemo(
    () => summarizeEvacuationZkNodes(nodes ?? [], selectedProject?.id ?? null),
    [nodes, selectedProject?.id],
  );

  const { isLoaded } = useJsApiLoader(getMapLoaderConfig());

  const [map, setMap] = useState<google.maps.Map | null>(null);
  const [activeRoute, setActiveRoute] = useState<string | null>(null);
  const [calculating, setCalculating] = useState(false);
  const [generatingPlan, setGeneratingPlan] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [emergencyPlan, setEmergencyPlan] = useState<string | null>(null);
  // Brecha B: cuando el plan se sirve via SLM on-device, marcamos para
  // que la UI muestre el badge "Modo offline" + el disclaimer científico.
  const [planServedOffline, setPlanServedOffline] = useState(false);
  const [aiRoute, setAiRoute] = useState<NormalizedEvacuationRoute | null>(null);
  const [directionsResponse, setDirectionsResponse] = useState<google.maps.DirectionsResult | null>(null);
  const [lastRecalculation, setLastRecalculation] = useState<Date | null>(null);
  const [alarmActivatedAt, setAlarmActivatedAt] = useState<string | null>(null);
  const [manualEmergencyType, setManualEmergencyType] = useState<ManualEmergencyType>('sismo');
  const [alarmError, setAlarmError] = useState<string | null>(null);
  const prevProjectIdRef = useRef<string | undefined>(selectedProject?.id);
  const isOnline = useOnlineStatus();
  const { triggerEmergency, emergencyDeliveryStatus } = useEmergency();
  const { criticalAlert } = useSeismicMonitor(
    selectedProject?.coordinates?.lat,
    selectedProject?.coordinates?.lng,
  );

  // Audit-P23: clear project-scoped evacuation state whenever selectedProject
  // changes so stale routes, plans, or alarm state from a previous faena never leak.
  useEffect(() => {
    if (prevProjectIdRef.current !== selectedProject?.id) {
      prevProjectIdRef.current = selectedProject?.id;
      setAiRoute(null);
      setDirectionsResponse(null);
      setEmergencyPlan(null);
      setPlanServedOffline(false);
      setSaveError(null);
      setPlanError(null);
      setAlarmActivatedAt(null);
      setAlarmError(null);
      setLastRecalculation(null);
    }
  }, [selectedProject?.id]);

  // Brecha B — SLM offline fallback para generación de Plan de
  // Emergencia. El hook llama a `online(prompt)` (Gemini) primero y, si
  // falla o el device está sin red, ejecuta TinyLlama 1.1B Q4 en
  // navegador (WebGPU/WASM-SIMD según device). El prompt se construye
  // dentro del adapter para mantener compatibilidad con la firma actual
  // de `generateEmergencyPlan(projectName, context, industry)`.
  const slmOffline = useSlmOffline({
    online: async (prompt: string) => {
      // Re-parsear el prompt synthetic para llamar al wrapper Gemini
      // existente. El payload viaja JSON-encoded en una sola línea —
      // mantiene el hook genérico (string→string) sin filtrar tipos.
      const { projectName, context, industry } = JSON.parse(prompt) as {
        projectName: string;
        context: string;
        industry?: string;
      };
      return generateEmergencyPlan(projectName, context, industry);
    },
  });

  const emergencyNodes = nodes.filter(n => (n.type === NodeType.EMERGENCY || n.type === NodeType.ASSET) && n.metadata?.lat && n.metadata?.lng);
  const incidentNodes = nodes.filter(n => n.type === NodeType.INCIDENT);

  // Listen for critical IoT events to trigger recalculation — [P0][seguridad]
  // scoped to the SELECTED project. Evacuation must react only to the current
  // faena's critical event; a foreign project's event could trigger a false
  // evacuation. No selected project → no global fallback (empty list).
  const recentEventsQuery = useMemo(() => {
    const projectId = selectedProject?.id;
    return projectId
      ? [where('projectId', '==', projectId), orderBy('timestamp', 'desc'), limit(1)]
      : [orderBy('timestamp', 'desc'), limit(1), where('projectId', '==', '__none__')];
  }, [selectedProject?.id]);

  const { data: recentEvents } = useFirestoreCollection<IoTEvent>(
    'telemetry_events',
    recentEventsQuery
  );

  const onLoad = useCallback(function callback(map: google.maps.Map) {
    setMap(map);
  }, []);

  const onUnmount = useCallback(function callback(_map: google.maps.Map) {
    setMap(null);
  }, []);

  const runDynamicCalculation = async (_triggerReason: string = "Manual") => {
    if (!isOnline) return;
    setCalculating(true);
    try {
      // Get real workers and machinery data from IndexedDB or context if available
      const storedTelemetry = await get('telemetry_state');
      let workers = [];
      let machinery = [];

      if (storedTelemetry) {
        workers = (storedTelemetry as any).workers || [];
        machinery = (storedTelemetry as any).machinery || [];
      }

      const activeEmergencies = [
        ...incidentNodes.map(n => ({ title: n.title, description: n.description })),
        ...nodes.filter(n => n.type === NodeType.EMERGENCY).map(n => ({ title: n.title, description: n.description }))
      ];

      // Pass the project's REAL coordinates as the route origin. Worker
      // positions from telemetry_state are schematic twin slots, not GPS, so
      // they must never be used as the start point (that produced ocean coords).
      const data = await calculateDynamicEvacuationRoute(
        activeEmergencies,
        workers,
        machinery,
        [],
        selectedProject?.coordinates,
      );
      setAiRoute(normalizeDynamicEvacuationRoute(data));
      setLastRecalculation(new Date());

      // Clear previous directions
      setDirectionsResponse(null);
    } catch (error) {
      logger.error('Error calculating dynamic route', { error });
      // Life-safety: never leave a stale/blank route rendering as "Calculando…".
      // Clear it so the UI falls back to an explicit no-route state.
      setAiRoute(null);
    } finally {
      setCalculating(false);
    }
  };

  // Latest-closure ref: the auto-recalc effects below fire on event/node changes,
  // not on selectedProject. Calling runDynamicCalculation directly would capture a
  // stale selectedProject and recompute the evacuation route for the WRONG faena.
  const runDynamicCalculationRef = useRef(runDynamicCalculation);
  useEffect(() => {
    runDynamicCalculationRef.current = runDynamicCalculation;
  });

  // Auto-recalculate if a new critical event occurs
  useEffect(() => {
    if (recentEvents && recentEvents.length > 0) {
      const latestEvent = recentEvents[0];
      if (latestEvent.status === 'critical') {
        // Only recalculate if it's been at least 30 seconds since the last one to avoid spamming
        const now = new Date();
        if (!lastRecalculation || (now.getTime() - lastRecalculation.getTime() > 30000)) {
          logger.info('Triggering automatic route recalculation due to critical IoT event', { latestEvent });
          runDynamicCalculationRef.current(`Evento Crítico IoT: ${latestEvent.source} - ${latestEvent.metric}`);
        }
      }
    }
  }, [recentEvents, lastRecalculation]);

  const handleManualAlarm = async () => {
    setAlarmError(null);
    if (!selectedProject?.id) {
      setAlarmError('Selecciona un proyecto activo antes de activar la alarma manual.');
      return;
    }
    try {
      await triggerEmergency(manualEmergencyType, selectedProject.id);
      setAlarmActivatedAt(new Date().toLocaleTimeString('es-CL'));
    } catch (err) {
      logger.error('Evacuation: manual alarm trigger failed', { err });
      setAlarmError(humanErrorMessage(err));
    }
  };

  const handleGenerateEmergencyPlan = async () => {
    // Brecha B — delegamos al hook `useSlmOffline`, que decide Gemini vs SLM
    // on-device según `navigator.onLine` y la disponibilidad del adapter ONNX.
    setGeneratingPlan(true);
    setPlanServedOffline(false);
    setPlanError(null);
    try {
      const context = nodes
        .map((n) => `- [${n.type}] ${n.title}: ${n.description}`)
        .join('\n');
      const projectName = selectedProject?.name || 'Proyecto Actual';
      const industry = selectedProject?.industry;
      const plan = await slmOffline.generate(
        JSON.stringify({ projectName, context, industry }),
      );
      setEmergencyPlan(plan);
      // `slm-ready` significa que el SLM on-device sirvió la respuesta
      // (sea por offline o por fallback ante fallo de Gemini). En ese
      // caso surfaceamos el badge "Modo offline" + disclaimer normativo
      // en el modal del plan (regla del usuario: recommendations con
      // bases científicas).
      setPlanServedOffline(slmOffline.status === 'slm-ready');
    } catch (error) {
      logger.error('Error generating emergency plan', { error });
      setPlanError(humanErrorMessage(error));
    } finally {
      setGeneratingPlan(false);
    }
  };

  const handleSavePlan = async () => {
    if (!emergencyPlan) return;
    // emergency_plans is a PROJECT sub-collection (the only ruled path). The
    // previous code fell back to a top-level `emergency_plans` when no project
    // was selected — a path with NO firestore rule → default-denied → the
    // life-safety plan was silently lost (the catch only logged). Require a
    // project so the write hits the ruled path and actually persists.
    if (!selectedProject) {
      setSaveError('Selecciona un proyecto para guardar el plan de emergencia.');
      return;
    }
    setSavingPlan(true);
    setSaveError(null);
    try {
      const docRef = await addDoc(
        collection(db, `projects/${selectedProject.id}/emergency_plans`),
        {
          title: `Plan de Emergencia - ${new Date().toLocaleDateString()}`,
          content: emergencyPlan,
          createdAt: serverTimestamp(),
          projectId: selectedProject.id,
          status: 'active',
        },
      );

      // Create Risk Node
      await addNode({
        type: NodeType.DOCUMENT,
        title: `Plan de Emergencia - ${new Date().toLocaleDateString()}`,
        description: `Plan de emergencia generado por IA para ${selectedProject.name}.`,
        tags: ['emergencia', 'plan', 'ia'],
        metadata: {
          documentId: docRef.id,
          content: emergencyPlan,
          projectId: selectedProject.id,
        },
        connections: [],
        projectId: selectedProject.id,
      });

      setEmergencyPlan(null);
    } catch (error) {
      // Surface the failure — a denied/failed write must NOT look like success.
      logger.error('Error saving emergency plan', { error });
      setSaveError('No se pudo guardar el plan. Reinténtalo; si persiste, avisa a tu administrador.');
    } finally {
      setSavingPlan(false);
    }
  };

  // Auto-trigger evacuation when seismic monitor detects a critical earthquake (≥4.5, ≤500km)
  useEffect(() => {
    if (!criticalAlert) return;
    const pid = selectedProject?.id;
    triggerEmergency('sismo', pid).catch((err) =>
      logger.error('Evacuation: auto seismic trigger failed', { err }),
    );
    if (pid) {
      addDoc(collection(db, `projects/${pid}/emergency_messages`), {
        type: 'seismic_auto',
        magnitude: criticalAlert.magnitude,
        place: criticalAlert.place,
        triggeredAt: serverTimestamp(),
        source: 'useSeismicMonitor',
      }).catch((err) => logger.error('Evacuation: seismic emergency_messages write failed', { err }));
    }
    runDynamicCalculation(`Sismo automático M${criticalAlert.magnitude} — ${criticalAlert.place}`);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [criticalAlert?.id]);

  // Auto-recalculate if nodes change (e.g. new incident reported)
  useEffect(() => {
    if (nodes.length > 0) {
      // Only recalculate if it's been at least 10 seconds since the last one to avoid spamming on load
      const now = new Date();
      if (!lastRecalculation || (now.getTime() - lastRecalculation.getTime() > 10000)) {
        runDynamicCalculationRef.current("Actualización de Red Neuronal (Nuevos Nodos)");
      }
    }
  }, [incidentNodes.length, emergencyNodes.length, nodes.length, lastRecalculation]);

  // Audit 2026-07-02 §3.1 bug 9: 'capacity'/'time' per route ('120
  // personas', '2.5 min', etc.) were invented literals with no real source
  // — removed rather than kept fabricated. `status` (blocked/clear) reads a
  // real field on the Gemini route response (`rutasBloqueadas`), but the
  // route id/name themselves (R1/R2/R3, "Ruta Principal Norte"...) are
  // illustrative placeholders — no engine in this repo names evacuation
  // routes that way yet (the real, named-node A* engine lives in
  // EvacuationRoutes.tsx / gridAStar.ts). The panel is labeled
  // "Referencial" below so it doesn't claim to be live route telemetry.
  const blockedRoutes = Array.isArray(aiRoute?.rutasBloqueadas) ? aiRoute.rutasBloqueadas : [];
  const routes = [
    { id: 'R1', name: 'Ruta Principal Norte', status: blockedRoutes.includes('R1') ? 'blocked' : 'clear' },
    { id: 'R2', name: 'Ruta Secundaria Sur', status: blockedRoutes.includes('R2') ? 'blocked' : 'clear' },
    { id: 'R3', name: 'Ruta de Emergencia Este', status: blockedRoutes.includes('R3') ? 'blocked' : 'clear' },
  ];

  const safeInstructions = Array.isArray(aiRoute?.instrucciones) ? aiRoute.instrucciones : [];

  const directionsCallback = useCallback((
    result: google.maps.DirectionsResult | null,
    status: google.maps.DirectionsStatus
  ) => {
    if (status === 'OK' && result) {
      setDirectionsResponse(result);
    } else {
      logger.error('Directions request failed', { status });
    }
  }, []);

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6 sm:space-y-8">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter flex items-center gap-2 sm:gap-3 leading-tight">
            <MapIcon className="w-6 h-6 sm:w-8 sm:h-8 text-emerald-500" />
            {t('evacuation.title', 'Mapa de Evacuación Dinámico')}
          </h1>
          <p className="text-[10px] sm:text-xs font-bold text-muted-token uppercase tracking-widest mt-1">
            {selectedProject
              ? t('evacuation.subtitle.project', { defaultValue: 'Plan de evacuación inteligente para: {{name}}', name: selectedProject.name })
              : t('evacuation.subtitle.default', 'Gestión de rutas adaptativas basadas en el Grafo de Conocimiento')}
          </p>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 sm:gap-3">
          <select
            aria-label="Tipo de emergencia manual"
            data-testid="evacuation-alarm-type"
            value={manualEmergencyType}
            onChange={(e) => setManualEmergencyType(e.target.value as ManualEmergencyType)}
            className="bg-surface border border-default-token text-primary-token px-3 py-2.5 rounded-xl font-bold text-[10px] uppercase tracking-wider"
          >
            {MANUAL_EMERGENCY_TYPES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="evacuation-manual-alarm-btn"
            onClick={() => void handleManualAlarm()}
            className={`flex items-center justify-center gap-2 border px-4 py-3 sm:py-2.5 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all active:scale-95 w-full sm:w-auto ${alarmActivatedAt ? 'bg-red-600/40 border-red-500 text-red-300' : 'bg-red-600/20 border-red-500/50 text-red-500 hover:bg-red-600/30'}`}
          >
            <AlertCircle className="w-4 h-4" />
            <span>{alarmActivatedAt ? `Alarma local ${alarmActivatedAt}` : 'Activar Alarma Manual'}</span>
          </button>
          {/* Brecha B — botón ya no se inhabilita offline si el SLM está
              cargado: `slmOffline.slmAvailable` reporta el flag
              `SLM_OFFLINE_ENABLED`. Cuando offline + slmAvailable,
              reetiquetamos a "Generar (offline)" para que el usuario
              sepa que la respuesta viene del modelo on-device. */}
          <button
            onClick={handleGenerateEmergencyPlan}
            disabled={
              generatingPlan || (!isOnline && !slmOffline.slmAvailable)
            }
            className={`flex items-center justify-center gap-2 bg-surface border border-default-token text-primary-token px-4 py-3 sm:py-2.5 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all active:scale-95 disabled:opacity-50 w-full sm:w-auto ${!isOnline && !slmOffline.slmAvailable ? 'cursor-not-allowed opacity-50' : 'hover:bg-elevated'}`}
          >
            {!isOnline && !slmOffline.slmAvailable ? (
              <WifiOff className="w-4 h-4" />
            ) : generatingPlan ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <FileText className="w-4 h-4" />
            )}
            <span>
              {!isOnline && !slmOffline.slmAvailable
                ? 'Requiere Conexión'
                : !isOnline && slmOffline.slmAvailable
                  ? 'Generar Plan (offline)'
                  : 'Generar Plan de Emergencia (PE)'}
            </span>
          </button>
          <button
            onClick={() => runDynamicCalculation()}
            disabled={calculating || !isOnline}
            title={!isOnline ? 'Recálculo de ruta por IA requiere conexión' : undefined}
            className={`flex items-center justify-center gap-2 text-white px-4 py-3 sm:py-2.5 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all shadow-lg active:scale-95 disabled:opacity-50 w-full sm:w-auto ${!isOnline ? 'bg-elevated text-muted-token cursor-not-allowed shadow-none' : 'bg-emerald-500 hover:bg-emerald-600 shadow-emerald-500/20'}`}
          >
            {!isOnline ? <WifiOff className="w-4 h-4" /> : calculating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Zap className="w-4 h-4" />}
            <span>{!isOnline ? 'Requiere Conexión' : 'Recalcular Ruta'}</span>
          </button>
        </div>
      </div>

      {zkSummary.total > 0 && (
        <div
          data-testid="evacuation-zk-summary"
          className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-default-token bg-white dark:bg-zinc-900/60 px-4 py-2.5 text-xs text-secondary-token"
        >
          <span className="font-black uppercase tracking-wider text-primary-token">
            Grafo ZK de evacuación:
          </span>
          <span>Protocolos: {zkSummary.protocols}</span>
          <span>Despachos rescate/Medevac: {zkSummary.dispatches}</span>
          <span>Puntos/Vías seguras: {zkSummary.safeSites}</span>
        </div>
      )}

      {alarmError && (
        <div
          role="alert"
          data-testid="evacuation-alarm-error"
          className="p-3 rounded-xl border border-red-500/40 bg-red-500/10 text-red-300 text-xs font-bold"
        >
          {humanErrorMessage(alarmError)}
        </div>
      )}

      {emergencyDeliveryStatus && (
        <div
          role="status"
          aria-live="assertive"
          data-testid="evacuation-delivery-status"
          className={`p-3 rounded-xl border text-xs font-black uppercase tracking-wider ${
            emergencyDeliveryStatus.status === 'accepted'
              ? emergencyDeliveryStatus.ack?.delivered === false
                ? 'border-amber-500/50 bg-amber-500/10 text-amber-300'
                : 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300'
              : emergencyDeliveryStatus.status === 'failed'
                ? 'border-red-500/50 bg-red-500/10 text-red-300'
                : 'border-amber-500/50 bg-amber-500/10 text-amber-300'
          }`}
        >
          {emergencyDeliveryStatus.status === 'accepted'
            ? emergencyDeliveryStatus.ack?.delivered === false
              ? 'Alarma aceptada por servidor; entrega a supervisor no confirmada.'
              : 'Alarma confirmada por servidor.'
            : emergencyDeliveryStatus.status === 'failed'
              ? `Alarma no confirmada. ${humanErrorMessage(emergencyDeliveryStatus.error)}`
              : 'Alarma pendiente de confirmación del servidor.'}
        </div>
      )}

      {planError && (
        <div
          role="alert"
          data-testid="evacuation-plan-error"
          className="p-3 rounded-xl border border-rose-500/40 bg-rose-500/10 text-rose-300 text-xs font-bold"
        >
          {humanErrorMessage(planError)}
        </div>
      )}

      {/* Emergency Plan Modal */}
      <AnimatePresence>
        {emergencyPlan && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/90 backdrop-blur-xl">
            <motion.div
              initial={{ opacity: 0, scale: 0.9, y: 40 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 40 }}
              className="bg-surface border border-default-token rounded-[40px] w-full max-w-3xl max-h-[85vh] overflow-hidden flex flex-col shadow-2xl"
            >
              <div className="p-8 border-b border-default-token flex justify-between items-center bg-gradient-to-r from-rose-500/10 to-transparent">
                <div className="flex items-center gap-4">
                  <div className="w-12 h-12 rounded-2xl bg-rose-500/20 flex items-center justify-center text-rose-400">
                    <Shield className="w-6 h-6" />
                  </div>
                  <div>
                    <h2 className="text-xl font-black text-primary-token uppercase tracking-tighter">{t('evacuation.plan.title', 'Plan de Emergencia (PE)')}</h2>
                    <p className="text-[10px] font-bold text-rose-500 uppercase tracking-widest flex items-center gap-2">
                      <span>Generado por El Guardián AI</span>
                      {/* Brecha B — badge SLM. Sólo aparece si el plan
                          actual fue servido por el modelo on-device.
                          La cita normativa explicita la base científica
                          (DS 594 / Ley 16.744 / NCh 2245) — regla del
                          usuario: recommendations con bases científicas. */}
                      {planServedOffline && (
                        <span
                          data-testid="evacuation-plan-offline-badge"
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/30 text-[9px] font-black uppercase tracking-widest"
                        >
                          <WifiOff className="w-3 h-3" />
                          Modo Offline · TinyLlama
                        </span>
                      )}
                    </p>
                    {planServedOffline && (
                      <p className="text-[10px] text-amber-400/80 mt-1 leading-snug">
                        Generado en device (SLM). Validar contra DS 594,
                        Ley 16.744 y NCh 2245 antes de uso operativo.
                      </p>
                    )}
                  </div>
                </div>
                <button
                  onClick={() => setEmergencyPlan(null)}
                  className="p-3 hover:bg-elevated rounded-full transition-colors text-muted-token hover:text-primary-token"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-10 custom-scrollbar">
                <div className="prose prose-invert max-w-none">
                  <div className="whitespace-pre-wrap font-sans text-secondary-token leading-relaxed text-lg">
                    {emergencyPlan}
                  </div>
                </div>
              </div>

              <div className="p-8 border-t border-default-token bg-elevated flex justify-end gap-4">
                <button
                  onClick={() => setEmergencyPlan(null)}
                  className="px-6 py-3 rounded-xl border border-default-token text-primary-token font-bold text-xs uppercase tracking-wider hover:bg-elevated transition-colors"
                >
                  Cancelar
                </button>
                <button
                  onClick={handleSavePlan}
                  disabled={savingPlan}
                  className="px-8 py-4 rounded-2xl bg-rose-500 text-white font-black text-[10px] uppercase tracking-widest hover:bg-rose-400 transition-all flex items-center gap-2 shadow-lg shadow-rose-500/20 disabled:opacity-50"
                >
                  {savingPlan ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                  {savingPlan ? 'Guardando...' : 'Guardar Plan'}
                </button>
              </div>
              {!selectedProject && (
                <p className="mt-2 text-[11px] text-amber-300/90 text-right">
                  Selecciona un proyecto para poder guardar el plan.
                </p>
              )}
              {saveError && (
                <p className="mt-2 text-[11px] text-rose-300 text-right" role="alert">
                  {humanErrorMessage(saveError)}
                </p>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        <div className="lg:col-span-2 space-y-6">
          <div className="bg-elevated border border-default-token rounded-[40px] overflow-hidden relative min-h-[600px] group shadow-2xl w-full max-w-full min-w-0">
            {isLoaded ? (
              <GoogleMap
                mapContainerStyle={containerStyle}
                center={defaultCenter}
                zoom={16}
                onLoad={onLoad}
                onUnmount={onUnmount}
                options={{
                  disableDefaultUI: true,
                  zoomControl: true,
                  mapId: 'e4252f20d6f4d314', // Optional: Use a custom map ID for styling
                  styles: [
                    { elementType: "geometry", stylers: [{ color: "#242f3e" }] },
                    { elementType: "labels.text.stroke", stylers: [{ color: "#242f3e" }] },
                    { elementType: "labels.text.fill", stylers: [{ color: "#746855" }] },
                    {
                      featureType: "administrative.locality",
                      elementType: "labels.text.fill",
                      stylers: [{ color: "#d59563" }],
                    },
                    {
                      featureType: "poi",
                      elementType: "labels.text.fill",
                      stylers: [{ color: "#d59563" }],
                    },
                    {
                      featureType: "poi.park",
                      elementType: "geometry",
                      stylers: [{ color: "#263c3f" }],
                    },
                    {
                      featureType: "poi.park",
                      elementType: "labels.text.fill",
                      stylers: [{ color: "#6b9a76" }],
                    },
                    {
                      featureType: "road",
                      elementType: "geometry",
                      stylers: [{ color: "#38414e" }],
                    },
                    {
                      featureType: "road",
                      elementType: "geometry.stroke",
                      stylers: [{ color: "#212a37" }],
                    },
                    {
                      featureType: "road",
                      elementType: "labels.text.fill",
                      stylers: [{ color: "#9ca5b3" }],
                    },
                    {
                      featureType: "road.highway",
                      elementType: "geometry",
                      stylers: [{ color: "#746855" }],
                    },
                    {
                      featureType: "road.highway",
                      elementType: "geometry.stroke",
                      stylers: [{ color: "#1f2835" }],
                    },
                    {
                      featureType: "road.highway",
                      elementType: "labels.text.fill",
                      stylers: [{ color: "#f3d19c" }],
                    },
                    {
                      featureType: "transit",
                      elementType: "geometry",
                      stylers: [{ color: "#2f3948" }],
                    },
                    {
                      featureType: "transit.station",
                      elementType: "labels.text.fill",
                      stylers: [{ color: "#d59563" }],
                    },
                    {
                      featureType: "water",
                      elementType: "geometry",
                      stylers: [{ color: "#17263c" }],
                    },
                    {
                      featureType: "water",
                      elementType: "labels.text.fill",
                      stylers: [{ color: "#515c6d" }],
                    },
                    {
                      featureType: "water",
                      elementType: "labels.text.stroke",
                      stylers: [{ color: "#17263c" }],
                    },
                  ],
                }}
              >
                {/* Emergency Nodes Overlay */}
                {aiRoute?.startPoint && aiRoute?.endPoint && !directionsResponse && (
                  <DirectionsService
                    options={{
                      origin: aiRoute.startPoint,
                      destination: aiRoute.endPoint,
                      travelMode: google.maps.TravelMode.WALKING,
                    }}
                    callback={directionsCallback}
                  />
                )}

                {directionsResponse && (
                  <DirectionsRenderer
                    directions={directionsResponse}
                    options={{
                      polylineOptions: {
                        strokeColor: aiRoute?.nivelAlerta === 'Rojo' ? '#ef4444' : '#10b981',
                        strokeWeight: 6,
                        strokeOpacity: 0.8,
                      },
                      suppressMarkers: false,
                    }}
                  />
                )}

                {emergencyNodes.slice(0, 5).map((node, i) => (
                  <OverlayView
                    key={node.id}
                    position={{ lat: node.metadata.lat, lng: node.metadata.lng }}
                    mapPaneName={OverlayView.OVERLAY_MOUSE_TARGET}
                  >
                    <motion.div
                      initial={{ opacity: 0, scale: 0 }}
                      animate={{ opacity: 1, scale: 1 }}
                      transition={{ delay: i * 0.1 }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto group/node"
                    >
                      <div className="relative">
                        <div className="w-4 h-4 rounded-full bg-emerald-500 animate-ping absolute inset-0 opacity-50" />
                        <div className="w-4 h-4 rounded-full bg-emerald-500 relative border-2 border-white shadow-lg shadow-emerald-500/50 cursor-pointer" />

                        <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 opacity-0 group-hover/node:opacity-100 transition-opacity whitespace-nowrap">
                          <div className="bg-surface/90 backdrop-blur-md border border-default-token p-3 rounded-xl shadow-2xl">
                            <p className="text-[10px] font-black text-primary-token uppercase tracking-widest">{node.title}</p>
                            <p className="text-[8px] text-secondary-token uppercase tracking-widest mt-0.5">{node.type}</p>
                          </div>
                        </div>
                      </div>
                    </motion.div>
                  </OverlayView>
                ))}

                {incidentNodes.map((node, _i) => (
                  <OverlayView
                    key={node.id}
                    position={{ lat: node.metadata?.lat || defaultCenter.lat, lng: node.metadata?.lng || defaultCenter.lng }}
                    mapPaneName={OverlayView.OVERLAY_MOUSE_TARGET}
                  >
                    <motion.div
                      initial={{ opacity: 0, scale: 0 }}
                      animate={{ opacity: 1, scale: 1 }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 pointer-events-auto"
                    >
                      <div className="relative">
                        <div className="w-12 h-12 rounded-full bg-rose-500 animate-ping absolute -inset-4 opacity-30" />
                        <div className="w-8 h-8 rounded-full bg-rose-500 flex items-center justify-center text-white border-2 border-white shadow-xl shadow-rose-500/50">
                          <AlertCircle className="w-5 h-5" />
                        </div>
                        <div className="absolute top-full left-1/2 -translate-x-1/2 mt-2">
                          <div className="bg-rose-500 text-white px-3 py-1 rounded-lg text-[10px] font-black uppercase tracking-widest whitespace-nowrap shadow-xl">
                            {node.title}
                          </div>
                        </div>
                      </div>
                    </motion.div>
                  </OverlayView>
                ))}
              </GoogleMap>
            ) : (
              <div className="w-full h-full flex items-center justify-center bg-surface">
                <Loader2 className="w-8 h-8 text-emerald-500 animate-spin" />
              </div>
            )}

            <div className="absolute inset-0 bg-gradient-to-t from-zinc-950 via-transparent to-transparent pointer-events-none" />

            {/* Map Controls */}
            <div className="absolute top-6 right-6 flex flex-col gap-2 z-20">
              <button
                onClick={() => map?.setZoom((map.getZoom() || 15) + 1)}
                className="w-12 h-12 bg-surface/80 backdrop-blur-xl border border-default-token rounded-2xl flex items-center justify-center text-primary-token hover:bg-elevated transition-all shadow-xl"
              >
                <Plus className="w-6 h-6" />
              </button>
              <button
                onClick={() => map?.setZoom((map.getZoom() || 15) - 1)}
                className="w-12 h-12 bg-surface/80 backdrop-blur-xl border border-default-token rounded-2xl flex items-center justify-center text-primary-token hover:bg-elevated transition-all shadow-xl"
              >
                <Minus className="w-6 h-6" />
              </button>
            </div>

            {/* Map Overlay Info */}
            <div className="absolute bottom-4 sm:bottom-8 left-4 sm:left-8 right-4 sm:right-8 flex flex-col md:flex-row items-start md:items-end justify-between gap-4 z-20">
              <div className="bg-surface/80 backdrop-blur-xl border border-default-token p-4 sm:p-6 rounded-[24px] sm:rounded-[32px] w-full md:max-w-sm shadow-2xl">
                <div className="flex items-center gap-3 mb-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-500/20 flex items-center justify-center text-emerald-500 border border-emerald-500/20">
                    <MapPin className="w-5 h-5" />
                  </div>
                  <div>
                    <span className="text-[10px] font-black text-muted-token uppercase tracking-[0.2em]">Punto de Encuentro Óptimo</span>
                    <h4 data-testid="evacuation-meeting-point" className="text-primary-token font-black uppercase tracking-tight">
                      {aiRoute?.puntoEncuentroNombre || (calculating ? 'Calculando...' : 'Sin ruta disponible')}
                    </h4>
                  </div>
                </div>
                <p data-testid="evacuation-primary-instruction" className="text-secondary-token text-xs leading-relaxed font-medium">
                  {safeInstructions[0] ||
                    (calculating
                      ? 'El Guardián está analizando la red de nodos para determinar la salida más segura.'
                      : 'Sin ruta estructurada disponible. Usa Recalcular Ruta o sigue la señalización física de evacuación.')}
                </p>
              </div>

              <div className="flex flex-col items-end gap-4 w-full md:w-auto">
                <div className="bg-surface/80 backdrop-blur-xl border border-default-token p-4 rounded-2xl flex items-center justify-between md:justify-end gap-4 shadow-2xl w-full md:w-auto">
                  <div className="text-right">
                    <p className="text-[8px] font-black text-muted-token uppercase tracking-widest">Tiempo Estimado</p>
                    <p data-testid="evacuation-eta" className="text-xl font-black text-primary-token tracking-tighter">{aiRoute?.tiempoEstimado || '--:--'}</p>
                  </div>
                  <div className="w-12 h-12 bg-emerald-500 rounded-2xl flex items-center justify-center shadow-lg shadow-emerald-500/20">
                    <Shield className="w-6 h-6 text-white" />
                  </div>
                </div>
              </div>
            </div>
          </div>

          <AnimatePresence>
            {aiRoute && safeInstructions.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                className="bg-elevated border border-default-token rounded-3xl p-8 space-y-6"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-xl font-black text-primary-token uppercase tracking-tight flex items-center gap-3">
                    <Navigation className="w-6 h-6 text-blue-500" />
                    Instrucciones de Evacuación
                  </h3>
                  <div className={`px-4 py-1.5 rounded-full text-[10px] font-black uppercase tracking-widest ${
                    aiRoute?.nivelAlerta === 'Rojo' ? 'bg-rose-500 text-white' :
                    aiRoute?.nivelAlerta === 'Amarillo' ? 'bg-amber-500 text-black' :
                    'bg-emerald-500 text-white'
                  }`}>
                    Alerta: {aiRoute?.nivelAlerta ?? 'Amarillo'}
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4" data-testid="evacuation-instructions-list">
                  {safeInstructions.map((step: string, i: number) => (
                    <div key={i} className="flex items-start gap-4 p-4 rounded-2xl bg-elevated border border-default-token">
                      <div className="w-8 h-8 rounded-lg bg-elevated flex items-center justify-center text-muted-token font-black text-xs shrink-0">
                        {i + 1}
                      </div>
                      <p className="text-secondary-token text-sm leading-relaxed font-medium">{step}</p>
                    </div>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Routes & Status */}
        <div className="space-y-6">
          <div className="bg-elevated border border-default-token rounded-[32px] p-8 shadow-xl">
            <div className="flex items-center justify-between mb-1 gap-3">
              <h3 className="text-xl font-black text-primary-token flex items-center gap-3 uppercase tracking-tight">
                <Navigation className="w-6 h-6 text-indigo-500" />
                Rutas Disponibles
              </h3>
              <span className="px-2 py-1 rounded-lg text-[8px] font-black uppercase tracking-widest bg-elevated border border-default-token text-muted-token shrink-0">
                Referencial
              </span>
            </div>
            <p className="text-[10px] text-muted-token mb-6 leading-relaxed">
              Nombres de ruta ilustrativos — no provienen de un catastro de rutas con nombre. El estado (despejada/obstruida) sí refleja la última respuesta del motor de rutas.
            </p>
            <div className="space-y-4">
              {routes.map((route) => (
                <button
                  key={route.id}
                  onClick={() => setActiveRoute(route.id)}
                  className={`w-full text-left p-5 rounded-2xl border transition-all group relative overflow-hidden ${
                    activeRoute === route.id
                      ? 'bg-emerald-500/10 border-emerald-500/50'
                      : 'bg-elevated border-default-token hover:border-strong-token'
                  }`}
                >
                  {route.status === 'blocked' && (
                    <div className="absolute inset-0 bg-rose-500/5 backdrop-blur-[1px] pointer-events-none" />
                  )}
                  <div className="relative z-10">
                    <div className="flex items-center justify-between mb-3">
                      <span className="text-[10px] font-black text-muted-token uppercase tracking-[0.2em]">{route.id}</span>
                      <span className={`px-3 py-1 rounded-lg text-[8px] font-black uppercase tracking-widest ${
                        route.status === 'clear' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-rose-500/10 text-rose-500'
                      }`}>
                        {route.status === 'clear' ? 'Despejada' : 'Obstruida'}
                      </span>
                    </div>
                    <h4 className="font-black text-primary-token group-hover:text-emerald-400 transition-colors uppercase tracking-tight">{route.name}</h4>
                  </div>
                </button>
              ))}
            </div>
          </div>

          <div className="bg-elevated border border-default-token rounded-[32px] p-8 shadow-xl">
            <h3 className="text-xl font-black text-primary-token mb-6 flex items-center gap-3 uppercase tracking-tight">
              <Shield className="w-6 h-6 text-amber-500" />
              Estado Crítico
            </h3>
            {/* Audit 2026-07-02 §3.1 bug 8: this panel used to hardcode
                'Sensores de Humo'/'Luces de Emergencia'/'Red de Incendio' as
                'Online' unconditionally — there is no real sensor telemetry
                feed wired into the app (no IoT ingestion for smoke/fire
                sensors exists yet). Honest-empty: gray "no telemetry
                connected" state instead of a fabricated green "Online".
                TODO(sprint-N): wire real sensor telemetry (fire/smoke IoT
                ingestion) once the hardware integration exists; see
                docs/stubs-inventory.md. */}
            <div className="space-y-6">
              {[
                { label: 'Sensores de Humo' },
                { label: 'Luces de Emergencia' },
                { label: 'Rociadores' },
                { label: 'Red de Incendio' },
              ].map((item, i) => (
                <div key={i} className="flex items-center justify-between">
                  <span className="text-sm font-bold text-secondary-token uppercase tracking-tight">{item.label}</span>
                  <div className="flex items-center gap-2">
                    <div className="w-1.5 h-1.5 rounded-full bg-zinc-500" />
                    <span className="text-[10px] font-black uppercase tracking-widest text-zinc-500">Sin telemetría</span>
                  </div>
                </div>
              ))}
            </div>
            <p className="mt-6 text-[10px] text-muted-token leading-relaxed">
              La integración de sensores de campo (humo, red de incendio) está pendiente. Este panel mostrará estado en vivo cuando esa fuente exista.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
