import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from 'react-i18next';
import { motion } from "framer-motion";
import {
  Waves,
  Map,
  AlertTriangle,
  ShieldAlert,
  Users,
  ArrowUpRight,
  Loader2,
  Layers
} from "lucide-react";
import { Card, Button } from "../components/shared/Card";
import { GoogleMap, useJsApiLoader, Marker, Polyline, Polygon } from '@react-google-maps/api';
import { getMapLoaderConfig } from '../components/maps/mapConfig';
import {
  eonetAdapter,
  bboxFromCenter,
  buildCalmRecommendation,
  eonetCategoryGlyph,
  type EonetEvent,
} from '../services/external/index.js';
import { useProject } from '../contexts/ProjectContext';
import { useFirebase } from '../contexts/FirebaseContext';
import { logger } from '../utils/logger';
import { apiAuthHeader } from '../lib/apiAuth';
import { humanErrorMessage } from '../lib/humanError';


const containerStyle = {
  width: '100%',
  height: '100%'
};

// Valparaíso coordinates
const facilityLocation = { lat: -33.045, lng: -71.620 }; // Near the coast
const safeZoneLocation = { lat: -33.050, lng: -71.610 }; // Higher ground

type NotifyStatus =
  | 'idle'
  | 'sending'
  | 'sent'
  | 'partial'
  | 'error'
  | 'cancelled_in_flight';

interface StableIdempotencyEntry {
  key: string;
  projectId: string;
  body: string;
}

export function CoastalEmergencyMap() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const { user } = useFirebase();
  const [isTsunamiWarning, setIsTsunamiWarning] = useState(false);
  const [evacuationProgress, setEvacuationProgress] = useState(0);
  // 2026-05-16 (Sprint D): handleTriggerWarning llama al endpoint real
  // `/api/emergency/notify-brigada` que dispara FCM a los tokens registrados
  // del proyecto + audit log. P130-04: distingue dispositivos entregados vs
  // fallidos y deja explícito que FCM no acredita lectura humana ni ACK.
  const [notifyStatus, setNotifyStatus] = useState<NotifyStatus>('idle');
  const [notifiedCount, setNotifiedCount] = useState<number>(0);
  const [failedCount, setFailedCount] = useState<number>(0);
  const [notifyError, setNotifyError] = useState<string | null>(null);
  const [dismissedAfterSent, setDismissedAfterSent] = useState(false);

  // P130-02: real AbortController + in-flight guard + stable Idempotency-Key per alert.
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const idempotencyKeyRef = useRef<StableIdempotencyEntry | null>(null);
  const progressIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
      if (progressIntervalRef.current !== null) {
        clearInterval(progressIntervalRef.current);
        progressIntervalRef.current = null;
      }
    };
  }, []);

  // Sprint 39 J4b — EONET layer (eventos marítimos en zona).
  // Layer toggle ON por defecto. Click en marker → tooltip tranquilo.
  const [externalEvents, setExternalEvents] = useState<EonetEvent[]>([]);
  const [externalLayerOn, setExternalLayerOn] = useState(true);
  const [hoveredEvent, setHoveredEvent] = useState<EonetEvent | null>(null);

  const externalBbox = useMemo(
    () => bboxFromCenter(facilityLocation as { lat: number; lng: number }, 1.5),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    eonetAdapter
      .fetchEvents({
        bbox: externalBbox,
        days: 7,
        status: 'open',
        categories: ['severeStorms', 'seaLakeIce', 'floods'],
      })
      .then((events) => {
        if (cancelled) return;
        setExternalEvents(events);
      })
      .catch(() => {
        if (cancelled) return;
        setExternalEvents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [externalBbox]);

  const { isLoaded } = useJsApiLoader(getMapLoaderConfig());

  const clearProgressInterval = () => {
    if (progressIntervalRef.current !== null) {
      clearInterval(progressIntervalRef.current);
      progressIntervalRef.current = null;
    }
  };

  const handleTriggerWarning = async () => {
    if (inFlightRef.current || notifyStatus === 'sending') return;

    if (!selectedProject || !user) {
      setNotifyError(
        t(
          'coastalEmergency.noProject',
          'No hay proyecto activo. Selecciona uno para poder activar la alerta.',
        ) as string,
      );
      return;
    }

    const projectId = selectedProject.id;
    const body = JSON.stringify({
      projectId,
      emergencyType: 'tsunami',
      message: t(
        'coastalEmergency.fcmMessage',
        'Alerta tsunami: evacuación inmediata a zona segura (cota alta). Sigue las rutas señalizadas.',
      ),
    });

    // P130-02: reuse the same deterministic Idempotency-Key across retries of
    // the same alert (same project + payload); rotate after cancel or success.
    let keyEntry = idempotencyKeyRef.current;
    if (
      !keyEntry ||
      keyEntry.projectId !== projectId ||
      keyEntry.body !== body
    ) {
      keyEntry = {
        key: `tsunami-${projectId}-${crypto.randomUUID()}`,
        projectId,
        body,
      };
      idempotencyKeyRef.current = keyEntry;
    }

    clearProgressInterval();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;

    setDismissedAfterSent(false);
    setIsTsunamiWarning(true);
    setNotifyStatus('sending');
    setNotifyError(null);
    setNotifiedCount(0);
    setFailedCount(0);
    setEvacuationProgress(0);

    try {
      // Llamada REAL al endpoint que dispara FCM a los tokens registrados
      // del proyecto + escribe audit_log.
      // §2.20 (2026-05-23) — apiAuthHeader unified.
      const authHeader = await apiAuthHeader();
      if (controller.signal.aborted) return;

      const res = await fetch('/api/emergency/notify-brigada', {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { 'Authorization': authHeader } : {}),
          'Idempotency-Key': keyEntry.key,
        },
        body,
      });
      if (controller.signal.aborted) return;

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'network' }));
        if (controller.signal.aborted) return;
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }

      const payload = (await res.json()) as {
        delivered?: boolean;
        notified?: number;
        failed?: number;
      };
      if (controller.signal.aborted) return;

      const notified = typeof payload.notified === 'number' ? payload.notified : 0;
      const failed = typeof payload.failed === 'number' ? payload.failed : 0;
      const delivered =
        typeof payload.delivered === 'boolean' ? payload.delivered : notified > 0;
      setNotifiedCount(notified);
      setFailedCount(failed);

      // P130-04 + Codex fix: `delivered === false` or `notified === 0` is NOT
      // success — nobody received a push. Surface error with emergency phone fallback.
      if (!delivered || notified === 0) {
        setNotifyStatus('error');
        setNotifyError(
          failed > 0
            ? `No se entregó ningún aviso push (${failed} envíos fallidos). Llama directo al teléfono de emergencia (CITSU/ONEMI 137) o usa radio.`
            : (t(
                'coastalEmergency.notifyNoone',
                'El servidor respondió OK pero ningún dispositivo tiene token FCM registrado — NADIE recibió la alerta. Llama directo al teléfono de emergencia (CITSU/ONEMI 137) y verifica la configuración.',
              ) as string),
        );
        return;
      }

      // Rotate key for any future alert now that at least one push was dispatched.
      idempotencyKeyRef.current = null;

      // P130-04: partial delivery when some tokens succeeded and others failed.
      if (failed > 0) {
        setNotifyStatus('partial');
      } else {
        setNotifyStatus('sent');
      }

      // Animación de progreso visual post-notificación (no es ACK humano).
      let progress = 0;
      progressIntervalRef.current = setInterval(() => {
        progress += 5;
        setEvacuationProgress(progress);
        if (progress >= 100) clearProgressInterval();
      }, 250);
    } catch (err) {
      if (controller.signal.aborted) return;
      logger.error('CoastalEmergency: notify-brigada fallback', err);
      setNotifyStatus('error');
      setNotifyError(
        t(
          'coastalEmergency.notifyError',
          'No pudimos contactar a la brigada vía FCM. Llama directo al teléfono de emergencia y reintenta.',
        ) as string,
      );
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      inFlightRef.current = false;
    }
  };

  const handleCancelWarning = () => {
    clearProgressInterval();
    const wasSending = inFlightRef.current || notifyStatus === 'sending';
    const wasDelivered = notifyStatus === 'sent' || notifyStatus === 'partial';

    abortRef.current?.abort();
    abortRef.current = null;
    inFlightRef.current = false;
    // Rotate key on cancel so a subsequent alert gets a fresh Idempotency-Key.
    idempotencyKeyRef.current = null;

    setIsTsunamiWarning(false);
    setEvacuationProgress(0);

    if (wasDelivered) {
      // P130-02: never erase `notifiedCount`/`failedCount` or claim cancellation
      // when the push was already delivered (no retraction endpoint exists).
      setDismissedAfterSent(true);
      return;
    }

    if (wasSending) {
      setNotifyStatus('cancelled_in_flight');
      setNotifyError(null);
      return;
    }

    setNotifyStatus('idle');
    setNotifiedCount(0);
    setFailedCount(0);
    setNotifyError(null);
  };

  // Simple polygon to represent the ocean/inundation zone
  const inundationZone = [
    { lat: -33.030, lng: -71.630 },
    { lat: -33.060, lng: -71.630 },
    { lat: -33.060, lng: -71.618 },
    { lat: -33.045, lng: -71.615 },
    { lat: -33.030, lng: -71.620 },
  ];

  const isDeliveredState = notifyStatus === 'sent' || notifyStatus === 'partial';
  const showStatusBanner =
    isTsunamiWarning ||
    notifyStatus === 'cancelled_in_flight' ||
    (isDeliveredState && dismissedAfterSent);

  const isAmberBanner =
    notifyStatus === 'cancelled_in_flight' || notifyStatus === 'partial';

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
        <div>
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight flex items-center gap-3">
            <Waves className="w-8 h-8 text-blue-500" />
            {t('coastalEmergency.title', 'Emergencia Costera y Tsunami')}
          </h1>
          <p className="text-[9px] sm:text-[10px] font-bold text-muted-token uppercase tracking-[0.2em] sm:tracking-[0.3em] mt-2">
            {t('coastalEmergency.subtitle', 'Cálculo de Cotas de Inundación y Evacuación Vertical')}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {isTsunamiWarning ? (
            <Button
              variant="danger"
              onClick={handleCancelWarning}
              className="animate-pulse"
            >
              {t('coastalEmergency.cancelAlert', 'Cancelar Alerta')}
            </Button>
          ) : (
            <Button
              variant="danger"
              onClick={() => void handleTriggerWarning()}
              disabled={notifyStatus === 'sending'}
            >
              Simular Alerta Tsunami
            </Button>
          )}
        </div>
      </div>

      {showStatusBanner && (
        <motion.div
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          role={notifyStatus === 'error' ? 'alert' : 'status'}
          data-testid="coastal-tsunami-status"
          data-notify-status={notifyStatus}
          className={`p-4 rounded-xl border flex items-start gap-4 ${
            notifyStatus === 'error'
              ? 'bg-rose-900/40 border-rose-500/50'
              : isAmberBanner
                ? 'bg-amber-900/40 border-amber-500/50'
                : 'bg-blue-900/40 border-blue-500/50'
          }`}
        >
          <div
            className={`w-12 h-12 rounded-full flex items-center justify-center shrink-0 ${
              notifyStatus === 'sending' ? 'animate-pulse' : ''
            } ${
              notifyStatus === 'error'
                ? 'bg-rose-500/20'
                : isAmberBanner
                  ? 'bg-amber-500/20'
                  : 'bg-blue-500/20'
            }`}
          >
            <Waves
              className={`w-6 h-6 ${
                notifyStatus === 'error'
                  ? 'text-rose-400'
                  : isAmberBanner
                    ? 'text-amber-400'
                    : 'text-blue-400'
              }`}
            />
          </div>
          <div className="flex-1">
            <h2
              className={`text-lg font-bold uppercase tracking-wider ${
                notifyStatus === 'error'
                  ? 'text-rose-400'
                  : isAmberBanner
                    ? 'text-amber-400'
                    : 'text-blue-400'
              }`}
            >
              {notifyStatus === 'sending'
                ? t('coastalEmergency.notifyingTitle', 'Notificando a la brigada...')
                : notifyStatus === 'cancelled_in_flight'
                  ? 'Envío interrumpido en esta pantalla'
                  : isDeliveredState && dismissedAfterSent
                    ? failedCount > 0
                      ? `Aviso ya enviado (${notifiedCount} dispositivos, ${failedCount} fallidos)`
                      : `Aviso ya enviado (${notifiedCount} dispositivos)`
                    : notifyStatus === 'partial'
                      ? `Entrega parcial: ${notifiedCount} push entregados, ${failedCount} fallidos`
                      : notifyStatus === 'sent'
                        ? `Notificaciones push entregadas a ${notifiedCount} dispositivos`
                        : notifyStatus === 'error'
                          ? t('coastalEmergency.errorTitle', 'Error notificando brigada')
                          : t('coastalEmergency.alertTitle', 'Alerta de Tsunami Emitida (SHOA)')}
            </h2>
            <p className="text-sm text-blue-300/80 mt-1">
              {notifyStatus === 'cancelled_in_flight'
                ? 'Cancelada en esta pantalla; si el envío ya había salido, la brigada igual recibió el aviso.'
                : isDeliveredState && dismissedAfterSent
                  ? `El aviso push ya fue enviado a ${notifiedCount} dispositivos${failedCount > 0 ? ` (${failedCount} fallidos)` : ''}. El sistema no cuenta con retractación automática ni acuse de lectura humano; comunícate directamente con la brigada si fue una falsa alarma.`
                  : notifyStatus === 'partial'
                    ? `FCM reportó ${notifiedCount} envíos aceptados y ${failedCount} fallidos. No existe acuse de lectura humano ni confirmación de dispositivo — confirma por teléfono o radio con la brigada.`
                    : notifyStatus === 'sent'
                      ? `Evacuar inmediatamente a cota 30 (Zona Segura). Notificaciones push entregadas por FCM a ${notifiedCount} dispositivos (0 fallidos). Sin acuse de lectura humano ni confirmación de dispositivo.`
                      : humanErrorMessage(
                          notifyStatus === 'error'
                            ? notifyError
                            : t('coastalEmergency.connecting', 'Conectando con servidor de emergencia...'),
                        )}
            </p>
            {notifyStatus === 'error' && (
              <div className="mt-3">
                <Button
                  variant="danger"
                  onClick={() => void handleTriggerWarning()}
                  data-testid="coastal-tsunami-retry"
                >
                  {t('common.retry', 'Reintentar')}
                </Button>
              </div>
            )}
            {isDeliveredState && !dismissedAfterSent && (
              <div className="mt-4">
                <div className="flex justify-between text-xs text-blue-300 mb-1">
                  <span>{t('coastalEmergency.progressLabel', 'Progreso de Evacuación')}</span>
                  <span>{evacuationProgress}%</span>
                </div>
                <div className="w-full h-2 bg-blue-950 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-blue-500 transition-all duration-250 ease-linear"
                    style={{ width: `${evacuationProgress}%` }}
                  />
                </div>
                <p className="mt-2 text-[10px] text-blue-400/70">
                  {t(
                    'coastalEmergency.progressDisclaimer',
                    'Animación visual post-notificación. Las acciones reales las ejecuta la brigada en terreno.',
                  )}
                </p>
              </div>
            )}
          </div>
        </motion.div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column: Info & Status */}
        <div className="space-y-6">
          <Card className="p-6 border-default-token space-y-6">
            <h3 className="text-sm font-bold text-primary-token uppercase tracking-wider flex items-center gap-2">
              <Map className="w-4 h-4 text-muted-token" />
              Datos de la Instalación
            </h3>

            <div className="space-y-4">
              <div className="p-3 rounded-lg bg-surface border border-default-token">
                <p className="text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">
                  Cota Actual (Nivel del Mar)
                </p>
                <p className="text-2xl font-black text-primary-token">12 m.s.n.m.</p>
                <p className="text-xs text-red-400 mt-1 flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3" /> Zona de Riesgo de
                  Inundación
                </p>
              </div>

              <div className="p-3 rounded-lg bg-surface border border-default-token">
                <p className="text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">
                  Distancia a Zona Segura (Cota 30)
                </p>
                <p className="text-2xl font-black text-blue-400">850 m</p>
                <p className="text-xs text-muted-token mt-1">
                  Tiempo est. a pie: 12 min
                </p>
              </div>

              <div className="p-3 rounded-lg bg-surface border border-default-token">
                <p className="text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">
                  Personal en Zona de Riesgo
                </p>
                <div className="flex items-center justify-between">
                  <p className="text-2xl font-black text-primary-token">42</p>
                  <Users className="w-5 h-5 text-muted-token" />
                </div>
              </div>
            </div>
          </Card>

          <Card className="p-6 border-default-token space-y-4">
            <h3 className="text-sm font-bold text-primary-token uppercase tracking-wider flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-muted-token" />
              Puntos de Encuentro (PEE)
            </h3>
            <div className="space-y-3">
              <div className="flex items-center justify-between p-3 rounded-lg bg-blue-900/20 border border-blue-500/30">
                <div>
                  <span className="text-sm font-bold text-blue-400 block">
                    PEE-01 (Cerro La Cruz)
                  </span>
                  <span className="text-xs text-blue-300/70">
                    Cota 45 - Capacidad: 200 pers.
                  </span>
                </div>
                <ArrowUpRight className="w-5 h-5 text-blue-500" />
              </div>
              <div className="flex items-center justify-between p-3 rounded-lg bg-surface border border-default-token">
                <div>
                  <span className="text-sm font-bold text-secondary-token block">
                    PEE-02 (Estadio Municipal)
                  </span>
                  <span className="text-xs text-muted-token">
                    Cota 35 - Capacidad: 500 pers.
                  </span>
                </div>
                <ArrowUpRight className="w-5 h-5 text-muted-token" />
              </div>
            </div>
          </Card>
        </div>

        {/* Right Column: Map */}
        <Card className="p-6 border-default-token lg:col-span-2 min-h-[500px] flex flex-col">
          <div className="flex items-center justify-between mb-4 gap-3">
            <h3 className="text-lg font-bold text-primary-token">
              Mapa de Evacuación y Cotas
            </h3>
            <button
              type="button"
              onClick={() => setExternalLayerOn((v) => !v)}
              aria-pressed={externalLayerOn}
              className={`min-h-[44px] px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest flex items-center gap-2 border transition-colors ${
                externalLayerOn
                  ? 'bg-amber-500/10 border-amber-500/40 text-amber-400'
                  : 'bg-surface border-default-token text-muted-token'
              }`}
            >
              <Layers className="w-4 h-4" aria-hidden="true" />
              Eventos en zona ({externalEvents.length})
            </button>
          </div>
          {hoveredEvent && (
            <div className="mb-3 p-3 rounded-xl bg-surface border border-default-token text-xs text-secondary-token">
              <span className="mr-2" aria-hidden="true">
                {eonetCategoryGlyph(hoveredEvent.categories[0]?.id ?? 'manmade')}
              </span>
              <span className="font-bold">{hoveredEvent.title}</span>
              <p className="mt-1 text-[11px] text-muted-token">
                {buildCalmRecommendation(hoveredEvent).body}
              </p>
            </div>
          )}
          <div className="flex-1 bg-surface rounded-xl border border-default-token relative overflow-hidden flex items-center justify-center">
            {!isLoaded ? (
              <div className="flex flex-col items-center justify-center text-muted-token">
                <Loader2 className="w-8 h-8 animate-spin mb-2" />
                <p className="text-sm font-bold uppercase tracking-widest">Cargando Mapa...</p>
              </div>
            ) : (
              <GoogleMap
                mapContainerStyle={containerStyle}
                center={facilityLocation}
                zoom={14}
                options={{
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
                  disableDefaultUI: true,
                  zoomControl: true,
                }}
              >
                {/* Inundation Zone (Polygon) */}
                <Polygon
                  paths={inundationZone}
                  options={{
                    fillColor: "#3b82f6",
                    fillOpacity: 0.2,
                    strokeColor: "#3b82f6",
                    strokeOpacity: 0.8,
                    strokeWeight: 2,
                  }}
                />

                {/* Facility Marker */}
                <Marker 
                  position={facilityLocation} 
                  icon={{
                    path: google.maps.SymbolPath.CIRCLE,
                    scale: 8,
                    fillColor: "#ef4444",
                    fillOpacity: 1,
                    strokeWeight: 2,
                    strokeColor: "#ffffff"
                  }}
                />

                {/* Safe Zone Marker */}
                <Marker 
                  position={safeZoneLocation} 
                  icon={{
                    path: google.maps.SymbolPath.CIRCLE,
                    scale: 10,
                    fillColor: "#10b981",
                    fillOpacity: 1,
                    strokeWeight: 2,
                    strokeColor: "#ffffff"
                  }}
                />

                {/* Sprint 39 J4b — EONET maritime markers (calm tone). */}
                {externalLayerOn && externalEvents.map((ev) => {
                  const geom = ev.geometry[0];
                  const coords = Array.isArray(geom?.coordinates)
                    ? (geom!.coordinates as number[])
                    : null;
                  if (!coords || typeof coords[0] !== 'number' || typeof coords[1] !== 'number') {
                    return null;
                  }
                  const position = { lat: coords[1] as number, lng: coords[0] as number };
                  return (
                    <Marker
                      key={ev.id}
                      position={position}
                      title={`${ev.title} — ${buildCalmRecommendation(ev).body}`}
                      onMouseOver={() => setHoveredEvent(ev)}
                      onMouseOut={() => setHoveredEvent(null)}
                      icon={{
                        path: google.maps.SymbolPath.CIRCLE,
                        scale: 7,
                        fillColor: '#f59e0b',
                        fillOpacity: 0.9,
                        strokeWeight: 2,
                        strokeColor: '#ffffff',
                      }}
                    />
                  );
                })}

                {/* Evacuation Route */}
                {isTsunamiWarning && (
                  <Polyline
                    path={[facilityLocation, safeZoneLocation]}
                    options={{
                      strokeColor: "#10b981",
                      strokeOpacity: 0.8,
                      strokeWeight: 4,
                      icons: [{
                        icon: { path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW },
                        offset: '100%'
                      }]
                    }}
                  />
                )}
              </GoogleMap>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
