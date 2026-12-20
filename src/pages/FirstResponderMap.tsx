// Praeventio Guard — First Responder Map page (Phase 5 "make real" wiring).
//
// The FirstResponderDispatchPanel + its engine (firstResponderMap.ts), server
// route (/api/sprint-k/:pid/first-responder-map/*) and client hook
// (useFirstResponderMap) were all built but the panel had NO parent — users
// could never reach it. This page is that container:
//   • fetches the REAL responder feed (brigade roster + last-known position
//     pings, audited server-side) → live coverage gaps, always.
//   • lets a supervisor pick an incident kind and builds a dispatch plan from
//     the REAL responders at the site location (requires real project coords;
//     never fabricates Santiago coordinates).
//   • dispatch actions persist an audited note to the project emergency channel
//     (`emergency_chat`), surface errors in rose with `role="alert"`, and dial
//     country-aware medical emergency numbers (never hardcoded `tel:131`).

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { HeartPulse, Loader2, RefreshCw, Radio } from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useFirebase } from '../contexts/FirebaseContext';
import { db, collection, addDoc, serverTimestamp } from '../services/firebase';
import {
  fetchFirstResponderFeed,
  buildFirstResponderDispatchPlan,
} from '../hooks/useFirstResponderMap';
import { FirstResponderDispatchPanel } from '../components/firstResponderMap/FirstResponderDispatchPanel';
import type {
  Responder,
  CoverageGap,
  DispatchPlan,
  DispatchCandidate,
  IncidentKind,
} from '../services/firstResponderMap/firstResponderMap';
import {
  getEmergencyNumbersByCoords,
  getEmergencyNumbersByRegion,
  toTelUri,
} from '../services/emergency/emergencyNumbers';
import { humanErrorMessage } from '../lib/humanError';


const INCIDENT_KINDS: { value: IncidentKind; label: string }[] = [
  { value: 'medical_emergency', label: 'Emergencia médica' },
  { value: 'cardiac_arrest', label: 'Paro cardíaco' },
  { value: 'trauma_injury', label: 'Trauma' },
  { value: 'fall_from_height', label: 'Caída en altura' },
  { value: 'confined_space_rescue', label: 'Rescate confinado' },
  { value: 'electrical_injury', label: 'Lesión eléctrica' },
  { value: 'fire', label: 'Incendio' },
  { value: 'chemical_exposure', label: 'Exposición química' },
  { value: 'mass_casualty', label: 'Múltiples víctimas' },
];

/**
 * Resolve the medical emergency `tel:` URI from project coordinates or country
 * code, falling back to the international universal number (`112`) when neither
 * is configured — never hardcoding Chilean `tel:131`.
 */
export function resolveMedicalEmergencyTelUri(opts: {
  coords: { lat: number; lng: number } | null;
  regionCode?: string;
}): string {
  if (opts.coords) {
    return toTelUri(getEmergencyNumbersByCoords(opts.coords).medical);
  }
  if (typeof opts.regionCode === 'string' && opts.regionCode.trim().length > 0) {
    return toTelUri(getEmergencyNumbersByRegion(opts.regionCode).medical);
  }
  return toTelUri('112');
}

export function FirstResponderMap() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const { user } = useFirebase();

  const [responders, setResponders] = useState<Responder[]>([]);
  const [coverageGaps, setCoverageGaps] = useState<CoverageGap[]>([]);
  const [loadingFeed, setLoadingFeed] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);

  const [incidentKind, setIncidentKind] = useState<IncidentKind>('medical_emergency');
  const [plan, setPlan] = useState<DispatchPlan | null>(null);
  const [building, setBuilding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeError, setNoticeError] = useState<string | null>(null);

  const projectId = selectedProject?.id ?? null;
  const activeProjectIdRef = useRef<string | null>(projectId);

  const hasCoords =
    typeof selectedProject?.coordinates?.lat === 'number' &&
    Number.isFinite(selectedProject.coordinates.lat) &&
    typeof selectedProject?.coordinates?.lng === 'number' &&
    Number.isFinite(selectedProject.coordinates.lng);
  const lat = hasCoords ? selectedProject!.coordinates!.lat : null;
  const lng = hasCoords ? selectedProject!.coordinates!.lng : null;

  const loadFeed = useCallback(async () => {
    if (!projectId) return;
    const requestedPid = projectId;
    setLoadingFeed(true);
    setFeedError(null);
    try {
      const res = await fetchFirstResponderFeed(requestedPid);
      if (activeProjectIdRef.current !== requestedPid) return;
      setResponders(res.responders);
      setCoverageGaps(res.coverageGaps);
    } catch (err) {
      if (activeProjectIdRef.current !== requestedPid) return;
      setFeedError(humanErrorMessage((err as Error).message || 'feed_error'));
      setResponders([]);
      setCoverageGaps([]);
    } finally {
      if (activeProjectIdRef.current === requestedPid) {
        setLoadingFeed(false);
      }
    }
  }, [projectId]);

  // Audit-P26: clear project-scoped dispatch plan, notices, feed errors, and
  // responders whenever selectedProject changes so state from faena A never
  // leaks into faena B.
  useEffect(() => {
    activeProjectIdRef.current = projectId;
    setPlan(null);
    setNotice(null);
    setNoticeError(null);
    setFeedError(null);
    setResponders([]);
    setCoverageGaps([]);
    if (projectId) {
      void loadFeed();
    }
  }, [projectId, loadFeed]);

  const responderNameByUid = useMemo(
    () => Object.fromEntries(responders.map((r) => [r.uid, r.name])),
    [responders],
  );

  const buildPlan = useCallback(async () => {
    if (!projectId || lat === null || lng === null) return;
    setBuilding(true);
    setNotice(null);
    setNoticeError(null);
    try {
      const res = await buildFirstResponderDispatchPlan(projectId, {
        responders,
        incident: { kind: incidentKind, location: { lat, lng } },
      });
      if (activeProjectIdRef.current !== projectId) return;
      setPlan(res.plan);
    } catch (err) {
      if (activeProjectIdRef.current !== projectId) return;
      setNoticeError(
        humanErrorMessage(`No se pudo construir el plan de despacho: ${(err as Error).message}`),
      );
    } finally {
      if (activeProjectIdRef.current === projectId) {
        setBuilding(false);
      }
    }
  }, [projectId, responders, incidentKind, lat, lng]);

  // REAL dispatch action — persist an audited note to the project emergency
  // channel so the dispatched responder + supervisors see it. Never throws out
  // of the click handler (a failed write must not break the dispatch UI).
  const postDispatch = useCallback(
    async (text: string) => {
      if (!projectId) return;
      setNotice(null);
      setNoticeError(null);
      try {
        await addDoc(collection(db, `projects/${projectId}/emergency_chat`), {
          text,
          sender: user?.displayName ?? user?.email ?? 'Despacho',
          senderRole: 'first_responder_dispatch',
          isSystem: true,
          createdAt: serverTimestamp(),
        });
        setNotice(text);
      } catch (err) {
        setNoticeError(
          humanErrorMessage(`No se pudo registrar el despacho: ${(err as Error).message}`),
        );
      }
    },
    [projectId, user],
  );

  const dispatchResponder = useCallback(
    (c: DispatchCandidate) => {
      const name = responderNameByUid[c.responderUid] ?? c.responderUid;
      const eta = Number.isFinite(c.estimatedArrivalSeconds)
        ? ` — ETA ${Math.round(c.estimatedArrivalSeconds)}s`
        : '';
      void postDispatch(`🚑 Despacho: ${name} (${c.matchedRole}) asignado al incidente${eta}.`);
    },
    [postDispatch, responderNameByUid],
  );

  const callMutual = useCallback(() => {
    // Geo/region-aware emergency medical dial (never hardcoded tel:131).
    const telUri = resolveMedicalEmergencyTelUri({
      coords: lat !== null && lng !== null ? { lat, lng } : null,
      regionCode: selectedProject?.country,
    });
    if (typeof window !== 'undefined') {
      window.location.href = telUri;
    }
  }, [lat, lng, selectedProject?.country]);

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight flex items-center gap-3">
          <HeartPulse className="w-8 h-8 text-rose-500" />
          {t('firstResponder.pageTitle', 'Mapa de Primer Respondedor')}
        </h1>
        <p className="text-[9px] sm:text-[10px] font-bold text-muted-token uppercase tracking-[0.2em] sm:tracking-[0.3em] mt-2">
          {t('firstResponder.pageSubtitle', 'Cobertura en vivo y despacho del respondedor más apto')}
        </p>
      </div>

      {!projectId ? (
        <div className="rounded-2xl border border-dashed border-default-token p-12 text-center text-muted-token">
          <Radio className="w-10 h-10 mx-auto mb-4 opacity-40" />
          <p className="text-sm font-bold uppercase tracking-widest">
            {t('firstResponder.noProject', 'Selecciona un proyecto para ver la cobertura de respondedores.')}
          </p>
        </div>
      ) : (
        <>
          {/* Incident dispatch controls */}
          <div className="rounded-2xl border border-default-token bg-surface p-4 flex flex-col sm:flex-row sm:items-end gap-3">
            <label className="flex-1 text-xs font-bold text-secondary-token uppercase tracking-wider">
              {t('firstResponder.incidentKind', 'Tipo de incidente')}
              <select
                value={incidentKind}
                onChange={(e) => setIncidentKind(e.target.value as IncidentKind)}
                className="mt-1.5 w-full px-3 py-2 text-sm rounded-xl border border-default-token bg-surface text-primary-token focus:outline-none focus:border-rose-500/50"
              >
                {INCIDENT_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={() => void buildPlan()}
              disabled={building || loadingFeed || !hasCoords}
              title={!hasCoords ? 'Configura las coordenadas del proyecto para calcular el plan de despacho' : undefined}
              data-testid="build-dispatch-plan"
              className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white text-xs font-black uppercase rounded-xl flex items-center justify-center gap-2 disabled:opacity-40 transition-colors min-h-[40px]"
            >
              {building ? <Loader2 className="w-4 h-4 animate-spin" /> : <HeartPulse className="w-4 h-4" />}
              {t('firstResponder.buildPlan', 'Construir plan de despacho')}
            </button>
            <button
              type="button"
              onClick={() => void loadFeed()}
              disabled={loadingFeed}
              aria-label={t('firstResponder.refresh', 'Refrescar cobertura') as string}
              className="p-2 rounded-xl border border-default-token text-muted-token hover:text-zinc-900 dark:hover:text-white disabled:opacity-40 transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center"
            >
              <RefreshCw className={`w-4 h-4 ${loadingFeed ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {!hasCoords && (
            <p
              role="status"
              data-testid="first-responder-no-coords"
              className="text-xs text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2"
            >
              Este proyecto no tiene coordenadas configuradas. Configura la ubicación de la faena para construir un plan de despacho real.
            </p>
          )}

          {feedError && (
            <p className="text-xs text-rose-600 dark:text-rose-400" data-testid="first-responder-feed-error">
              {t('firstResponder.feedError', 'No se pudo cargar la cobertura')}: {humanErrorMessage(feedError)}
            </p>
          )}

          {notice && (
            <p
              className="text-xs text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-xl px-3 py-2"
              data-testid="first-responder-notice"
            >
              {notice}
            </p>
          )}

          {noticeError && (
            <p
              role="alert"
              className="text-xs text-rose-700 dark:text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-xl px-3 py-2"
              data-testid="first-responder-notice-error"
            >
              {humanErrorMessage(noticeError)}
            </p>
          )}

          {/* The panel itself: idle (coverage) when no plan, dispatch view when built. */}
          <FirstResponderDispatchPanel
            plan={plan}
            coverageGaps={coverageGaps}
            responderNameByUid={responderNameByUid}
            onDispatchPrimary={dispatchResponder}
            onPromoteBackup={dispatchResponder}
            onCallMutual={callMutual}
          />
        </>
      )}
    </div>
  );
}
