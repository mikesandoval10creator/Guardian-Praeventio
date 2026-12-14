// Praeventio Guard — Advisory Risk -> EPP -> Training suggestions card.
//
// Surfaces POST /api/zettelkasten/risk-control-suggestions (deterministic
// DS 594 / DS 132 / DS 78 / Ley 16.744 / Ley 20.949 / MINSAL rule engine) on
// Risks.tsx. Advisory only: recommends controls, EPP, and worker training
// gaps without writing to Firestore or blocking the worker.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  GraduationCap,
  HardHat,
  Info,
  Loader2,
  ShieldCheck,
  Sparkles,
  Users,
} from 'lucide-react';
import { Card, Button } from '../shared/Card';
import { apiAuthHeaders } from '../../lib/apiAuth';
import { humanErrorMessage } from '../../lib/humanError';
import type { EdgeSuggestion } from '../../services/zettelkasten/riskOrchestrator';
import type { RiskNode, Worker } from '../../types';

export interface RiskControlSuggestionsCardProps {
  projectId: string | null;
  industry?: string | null;
  riskNodes?: RiskNode[];
  workers?: Worker[];
}

interface SuggestionsApiResponse {
  advisory?: boolean;
  suggestions?: EdgeSuggestion[];
  error?: string;
}

const INDUSTRY_ALIAS_TO_PREFIX: Record<string, string> = {
  mining: 'GP-MIN',
  mineria: 'GP-MIN',
  construction: 'GP-CONS',
  construccion: 'GP-CONS',
  energy: 'GP-ELEC',
  energia: 'GP-ELEC',
};

/** Derives a major GP-* sector prefix when available for EPP fallback lookup. */
export function resolveIndustryPrefix(industry?: string | null): string | undefined {
  const raw = industry?.trim();
  if (!raw) return undefined;
  if (/^GP-[A-Z0-9]+/i.test(raw)) {
    const parts = raw.toUpperCase().split('-');
    return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : raw.toUpperCase();
  }
  const normalized = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return INDUSTRY_ALIAS_TO_PREFIX[normalized];
}

export function RiskControlSuggestionsCard({
  projectId,
  industry,
  riskNodes = [],
  workers = [],
}: RiskControlSuggestionsCardProps) {
  const [selectedRiskId, setSelectedRiskId] = useState<string>('');
  const [riskTypeInput, setRiskTypeInput] = useState<string>('');
  const [suggestions, setSuggestions] = useState<EdgeSuggestion[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const autoSelectedProjectRef = useRef<string | null>(null);

  const industryPrefix = useMemo(() => resolveIndustryPrefix(industry), [industry]);

  const activeWorkersPayload = useMemo(
    () =>
      workers
        .filter((w) => w.status === 'active')
        .map((w) => ({
          uid: w.id,
          activeTrainings: Array.isArray(w.certifications) ? w.certifications : [],
        })),
    [workers],
  );

  const workerNameByUid = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of workers) {
      map.set(w.id, w.name || w.id);
    }
    return map;
  }, [workers]);

  const fetchSuggestions = useCallback(
    async (queryRiskType: string, riskNodeId?: string) => {
      const trimmed = queryRiskType.trim();
      if (!projectId || !trimmed) return;

      controllerRef.current?.abort();
      const ctl = new AbortController();
      controllerRef.current = ctl;

      setLoading(true);
      setErrorCode(null);

      try {
        const res = await fetch('/api/zettelkasten/risk-control-suggestions', {
          method: 'POST',
          signal: ctl.signal,
          headers: {
            'Content-Type': 'application/json',
            ...(await apiAuthHeaders()),
          },
          body: JSON.stringify({
            projectId,
            riskType: trimmed,
            ...(industryPrefix ? { industryPrefix } : {}),
            ...(riskNodeId ? { riskNodeId } : {}),
            ...(activeWorkersPayload.length > 0
              ? { assignedWorkers: activeWorkersPayload }
              : {}),
          }),
        });

        const body = (await res.json().catch(() => ({}))) as SuggestionsApiResponse;
        if (!res.ok) {
          throw new Error(body.error ?? `http_${res.status}`);
        }
        if (!ctl.signal.aborted) {
          setSuggestions(Array.isArray(body.suggestions) ? body.suggestions : []);
        }
      } catch (err) {
        if (ctl.signal.aborted) return;
        const code = err instanceof Error ? err.message : 'internal_error';
        setErrorCode(code);
        setSuggestions(null);
      } finally {
        if (!ctl.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [projectId, industryPrefix, activeWorkersPayload],
  );

  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
    };
  }, []);

  // Reset state and abort any in-flight request whenever projectId changes.
  useEffect(() => {
    controllerRef.current?.abort();
    autoSelectedProjectRef.current = null;
    setSelectedRiskId('');
    setRiskTypeInput('');
    setSuggestions(null);
    setErrorCode(null);
    setLoading(false);
  }, [projectId]);

  // Auto-select the first project risk node once per project when available.
  useEffect(() => {
    if (!projectId) return;
    if (autoSelectedProjectRef.current === projectId) return;
    if (riskNodes.length > 0) {
      autoSelectedProjectRef.current = projectId;
      const first = riskNodes[0];
      setSelectedRiskId(first.id);
      setRiskTypeInput(first.title);
      void fetchSuggestions(first.title, first.id);
    }
  }, [projectId, riskNodes, fetchSuggestions]);

  const handleSelectNode = (node: RiskNode) => {
    setSelectedRiskId(node.id);
    setRiskTypeInput(node.title);
    void fetchSuggestions(node.title, node.id);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const matchedNode = riskNodes.find(
      (n) => n.id === selectedRiskId && n.title.trim() === riskTypeInput.trim(),
    );
    void fetchSuggestions(riskTypeInput, matchedNode?.id);
  };

  const eppSuggestions = useMemo(
    () => (suggestions ?? []).filter((s) => s.type === 'requires' && s.toNodeRef.kind === 'EPP'),
    [suggestions],
  );
  const trainingSuggestions = useMemo(
    () =>
      (suggestions ?? []).filter((s) => s.type === 'requires' && s.toNodeRef.kind === 'TRAINING'),
    [suggestions],
  );
  const workerGaps = useMemo(
    () => (suggestions ?? []).filter((s) => s.type === 'assigned_to'),
    [suggestions],
  );
  const rationales = useMemo(() => {
    const seen = new Set<string>();
    for (const s of suggestions ?? []) {
      if (s.type === 'requires' && s.rationale) seen.add(s.rationale);
    }
    return Array.from(seen);
  }, [suggestions]);

  if (!projectId) {
    return (
      <Card
        data-testid="risk-control-suggestions-empty-project"
        className="p-4 sm:p-5 bg-surface border border-default-token"
      >
        <div className="flex items-center gap-2 text-xs text-secondary-token">
          <Info className="w-4 h-4 text-teal-500 shrink-0" aria-hidden="true" />
          <span>
            Selecciona un proyecto para consultar recomendaciones de EPP, controles y capacitación.
          </span>
        </div>
      </Card>
    );
  }

  return (
    <Card
      data-testid="risk-control-suggestions-card"
      className="p-5 sm:p-6 bg-surface text-primary-token border border-default-token shadow-mode space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="bg-teal-500/10 p-2 rounded-xl border border-teal-500/20 shrink-0">
            <Sparkles className="w-4 h-4 text-teal-500" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm sm:text-base font-black uppercase tracking-tight">
              Asesor de Controles, EPP y Capacitación
            </h3>
            <p className="text-xs text-secondary-token">
              Reglas normativas chilenas (DS 594, DS 132, DS 78, Ley 16.744, MINSAL) — sólo orientación preventiva.
            </p>
          </div>
        </div>
        <span
          data-testid="risk-control-advisory-badge"
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold uppercase tracking-widest bg-teal-500/10 text-teal-600 dark:text-teal-400 border border-teal-500/20"
        >
          <ShieldCheck className="w-3 h-3" aria-hidden="true" />
          Solo recomendación · No bloquea
        </span>
      </div>

      {riskNodes.length > 0 && (
        <div className="flex flex-wrap gap-2" aria-label="Riesgos del proyecto">
          {riskNodes.slice(0, 8).map((node) => {
            const active = selectedRiskId === node.id;
            return (
              <button
                key={node.id}
                type="button"
                data-testid={`risk-suggestion-chip-${node.id}`}
                onClick={() => handleSelectNode(node)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors ${
                  active
                    ? 'bg-teal-500/15 border-teal-500 text-teal-700 dark:text-teal-300'
                    : 'bg-elevated border-default-token text-secondary-token hover:text-primary-token'
                }`}
              >
                {node.title}
              </button>
            );
          })}
        </div>
      )}

      <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-2">
        <label className="flex-1">
          <span className="sr-only">Tipo o descripción de riesgo</span>
          <input
            type="text"
            data-testid="risk-suggestion-input"
            value={riskTypeInput}
            onChange={(e) => setRiskTypeInput(e.target.value)}
            placeholder="Ej: Trabajo en altura, exposición a sílice, espacio confinado…"
            className="w-full rounded-xl bg-elevated border border-default-token px-3 py-2 text-sm text-primary-token placeholder:text-muted-token focus:outline-none focus:ring-2 focus:ring-teal-500/40"
          />
        </label>
        <Button
          type="submit"
          data-testid="risk-suggestion-submit"
          disabled={loading || riskTypeInput.trim().length === 0}
          className="bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 rounded-xl text-xs font-black uppercase tracking-widest shrink-0 disabled:opacity-50"
        >
          {loading ? 'Consultando…' : 'Consultar sugerencias'}
        </Button>
      </form>

      {loading && (
        <div
          data-testid="risk-suggestion-loading"
          className="flex items-center gap-2 text-xs text-muted-token py-2"
          aria-busy="true"
        >
          <Loader2 className="w-4 h-4 animate-spin text-teal-500" aria-hidden="true" />
          <span>Calculando controles, EPP y brechas de capacitación…</span>
        </div>
      )}

      {errorCode && !loading && (
        <div
          role="alert"
          data-testid="risk-suggestion-error"
          className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="flex-1 space-y-1">
            <p>{humanErrorMessage(errorCode)}</p>
            <button
              type="button"
              onClick={() => void fetchSuggestions(riskTypeInput, selectedRiskId || undefined)}
              className="font-bold uppercase tracking-widest text-[10px] underline"
            >
              Reintentar
            </button>
          </div>
        </div>
      )}

      {suggestions && !loading && !errorCode && (
        <div data-testid="risk-suggestion-results" className="space-y-4">
          {suggestions.length === 0 ? (
            <p
              data-testid="risk-suggestion-empty"
              className="text-xs text-secondary-token bg-elevated border border-default-token rounded-xl p-3"
            >
              No se encontraron sugerencias adicionales para este riesgo.
            </p>
          ) : (
            <>
              {rationales.length > 0 && (
                <div
                  data-testid="risk-suggestion-rationales"
                  className="rounded-xl bg-elevated border border-default-token p-3 space-y-1"
                >
                  {rationales.map((r) => (
                    <p key={r} className="text-xs text-secondary-token leading-relaxed">
                      {r}
                    </p>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="rounded-xl bg-elevated border border-default-token p-3 space-y-2">
                  <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-primary-token">
                    <HardHat className="w-4 h-4 text-amber-500" aria-hidden="true" />
                    <span>EPP sugerido ({eppSuggestions.length})</span>
                  </div>
                  {eppSuggestions.length > 0 ? (
                    <ul data-testid="risk-suggestion-epp-list" className="flex flex-wrap gap-1.5">
                      {eppSuggestions.map((s) => (
                        <li
                          key={`${s.fromNodeId}-${s.toNodeRef.label}`}
                          className="px-2.5 py-1 rounded-lg bg-surface border border-default-token text-xs font-medium text-primary-token"
                        >
                          {s.toNodeRef.label}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted-token">Sin EPP específico sugerido.</p>
                  )}
                </div>

                <div className="rounded-xl bg-elevated border border-default-token p-3 space-y-2">
                  <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-primary-token">
                    <GraduationCap className="w-4 h-4 text-violet-500" aria-hidden="true" />
                    <span>Capacitaciones sugeridas ({trainingSuggestions.length})</span>
                  </div>
                  {trainingSuggestions.length > 0 ? (
                    <ul
                      data-testid="risk-suggestion-training-list"
                      className="flex flex-wrap gap-1.5"
                    >
                      {trainingSuggestions.map((s) => (
                        <li
                          key={`${s.fromNodeId}-${s.toNodeRef.label}`}
                          className="px-2.5 py-1 rounded-lg bg-surface border border-default-token text-xs font-medium text-primary-token"
                        >
                          {s.toNodeRef.label}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted-token">
                      Sin capacitaciones normativas específicas para esta descripción.
                    </p>
                  )}
                </div>
              </div>

              {workerGaps.length > 0 && (
                <div
                  data-testid="risk-suggestion-worker-gaps"
                  className="rounded-xl bg-amber-500/10 border border-amber-500/20 p-3 space-y-2"
                >
                  <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-amber-700 dark:text-amber-300">
                    <Users className="w-4 h-4" aria-hidden="true" />
                    <span>Brechas de capacitación en cuadrilla ({workerGaps.length})</span>
                  </div>
                  <ul className="space-y-1">
                    {workerGaps.map((g) => (
                      <li
                        key={`${g.fromNodeId}-${g.toNodeRef.label}`}
                        className="text-xs text-secondary-token flex items-center justify-between gap-2"
                      >
                        <span className="font-semibold text-primary-token">
                          {workerNameByUid.get(g.fromNodeId) ?? g.fromNodeId}
                        </span>
                        <span className="px-2 py-0.5 rounded bg-surface border border-default-token text-[11px]">
                          {g.toNodeRef.label}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Card>
  );
}
