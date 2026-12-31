import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { logger } from '../utils/logger';
import { useToast } from '../hooks/useToast';
import { ToastContainer } from '../components/shared/ToastContainer';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Activity,
  Wind,
  ThermometerSun,
  AlertTriangle,
  MapPin,
} from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { useUniversalKnowledge } from '../contexts/UniversalKnowledgeContext';
import { NodeType, type RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { useFirestoreCollection } from '../hooks/useFirestoreCollection';
import { collection, addDoc, serverTimestamp, orderBy, limit, where } from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../services/firebase';
import { publishSensorEvent } from '../services/sensorBus/publishSensorEvent';
import {
  DEFAULT_HR_WINDOW_OPTIONS,
  evaluateHeartRateWindow,
  type HeartRateSample,
} from '../services/sensorBus/heartRateWindow';
import {
  decideEngine,
  getDecisionClient,
  isShadowModeEnabled,
  reportShadowIfDivergent,
} from '../services/device/engineRouter';
import type { HeartRateResult } from '../workers/decisionWasmProtocol';
import { DigitalTwin } from '../components/telemetry/DigitalTwin';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { PremiumFeatureGuard } from '../components/shared/PremiumFeatureGuard';
import { useEmergency } from '../contexts/EmergencyContext';
import { set } from 'idb-keyval';

import { generateRealisticIoTEvent } from '../services/geminiService';
import { getHealthAdapter } from '../services/health';

import { ZoneAtmospherePanel } from '../components/telemetry/ZoneAtmospherePanel';
import { AggregateTelemetryPanel } from '../components/telemetry/AggregateTelemetryPanel';
import { selectGasReadings } from '../components/telemetry/gasReadings';
import { evaluateGasTelemetry } from '../services/workPermits/gasGate';
import { ActiveAlertsList } from '../components/telemetry/ActiveAlertsList';
import { generateDikeNode } from '../services/zettelkasten/bernoulli/dikeHydrostaticMonitor';
import { generateMicroWindNode } from '../services/zettelkasten/bernoulli/microWindEnergy';
import { writeNodesDebounced } from '../services/zettelkasten/persistence/writeNode';
import {
  WeatherAndSeismicPanels,
  type Earthquake,
} from '../components/telemetry/WeatherAndSeismicPanels';
import { IoTEventsFeed, type IoTEvent } from '../components/telemetry/IoTEventsFeed';
import { buildSimulatedIoTEvent } from '../components/telemetry/simulatedEvent';
import { WearablesPanel, type FitnessData } from '../components/telemetry/WearablesPanel';
import { WebhookModal } from '../components/telemetry/WebhookModal';
import { mapIoTEventsToTwinState } from '../components/telemetry/twinStateMapper';
import { buildWebhookCurlCommand } from '../components/telemetry/webhookCommand';
import { apiAuthHeader } from '../lib/apiAuth';
import { randomId } from '../utils/randomId';
import { usgsEarthquakeAdapter } from '../services/external';
import { processProjectSeismicEvent } from '../services/emergency/seismicEmergencyPolicy';

export const TELEMETRY_IOT_ZK_KINDS = new Set([
  'sensor-iot-co',
  'sensor-iot-co2',
  'sensor-iot-h2s',
  'sensor-iot-o2',
  'sensor-iot-lel',
  'sensor-iot-pm25',
  'sensor-iot-pm10',
  'sensor-iot-noise',
  'sensor-iot-vibration',
  'sensor-iot-temperatura',
  'sensor-iot-humedad',
  'sensor-iot-presion',
  'sensor-iot-flujo',
  'sensor-iot-piezometro',
  'sensor-iot-uv',
  'sensor-iot-radiacion',
]);

export const TELEMETRY_ENV_ZK_KINDS = new Set([
  'air-quality-pm10',
  'air-quality-pm25',
  'air-quality-co',
  'air-quality-so2',
  'air-quality-no2',
  'air-quality-o3',
  'humidity-extreme',
  'pressure-anomaly-baro',
  'noise-environmental',
  'vibration-environmental',
  'lel-proximity-warning',
]);

export const TELEMETRY_GEOHAZARD_ZK_KINDS = new Set([
  'soil-moisture-saturation',
  'frost-heave-zone',
  'icefall-zone',
  'rockfall-zone',
  'sinkhole-detected',
  'permafrost-thaw',
]);

export interface TelemetryZkSummary {
  iotSensors: number;
  environmental: number;
  geohazards: number;
  total: number;
}

export function summarizeTelemetryZkNodes(
  nodes: readonly RiskNode[],
  projectId?: string | null,
): TelemetryZkSummary {
  if (!projectId) {
    return { iotSensors: 0, environmental: 0, geohazards: 0, total: 0 };
  }
  let iotSensors = 0;
  let environmental = 0;
  let geohazards = 0;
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
    if (TELEMETRY_IOT_ZK_KINDS.has(resolved)) iotSensors += 1;
    else if (TELEMETRY_ENV_ZK_KINDS.has(resolved)) environmental += 1;
    else if (TELEMETRY_GEOHAZARD_ZK_KINDS.has(resolved)) geohazards += 1;
  }
  return {
    iotSensors,
    environmental,
    geohazards,
    total: iotSensors + environmental + geohazards,
  };
}

export function Telemetry() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const { nodes: zkNodes = [], addNode } = useRiskEngine();
  const { environment } = useUniversalKnowledge();
  const zkSummary = useMemo(
    () => summarizeTelemetryZkNodes(zkNodes, selectedProject?.id ?? null),
    [zkNodes, selectedProject?.id],
  );
  const [earthquakes, setEarthquakes] = useState<Earthquake[]>([]);
  const [loading, setLoading] = useState(true);
  const [alerts, setAlerts] = useState<string[]>([]);
  const [showWebhookModal, setShowWebhookModal] = useState(false);
  const [copied, setCopied] = useState(false);
  const [simulatingIoT, setSimulatingIoT] = useState(false);
  // Client-side demo events ONLY. Never persisted to telemetry_events, never
  // fed to triggerEmergency / the Digital-Twin. See handleSimulateIoT below.
  const [simulatedEvents, setSimulatedEvents] = useState<IoTEvent[]>([]);
  const [fitnessData, setFitnessData] = useState<FitnessData>({ heartRate: null, steps: null, lastSync: null });
  const [isConnectingFit, setIsConnectingFit] = useState(false);
  const [fitTokens, setFitTokens] = useState<any>(null);
  const isOnline = useOnlineStatus();
  const { triggerEmergency } = useEmergency();
  const { toasts, show: showToast, dismiss } = useToast();
  const triggeredEarthquakeKeys = useRef(new Set<string>());
  /** Sustained-window buffer for BLE heart-rate readings (P0 VIDA). */
  const hrWindowRef = useRef<HeartRateSample[]>([]);
  /** AbortController for active BLE heart-rate engine evaluations (unmount/disconnect). */
  const bleAbortRef = useRef<AbortController | null>(null);
  /**
   * Serialized evaluation chain for BLE heart-rate samples.
   *
   * The dual client accepts ONE request at a time (`decision_busy` on
   * overlap). BLE notifications arrive ~1/s and a WASM evaluation is async,
   * so two readings can overlap. Without this chain the second reading would
   * hit `decision_busy`, fall back to TS on the STALE window, and then the
   * first (late) WASM result would overwrite the window — dropping a
   * clinically relevant reading. Chaining guarantees every sample is
   * evaluated against the window published by the previous sample, in order.
   */
  const hrEvalChainRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    return () => {
      bleAbortRef.current?.abort();
      bleAbortRef.current = null;
    };
  }, []);


  // Bucket B.3 — Dike hydrostatic monitor (DS 248/2007, Resolución 1500 SERNAGEOMIN).
  const [dikeHeight, setDikeHeight] = useState<number | ''>(15);
  const [dikePerimeter, setDikePerimeter] = useState<number | ''>(800);
  const [piezoDepth, setPiezoDepth] = useState<number | ''>(10);
  const [piezoPressureKpa, setPiezoPressureKpa] = useState<number | ''>(110);
  const [dikeStatus, setDikeStatus] = useState<string | null>(null);

  // Sprint 25 Bucket NN — Micro-wind energy (Betz · IEC 61400-2).
  const [microWindKmh, setMicroWindKmh] = useState<number | ''>(20);
  const [turbineHeightM, setTurbineHeightM] = useState<number | ''>(8);
  const [rotorAreaM2, setRotorAreaM2] = useState<number | ''>(1.5);
  const microWindResult = useMemo(() => {
    const w = Number(microWindKmh);
    const h = Number(turbineHeightM);
    const a = Number(rotorAreaM2);
    if (w <= 0 || h <= 0 || a <= 0) return null;
    // Funnel factor heurístico por altura (más altura → menos turbulencia, más laminar).
    const funnelFactor = h >= 10 ? 1.2 : 1.0;
    const node = generateMicroWindNode(
      { id: `wind-site-h${h}`, funnelFactor, rotorAreaM2: a },
      { windKmh: w },
    );
    // P_W → kWh/día = P_W * 24h / 1000
    const powerW = node?.metadata?.powerW as number | undefined;
    const kwhPerDay = powerW ? (powerW * 24) / 1000 : 0;
    return { node, kwhPerDay, powerW: powerW ?? 0 };
  }, [microWindKmh, turbineHeightM, rotorAreaM2, selectedProject?.id]);

  useEffect(() => {
    const projectId = selectedProject?.id;
    if (!projectId || !microWindResult?.node) return;
    logger.info('zettelkasten:micro-wind', { node: microWindResult.node });
    writeNodesDebounced([microWindResult.node], { projectId });
  }, [microWindResult, microWindKmh, turbineHeightM, rotorAreaM2, selectedProject?.id]);

  const handleDikeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const projectId = selectedProject?.id;
    if (!projectId) {
      setDikeStatus('Selecciona un proyecto antes de evaluar.');
      return;
    }
    const h = Number(dikeHeight);
    const depth = Number(piezoDepth);
    const pressurePa = Number(piezoPressureKpa) * 1000;
    if (h <= 0 || depth <= 0 || pressurePa <= 0) {
      setDikeStatus('Datos inválidos.');
      return;
    }
    const node = generateDikeNode(
      { id: `dike-${selectedProject?.name ?? projectId}`, heightM: h, fluidDensityKgM3: 1500 },
      [{ id: `piezo-1`, depthM: depth, measuredPressurePa: pressurePa }],
    );
    if (node) {
      writeNodesDebounced([node], { projectId });
      setDikeStatus(`Anomalía piezométrica detectada (severidad: ${node.severity}). Nodo enviado al Zettelkasten.`);
    } else {
      setDikeStatus(`Lectura dentro de tolerancia (perímetro ${dikePerimeter} m). Sin alerta.`);
    }
  };

  // Life-safety rules must use the selected faena's real coordinates. Falling
  // back to Santiago would make a project elsewhere inherit Santiago alerts.
  const projectCoordinates = selectedProject?.coordinates ?? selectedProject?.geo;
  const projectLat = projectCoordinates?.lat;
  const projectLng = projectCoordinates?.lng;
  const projectLocation = useMemo(() => {
    if (
      !Number.isFinite(projectLat) ||
      !Number.isFinite(projectLng)
    ) {
      return null;
    }
    return { lat: projectLat as number, lng: projectLng as number };
  }, [projectLat, projectLng]);

  const weather = environment?.weather;

  // Fetch IoT Events — [P0][seguridad] scoped to the SELECTED project. A
  // supervisor must never see another project's telemetry: the atmospheric
  // verdict (gas gate) would use foreign sensors and leak cross-tenant data.
  // No selected project → no global fallback; read nothing (empty list).
  const iotEventsQuery = useMemo(() => {
    const projectId = selectedProject?.id;
    return projectId
      ? [where('projectId', '==', projectId), orderBy('timestamp', 'desc'), limit(10)]
      : [orderBy('timestamp', 'desc'), limit(10), where('projectId', '==', '__none__')];
  }, [selectedProject?.id]);

  const { data: iotEvents } = useFirestoreCollection<IoTEvent>(
    'telemetry_events',
    iotEventsQuery
  );

  // Real zone-atmosphere verdict from the canonical gasGate engine (same O₂/LEL
  // thresholds as the confined-space permit gate). Replaces the old game HUD.
  // Only real telemetry_events feed this — simulated demo events do not.
  const gasResult = useMemo(
    () => evaluateGasTelemetry(selectGasReadings(iotEvents), Date.now()),
    [iotEvents]
  );

  const handleConnectBluetooth = async () => {
    try {
      const nav = navigator as any;
      if (!nav.bluetooth) {
        setAlerts(prev => [...prev, 'Web Bluetooth API no está soportada en este navegador. Usa Chrome o Edge.']);
        return;
      }

      setIsConnectingFit(true);
      const device = await nav.bluetooth.requestDevice({
        filters: [{ services: ['heart_rate'] }],
        optionalServices: ['battery_service']
      });

      const server = await device.gatt?.connect();
      if (!server) throw new Error('No se pudo conectar al GATT server');

      const service = await server.getPrimaryService('heart_rate');
      const characteristic = await service.getCharacteristic('heart_rate_measurement');

      await characteristic.startNotifications();

      bleAbortRef.current?.abort();
      const bleAbort = new AbortController();
      bleAbortRef.current = bleAbort;
      device.addEventListener?.('gattserverdisconnected', () => {
        bleAbort.abort();
      });

      characteristic.addEventListener('characteristicvaluechanged', (event: any) => {
        if (bleAbort.signal.aborted) return;
        const value = event.target.value;
        // Heart Rate Measurement format:
        // Flags (8 bits) + Heart Rate Measurement Value (8 or 16 bits)
        const flags = value.getUint8(0);
        const format = flags & 0x01;
        let heartRate;
        if (format === 0) {
          heartRate = value.getUint8(1);
        } else {
          heartRate = value.getUint16(1, true); // true for little-endian
        }

        setFitnessData(prev => ({
          ...prev,
          heartRate,
          lastSync: new Date()
        }));

        // [P0][VIDA] Cardiac alerts reach the safety system. Previously a
        // single >120 bpm sample only appended local text; it never reached
        // the sensorBus (so manDown/correlation rules never saw it), never
        // persisted, and escalated on ONE sample (artifact-prone). Now:
        //  1. the clinical window kernel CONFIRMS sustained elevation before
        //     escalation (single critical ceiling still escalates at once);
        //  2. every reading is published to the sensorBus so correlation
        //     rules (hr+gas, noise+hr) and supervisor escalation can fire;
        //  3. the local alert mirrors the confirmed severity.
        const sample = { bpm: heartRate, atMs: Date.now() };
        const publishVerdict = (
          verdict: { severity: 'info' | 'warning' | 'critical'; window: HeartRateSample[] },
          engine: 'wasm' | 'typescript',
          reason: string,
          engineVersion?: string,
        ) => {
          hrWindowRef.current = verdict.window;

          publishSensorEvent({
            kind: 'heart_rate',
            severity: verdict.severity,
            workerUid: auth.currentUser?.uid ?? null,
            projectId: selectedProject?.id ?? null,
            value: heartRate,
            unit: 'bpm',
            meta: {
              source: 'TelemetryBLE',
              sustained: verdict.severity !== 'info',
              windowMs: hrWindowRef.current.length,
              engine,
              reason,
              ...(engineVersion ? { engineVersion } : {}),
            },
          });

          if (verdict.severity !== 'info') {
            const level = verdict.severity === 'critical' ? 'Crítica' : 'Elevada';
            const msg = `Alerta BLE: Ritmo cardíaco ${level} (${heartRate} bpm, confirmado por ${hrWindowRef.current.length} lecturas).`;
            setAlerts(prev => (prev.includes(msg) ? prev : [...prev, msg]));
          }
        };

        const engineDecision = decideEngine('heart-rate');
        if (engineDecision.engine === 'wasm') {
          const client = getDecisionClient('heart-rate');
          if (client) {
            // Serialize: each sample is evaluated against the window the
            // previous sample published (see hrEvalChainRef).
            hrEvalChainRef.current = hrEvalChainRef.current
              .then(() => {
                if (bleAbort.signal.aborted) return undefined;
                const snapshotWindow = hrWindowRef.current;
                return client
                  .evaluate(
                    {
                      kernel: 'heart-rate',
                      window: snapshotWindow,
                      sample,
                      options: DEFAULT_HR_WINDOW_OPTIONS,
                    },
                    { signal: bleAbort.signal },
                  )
                  .then((outcome) => {
                    if (bleAbort.signal.aborted) return;
                    const hrRes = outcome.result as HeartRateResult;
                    if (isShadowModeEnabled() && outcome.engine === 'wasm') {
                      const tsShadow = evaluateHeartRateWindow(
                        snapshotWindow,
                        sample,
                        DEFAULT_HR_WINDOW_OPTIONS,
                      );
                      reportShadowIfDivergent('heart-rate', hrRes, {
                        kernel: 'heart-rate',
                        severity: tsShadow.severity,
                        window: tsShadow.window,
                      });
                    }
                    publishVerdict(
                      { severity: hrRes.severity, window: hrRes.window },
                      outcome.engine,
                      outcome.fallbackReason ?? engineDecision.reason,
                      outcome.engineVersion,
                    );
                  })
                  .catch(() => {
                    if (bleAbort.signal.aborted) return;
                    const verdict = evaluateHeartRateWindow(hrWindowRef.current, sample);
                    publishVerdict(verdict, 'typescript', 'wasm_eval_failed');
                  });
              })
              .catch(() => {
                // Never let a rejection break the chain for later samples.
              });
            return;
          }
        }

        const verdict = evaluateHeartRateWindow(hrWindowRef.current, sample);
        publishVerdict(
          verdict,
          'typescript',
          engineDecision.engine === 'wasm' ? 'optin_unavailable' : engineDecision.reason,
        );
      });

      setFitTokens({ connected: true, deviceName: device.name });
      setIsConnectingFit(false);
      setAlerts(prev => [...prev, `Conectado a ${device.name} vía Bluetooth.`]);
    } catch (error) {
      logger.error('Error connecting to Bluetooth device', { error });
      setIsConnectingFit(false);
      // alert('Error al conectar con el dispositivo Bluetooth.');
    }
  };

  const handleConnectGoogleFit = async () => {
    setIsConnectingFit(true);

    // Round 3 phase 1 of HEALTH_CONNECT_MIGRATION.md — prefer the on-device
    // health adapter (Health Connect on Android, HealthKit on iOS). The
    // legacy Google Fit OAuth popup is the web/desktop fallback only and
    // is scheduled for full removal once `/api/fitness/sync` sunsets
    // (2026-12-31, see server.ts Sunset header).
    const adapter = getHealthAdapter();
    if (adapter.name === 'health-connect' || adapter.name === 'healthkit') {
      const label = adapter.name === 'healthkit' ? 'HealthKit' : 'Health Connect';
      try {
        const result = await adapter.requestPermissions(['heart-rate', 'steps']);
        if (result.granted.length === 0) {
          showToast(`No se concedieron permisos de ${label}.`, 'warning');
          setIsConnectingFit(false);
          return;
        }
        setFitTokens({ linked: true, viaNativeHealth: true, adapter: adapter.name });
        setIsConnectingFit(false);
        fetchFitnessData();
        return;
      } catch (error) {
        logger.error(`Error requesting ${label} permissions`, error);
        setIsConnectingFit(false);
        return;
      }
    }

    try {
      // §2.20 (2026-05-23) — apiAuthHeader unified.
      const authHeader = await apiAuthHeader();
      if (!authHeader) throw new Error('Not authenticated');
      const response = await fetch(`${import.meta.env.VITE_APP_URL || ''}/api/auth/google/url`, {
        headers: { ...(authHeader ? { 'Authorization': authHeader } : {}) }
      });
      if (!response.ok) throw new Error('Failed to get auth URL');
      const { url } = await response.json();

      const authWindow = window.open(
        url,
        'google_fit_auth',
        'width=600,height=700'
      );

      if (!authWindow) {
        setAlerts(prev => [...prev, 'Permite las ventanas emergentes (popups) en el navegador para conectar Google Fit.']);
        setIsConnectingFit(false);
      }
    } catch (error) {
      logger.error('Error connecting to Google Fit', { error });
      setIsConnectingFit(false);
    }
  };

  const fetchFitnessData = useCallback(async () => {
    // Round 3 phase 1 — when the facade picks an on-device adapter (Health
    // Connect on Android, HealthKit on iOS), read samples directly and skip
    // the legacy server hop. The /api/fitness/sync POST below is the
    // deprecated Google Fit fallback, kept alive until 2026-12-31 (see
    // server.ts Sunset header) for web users only.
    try {
      const adapter = getHealthAdapter();
      if (adapter.name === 'health-connect' || adapter.name === 'healthkit') {
        const end = new Date();
        const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
        const [hrSamples, stepSamples] = await Promise.all([
          adapter.readHeartRate({ start, end }),
          adapter.readSteps({ start, end }),
        ]);

        const latestHr = hrSamples.length > 0 ? hrSamples[hrSamples.length - 1].bpm : null;
        const totalSteps =
          stepSamples.length > 0
            ? stepSamples.reduce((sum, s) => sum + s.count, 0)
            : null;

        setFitnessData({
          heartRate: latestHr,
          steps: totalSteps,
          lastSync: new Date(),
        });

        if (latestHr && latestHr > 120) {
          setAlerts(prev => {
            const msg = `Alerta Wearable: Ritmo cardíaco elevado detectado (${latestHr} bpm). Posible fatiga o estrés térmico.`;
            return prev.includes(msg) ? prev : [...prev, msg];
          });
        }
        return;
      }
    } catch (error) {
      logger.error('Native health adapter read failed; falling back to Google Fit', error);
      // fall through to the deprecated server path
    }

    // TODO(round-4-phase-2): once production telemetry confirms zero hits on
    // /api/fitness/sync (track via the structured `fitness_sync_deprecated_called`
    // log added in server.ts) AND the iOS/Android consent screens have been
    // re-verified by Google with the reduced sensitive-scope set, delete the
    // remaining Google Fit aggregate-parsing block below + remove the legacy
    // OAuth popup branch in handleConnectGoogleFit. Sunset: 2026-12-31.

    try {
      // §2.20 (2026-05-23) — apiAuthHeader unified.
      const authHeader = await apiAuthHeader();
      if (!authHeader) throw new Error('Not authenticated');
      const response = await fetch(`${import.meta.env.VITE_APP_URL || ''}/api/fitness/sync`, {
        method: 'POST',
        headers: {
          ...(authHeader ? { 'Authorization': authHeader } : {}),
          'Content-Type': 'application/json',
        },
        body: '{}',
      });

      if (!response.ok) throw new Error('Failed to fetch fitness data');

      const { data } = await response.json();

      // Parse Google Fit aggregate data
      let heartRate: number | null = null;
      let steps: number | null = null;

      if (data && data.bucket && data.bucket.length > 0) {
        const bucket = data.bucket[0];
        bucket.dataset.forEach((dataset: any) => {
          if (dataset.dataSourceId.includes('heart_rate') && dataset.point.length > 0) {
            // Get the average heart rate from the aggregate
            const hrPoint = dataset.point[dataset.point.length - 1];
            if (hrPoint.value && hrPoint.value.length > 0) {
              heartRate = Math.round(hrPoint.value[0].fpVal || hrPoint.value[0].intVal);
            }
          }
          if (dataset.dataSourceId.includes('step_count') && dataset.point.length > 0) {
            const stepPoint = dataset.point[dataset.point.length - 1];
            if (stepPoint.value && stepPoint.value.length > 0) {
              steps = stepPoint.value[0].intVal;
            }
          }
        });
      }

      setFitnessData({
        heartRate,
        steps,
        lastSync: new Date()
      });

      // If we got critical heart rate, generate an alert
      if (heartRate && heartRate > 120) {
        setAlerts(prev => {
          const msg = `Alerta Wearable: Ritmo cardíaco elevado detectado (${heartRate} bpm). Posible fatiga o estrés térmico.`;
          return prev.includes(msg) ? prev : [...prev, msg];
        });
      }

    } catch (error) {
      logger.error('Error fetching fitness data', { error });
    }
  }, []);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      // The popup posts { type, linked: true } after the server has stored
      // the OAuth tokens in Firestore. No tokens travel through the browser.
      if (event.data?.type === 'GOOGLE_AUTH_SUCCESS' && event.data.linked) {
        setFitTokens({ linked: true });
        setIsConnectingFit(false);
        fetchFitnessData();
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [fetchFitnessData]);

  // Refresh fitness data periodically if connected
  useEffect(() => {
    if (!fitTokens) return undefined;
    const interval = setInterval(() => {
      fetchFitnessData();
    }, 5 * 60 * 1000); // Every 5 minutes
    return () => clearInterval(interval);
  }, [fitTokens, fetchFitnessData]);

  const handleSimulateIoT = async () => {
    if (!isOnline) return;
    setSimulatingIoT(true);
    try {
      const context = `Proyecto: ${selectedProject?.name || 'Global'}. Clima: ${weather?.temp || 20}°C, Viento: ${weather?.windSpeed || 10}km/h.`;
      const eventData = await generateRealisticIoTEvent(context);

      // HONESTY (WP-I2): "Simular" is a DEMO. We must NOT inject a fabricated
      // event into the real safety pipeline. The previous code POSTed this
      // Gemini-generated event to /api/telemetry/ingest with the USER token —
      // which ingest rejects (it requires an IoT HMAC/secret, not a user
      // token), so the 401 was silently swallowed (false success). And had it
      // ever succeeded, a *fabricated* "critical" reading would have flowed
      // into telemetry_events → triggerEmergency('iot_critical') and the
      // evacuation Digital-Twin. So we keep the simulated event entirely in
      // local component state, clearly labeled, isolated from every alerting
      // path (those read `iotEvents` from Firestore, not this array).
      // Map the REAL Gemini schema fields (deviceId/type/value/unit/status/
      // message) — see buildSimulatedIoTEvent. The prior inline mapping read
      // non-existent `source`/`metric` fields and a `type==='wearable'` value
      // the schema never emits, so every card showed "Sensor simulado /
      // lectura" and biometric events were mislabeled as machinery.
      const simEvent = buildSimulatedIoTEvent(eventData, `sim-${randomId()}`, Date.now());
      setSimulatedEvents((prev) => [simEvent, ...prev].slice(0, 10));
    } catch (error) {
      logger.error('Error simulating IoT event', { error });
      const emptyResponse = error instanceof Error && error.message === 'gemini_empty_response';
      setAlerts((prev) => {
        const msg = emptyResponse
          ? 'La IA no pudo generar el evento de demostración. Intenta con otro contexto.'
          : 'No se pudo generar el evento de demostración. Intenta nuevamente.';
        return prev.includes(msg) ? prev : [...prev, msg];
      });
    } finally {
      setSimulatingIoT(false);
    }
  };

  useEffect(() => {
    const fetchTelemetryData = async () => {
      if (!isOnline) {
        setLoading(false);
        return;
      }
      setLoading(true);
      try {
        // The Chilean feed remains the read-only source for the latest-events
        // panel. It lacks reliable epicentre coordinates, so it must never
        // drive a project-scoped emergency by itself.
        try {
          const eqResponse = await fetch('https://api.gael.cloud/general/public/sismos');
          if (eqResponse.ok) {
            const eqData: unknown = await eqResponse.json();
            if (Array.isArray(eqData)) {
              setEarthquakes(eqData.slice(0, 5) as Earthquake[]);
            }
          }
        } catch (error) {
          logger.warn('Telemetry: Chilean earthquake display feed failed', { error });
        }

        const projectId = selectedProject?.id;
        if (projectId && projectLocation) {
          try {
            const seismicEvent = await processProjectSeismicEvent({
              feed: usgsEarthquakeAdapter,
              projectLocation,
              projectId,
              triggeredKeys: triggeredEarthquakeKeys.current,
              triggerEmergency,
            });

            if (seismicEvent) {
              const alertMessage =
                `Sismo de magnitud ${seismicEvent.magnitude.toFixed(1)} a ` +
                `${Math.round(seismicEvent.distanceKm)} km de la faena, en ` +
                `${seismicEvent.place}. Protocolo de evacuación en evaluación.`;
              setAlerts(previous =>
                previous.includes(alertMessage)
                  ? previous
                  : [...previous, alertMessage],
              );
            }
          } catch (error) {
            logger.error('Telemetry: project seismic safety feed failed', {
              error,
              projectId,
            });
          }
        }
      } catch (error) {
        logger.error('Error fetching telemetry', { error });
      } finally {
        setLoading(false);
      }
    };

    fetchTelemetryData();
    // Refresh every 5 minutes
    const interval = setInterval(fetchTelemetryData, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [isOnline, projectLocation, selectedProject?.id, triggerEmergency]);

  // Check weather alerts
  // Codex P2 (PR #304): wind and temp are independent on the weather
  // payload. The earlier outer guard `if (weather && typeof
  // weather.windSpeed === 'number')` would hide the heat alert when
  // windSpeed was missing — keep each rule scoped to its own field.
  useEffect(() => {
    if (!weather) return;
    if (typeof weather.windSpeed === 'number' && weather.windSpeed > 40) {
      const speed = weather.windSpeed;
      setAlerts(prev => {
        const msg = `Vientos fuertes detectados (${Math.round(speed)} km/h). Sugerencia: Suspender trabajos en altura y maniobras de izaje (D.S. 594).`;
        return prev.includes(msg) ? prev : [...prev, msg];
      });
    }
    if (typeof weather.temp === 'number' && weather.temp > 32) {
      const temp = weather.temp;
      setAlerts(prev => {
        const msg = `Estrés térmico extremo (${Math.round(temp)}°C). Activar protocolo de hidratación y pausas activas.`;
        return prev.includes(msg) ? prev : [...prev, msg];
      });
    }
  }, [weather]);

  // Check IoT events for alerts
  useEffect(() => {
    if (iotEvents && iotEvents.length > 0) {
      const latestEvent = iotEvents[0];
      if (latestEvent.status === 'critical') {
        const alertMsg = `Alerta Crítica IoT: ${latestEvent.source} reporta ${latestEvent.metric} = ${latestEvent.value}${latestEvent.unit}`;
        setAlerts(prev => prev.includes(alertMsg) ? prev : [...prev, alertMsg]);

        // Trigger global emergency for critical events
        triggerEmergency('iot_critical');
      }
    }
  }, [iotEvents, triggerEmergency]);

  const handleSaveAlertToZettelkasten = async (alertMsg: string) => {
    if (!selectedProject) return;

    await addNode({
      type: NodeType.INCIDENT,
      title: 'Alerta Telemetría Ambiental',
      description: alertMsg,
      tags: ['telemetría', 'alerta', 'clima', 'sismo', 'iot'],
      metadata: { source: 'Telemetry API', autoGenerated: true },
      connections: [],
      projectId: selectedProject.id
    });

    // Remove from active alerts after saving
    setAlerts(prev => prev.filter(a => a !== alertMsg));
  };

  // Map IoT events to Digital Twin state (pure helper — see twinStateMapper.ts)
  const twinState = useMemo(() => {
    const next = mapIoTEventsToTwinState(iotEvents);
    // Save to IndexedDB for other components (like Evacuation) to access
    set('telemetry_state', next);
    return next;
  }, [iotEvents]);

  const webhookUrl = `${window.location.origin}/api/telemetry/ingest`;
  const curlCommand = buildWebhookCurlCommand(webhookUrl, selectedProject?.id || 'global');

  const copyToClipboard = () => {
    navigator.clipboard.writeText(curlCommand);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };


  return (
    <PremiumFeatureGuard featureName="Telemetría y Digital Twins" description="Conecta sensores IoT, wearables y maquinaria para monitorear el estado de tu faena en tiempo real.">
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
        <div className="flex items-center gap-3 sm:gap-4">
          <div className="bg-blue-500/10 p-3 sm:p-4 rounded-2xl sm:rounded-3xl border border-blue-500/20 shrink-0">
            <Activity className="w-6 h-6 sm:w-8 sm:h-8 text-blue-500" />
          </div>
          <div>
            <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tighter text-primary-token leading-tight">{t('telemetry.title', 'Telemetría Ambiental')}</h1>
            <p className="text-muted-token text-[10px] sm:text-sm font-medium mt-1">{t('telemetry.subtitle', 'Monitor Sísmico y Climático en Tiempo Real')}</p>
          </div>
        </div>

        {selectedProject && (
          <div className="flex items-center gap-2 bg-surface border border-default-token px-3 sm:px-4 py-1.5 sm:py-2 rounded-xl sm:rounded-2xl self-start md:self-auto">
            <MapPin className="w-3 h-3 sm:w-4 sm:h-4 text-emerald-500" />
            <span className="text-[8px] sm:text-[10px] font-black text-muted-token uppercase tracking-widest">{selectedProject.location || 'Ubicación no definida'}</span>
          </div>
        )}
      </div>

      {zkSummary.total > 0 && (
        <div
          data-testid="telemetry-zk-summary"
          className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-default-token bg-surface px-4 py-2.5 text-xs text-secondary-token"
        >
          <span className="font-black uppercase tracking-wider text-primary-token">
            Grafo ZK de telemetría:
          </span>
          <span>Sensores IoT: {zkSummary.iotSensors}</span>
          <span>Ambiente/LEL: {zkSummary.environmental}</span>
          <span>Geohazards: {zkSummary.geohazards}</span>
        </div>
      )}

      <ZoneAtmospherePanel gas={gasResult} />

      <AggregateTelemetryPanel projectId={selectedProject?.id ?? null} />

      <ActiveAlertsList alerts={alerts} onSaveToZettelkasten={handleSaveAlertToZettelkasten} />

      <WeatherAndSeismicPanels
        loading={loading}
        isOnline={isOnline}
        weather={weather}
        earthquakes={earthquakes}
      />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <IoTEventsFeed
          events={iotEvents}
          simulatedEvents={simulatedEvents}
          simulating={simulatingIoT}
          isOnline={isOnline}
          onSimulate={handleSimulateIoT}
          onOpenWebhookModal={() => setShowWebhookModal(true)}
        />

        <WearablesPanel
          fitnessData={fitnessData}
          fitTokens={fitTokens}
          isConnecting={isConnectingFit}
          onConnectBluetooth={handleConnectBluetooth}
          onConnectGoogleFit={handleConnectGoogleFit}
        />
      </div>

      {/* Bucket B.3 — Dike hydrostatic monitor */}
      <div className="mt-6 bg-surface border border-default-token rounded-2xl p-5">
        <div className="flex items-center gap-3 mb-4">
          <div className="p-2 rounded-xl bg-cyan-500/10 border border-cyan-500/20">
            <ThermometerSun className="w-4 h-4 text-cyan-400" />
          </div>
          <div>
            <h3 className="text-sm font-black uppercase tracking-widest text-primary-token">{t('telemetry.damMonitoring', 'Monitoreo de represas hidrostáticas')}</h3>
            <p className="text-[10px] text-muted-token">DS 248/2007 — Resolución 1500 SERNAGEOMIN</p>
          </div>
        </div>
        <form onSubmit={handleDikeSubmit} className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <div>
            <label className="block text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">Altura del agua (m)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={dikeHeight}
              onChange={(e) => setDikeHeight(e.target.value ? Number(e.target.value) : '')}
              className="w-full bg-elevated border border-default-token rounded-lg px-3 py-2 text-sm text-primary-token"
            />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">Perímetro (m)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={dikePerimeter}
              onChange={(e) => setDikePerimeter(e.target.value ? Number(e.target.value) : '')}
              className="w-full bg-elevated border border-default-token rounded-lg px-3 py-2 text-sm text-primary-token"
            />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">Profundidad piezómetro (m)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={piezoDepth}
              onChange={(e) => setPiezoDepth(e.target.value ? Number(e.target.value) : '')}
              className="w-full bg-elevated border border-default-token rounded-lg px-3 py-2 text-sm text-primary-token"
            />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">Presión medida (kPa)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={piezoPressureKpa}
              onChange={(e) => setPiezoPressureKpa(e.target.value ? Number(e.target.value) : '')}
              className="w-full bg-elevated border border-default-token rounded-lg px-3 py-2 text-sm text-primary-token"
            />
          </div>
          <div className="md:col-span-4">
            <button
              type="submit"
              className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-black uppercase tracking-widest transition-colors"
            >
              Evaluar lectura
            </button>
          </div>
          {dikeStatus && (
            <div className="md:col-span-4 p-3 rounded-lg bg-elevated border border-default-token text-xs text-secondary-token">
              {dikeStatus}
            </div>
          )}
        </form>
      </div>

      {/* Sprint 25 Bucket NN — Generación micro-eólica (Betz · IEC 61400-2). */}
      <div className="mt-6 bg-surface border border-default-token rounded-2xl p-5">
        <div className="flex items-center gap-3 mb-4">
          <div className="p-2 rounded-xl bg-teal-500/10 border border-teal-500/20">
            <Wind className="w-4 h-4 text-teal-400" />
          </div>
          <div>
            <h3 className="text-sm font-black uppercase tracking-widest text-primary-token">{t('telemetry.microWindGen', 'Generación micro-eólica')}</h3>
            <p className="text-[10px] text-muted-token">NCh Elec.4/2003 · IEC 61400-2 · Límite Betz 0.593</p>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <div>
            <label className="block text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">Viento promedio (km/h)</label>
            <input type="number" min="0" step="any" value={microWindKmh}
              onChange={(e) => setMicroWindKmh(e.target.value ? Number(e.target.value) : '')}
              className="w-full bg-elevated border border-default-token rounded-lg px-3 py-2 text-sm text-primary-token" />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">Altura turbina (m)</label>
            <input type="number" min="0" step="any" value={turbineHeightM}
              onChange={(e) => setTurbineHeightM(e.target.value ? Number(e.target.value) : '')}
              className="w-full bg-elevated border border-default-token rounded-lg px-3 py-2 text-sm text-primary-token" />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">Área barrida (m²)</label>
            <input type="number" min="0" step="any" value={rotorAreaM2}
              onChange={(e) => setRotorAreaM2(e.target.value ? Number(e.target.value) : '')}
              className="w-full bg-elevated border border-default-token rounded-lg px-3 py-2 text-sm text-primary-token" />
          </div>
          {microWindResult && (
            <div className="rounded-lg px-3 py-2 border bg-teal-500/10 border-teal-500/20">
              <p className="text-[10px] font-bold text-teal-300 uppercase tracking-widest">kWh/día estimado</p>
              <p className="text-lg font-black text-teal-400">{microWindResult.kwhPerDay.toFixed(2)}</p>
              <p className="text-[10px] text-muted-token">{(microWindResult.powerW).toFixed(1)} W instantáneos</p>
            </div>
          )}
        </div>
      </div>

      {/* Digital Twin 3D */}
      <div className="mt-8">
        <DigitalTwin workers={twinState.workers} machinery={twinState.machinery} />
      </div>

      <WebhookModal
        open={showWebhookModal}
        curlCommand={curlCommand}
        copied={copied}
        onClose={() => setShowWebhookModal(false)}
        onCopy={copyToClipboard}
      />
      <ToastContainer toasts={toasts} onDismiss={dismiss} />
    </div>
    </PremiumFeatureGuard>
  );
}
