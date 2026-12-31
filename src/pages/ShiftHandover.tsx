// Praeventio Guard — Sprint K wire UI (2026-05-23) — Cambio de Turno.
//
// Page `/shift-handover`. Service `shiftHandoverService.ts` (startShift +
// logEntry + addHandoverNote + endShift + acknowledgeHandover + summarize)
// + card `ShiftQualityCard.tsx` existían sin page consumidor.
//
// UX:
//   - Botón "Iniciar turno" crea shift activo (un supervisor por turno).
//   - Durante el turno, supervisor agrega entries (log cronológico) y
//     handover notes (categorizadas + severidad) que verá el entrante.
//   - Botón "Cerrar turno" → status endedAt; el entrante hace acknowledge
//     con notas + uid distinto del saliente.
//   - Lista historial de los últimos shifts con badge urgentes/pending.

import { randomId } from "../utils/randomId";
import { useEffect, useMemo, useState, useCallback } from "react";
import { useTranslation } from "react-i18next";
import {
  Clock,
  Plus,
  Loader2,
  AlertTriangle,
  Sun,
  Moon,
  ArrowDownToLine,
} from "lucide-react";

import { useFirebase } from "../contexts/FirebaseContext";
import { useProject } from "../contexts/ProjectContext";
import { useRiskEngine } from "../hooks/useRiskEngine";
import type { RiskNode } from "../types";
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from "../services/zettelkasten/canonicalKindAlias";
import { ShiftQualityCard } from "../components/shiftHandover/ShiftQualityCard";
import { ShiftHandoverPanel } from "../components/shiftHandover/ShiftHandoverPanel";
import { ShiftHandoverHistoryList } from "../components/shiftHandover/ShiftHandoverHistoryList";
import { SupervisorBriefingCard } from "../components/meetingPack/SupervisorBriefingCard";
import { buildSupervisorBriefingPack } from "../services/meetingPack/meetingPackBuilder";
import {
  startShift,
  logEntry,
  addHandoverNote,
  endShift,
  type ShiftRecord,
  type ShiftKind,
  type HandoverCategory,
} from "../services/shiftHandover/shiftHandoverService";
import {
  saveShift,
  patchShift,
  subscribeShifts,
} from "../services/shiftHandover/shiftHandoverStore";
import { logger } from "../utils/logger";

export interface ShiftHandoverZkSummary {
  total: number;
  fatigueShift: number;
  permitsChanges: number;
  criticalAlerts: number;
}

const HANDOVER_FATIGUE_SHIFT_KINDS = new Set([
  "worker-shift-pattern",
  "worker-overtime-alert",
  "fatigue-alert",
  "circadian-alertness-assessment",
]);

const HANDOVER_PERMIT_CHANGE_KINDS = new Set([
  "operational-change-declared",
  "permit-issued",
  "permit-expired",
  "permit-revoked",
  "libro-obras-entry",
]);

const HANDOVER_ALERT_KINDS = new Set([
  "incident-reported",
  "near-miss",
  "stop-work-issued",
  "man-down-confirmed",
  "lone-worker-escalated",
]);

export function summarizeShiftHandoverZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): ShiftHandoverZkSummary {
  let fatigueShift = 0;
  let permitsChanges = 0;
  let criticalAlerts = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === "string" ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === "string" ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === "string" ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (HANDOVER_FATIGUE_SHIFT_KINDS.has(kind)) {
      fatigueShift += 1;
    } else if (HANDOVER_PERMIT_CHANGE_KINDS.has(kind)) {
      permitsChanges += 1;
    } else if (HANDOVER_ALERT_KINDS.has(kind)) {
      criticalAlerts += 1;
    }
  }

  return {
    total: fatigueShift + permitsChanges + criticalAlerts,
    fatigueShift,
    permitsChanges,
    criticalAlerts,
  };
}

// Plan 2026-05-24 §Fase B.6 batch3 — i18n sweep ShiftHandover.
export function ShiftHandover() {
  const { t } = useTranslation();
  const { user } = useFirebase();
  const { selectedProject } = useProject();
  const { nodes: zkNodes = [] } = useRiskEngine();
  const handoverZkSummary = useMemo(
    () => summarizeShiftHandoverZkNodes(zkNodes, selectedProject?.id),
    [zkNodes, selectedProject?.id],
  );

  const SHIFT_KIND_LABELS: Record<ShiftKind, string> = {
    morning: t("shift_handover.kind.morning", "Mañana"),
    afternoon: t("shift_handover.kind.afternoon", "Tarde"),
    night: t("shift_handover.kind.night", "Noche"),
    extended: t("shift_handover.kind.extended", "Extendido"),
  };

  const CATEGORY_LABELS: Record<HandoverCategory, string> = {
    open_incidents: t(
      "shift_handover.category.open_incidents",
      "Incidentes abiertos",
    ),
    equipment_down: t("shift_handover.category.equipment_down", "Equipo fuera"),
    pending_controls: t(
      "shift_handover.category.pending_controls",
      "Controles pendientes",
    ),
    absent_workers: t("shift_handover.category.absent_workers", "Ausencias"),
    restricted_zones: t(
      "shift_handover.category.restricted_zones",
      "Zonas restringidas",
    ),
    active_permits: t(
      "shift_handover.category.active_permits",
      "Permisos activos",
    ),
    admin_pending: t("shift_handover.category.admin_pending", "Administrativo"),
    weather_alert: t("shift_handover.category.weather_alert", "Clima"),
    observation: t("shift_handover.category.observation", "Observación"),
  };

  const [shifts, setShifts] = useState<ShiftRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Form state.
  const [shiftKind, setShiftKind] = useState<ShiftKind>("morning");
  const [logText, setLogText] = useState("");
  const [logRequiresFollowUp, setLogRequiresFollowUp] = useState(false);
  const [noteCategory, setNoteCategory] =
    useState<HandoverCategory>("observation");
  const [noteText, setNoteText] = useState("");
  const [noteSeverity, setNoteSeverity] = useState<
    "info" | "attention" | "urgent"
  >("info");

  useEffect(() => {
    const projectId = selectedProject?.id;
    if (!projectId) {
      setShifts([]);
      setLoading(false);
      return undefined;
    }
    setLoading(true);
    const unsub = subscribeShifts(
      projectId,
      (list) => {
        setShifts(list);
        setLoading(false);
      },
      (err) => {
        logger.warn("shifts_sub_error", { err: String(err) });
        setLoading(false);
      },
    );
    return () => unsub();
  }, [selectedProject?.id]);

  // Turno activo del user actual (solo uno por supervisor).
  const myActiveShift = useMemo(
    () =>
      shifts.find((s) => s.supervisorUid === user?.uid && !s.endedAt) ?? null,
    [shifts, user],
  );

  // Último turno cerrado sin acknowledge — candidato para handover.
  const pendingAck = useMemo(
    () =>
      shifts.find(
        (s) => s.endedAt && !s.acknowledgedAt && s.supervisorUid !== user?.uid,
      ) ?? null,
    [shifts, user],
  );

  const pendingBriefingPack = useMemo(
    () =>
      pendingAck
        ? buildSupervisorBriefingPack({
            supervisorUid: pendingAck.supervisorUid,
            projectId: pendingAck.projectId,
            shiftStart: pendingAck.startedAt,
            workersAssigned: [],
            criticalRisksForToday: [],
            pendingActions: [],
          })
        : null,
    [pendingAck],
  );

  const handleStart = useCallback(async () => {
    if (!user || !selectedProject) {
      setFeedback("Seleccioná un proyecto y autenticación válida.");
      return;
    }
    if (myActiveShift) {
      setFeedback("Ya tenés un turno activo. Cerralo antes de iniciar otro.");
      return;
    }
    try {
      const shift = startShift({
        id: `shift_${Date.now()}_${randomId()}`,
        projectId: selectedProject.id,
        kind: shiftKind,
        supervisorUid: user.uid,
      });
      await saveShift(selectedProject.id, shift);
      setFeedback(`Turno ${SHIFT_KIND_LABELS[shiftKind]} iniciado.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn("startShift failed", { err: msg });
      setFeedback(msg);
    }
  }, [user, selectedProject, myActiveShift, shiftKind]);

  const handleLogEntry = useCallback(async () => {
    if (!myActiveShift || !user || !selectedProject) return;
    try {
      const updated = logEntry(myActiveShift, {
        authorUid: user.uid,
        authorRole: "supervisor",
        text: logText,
        requiresFollowUp: logRequiresFollowUp,
      });
      await patchShift(selectedProject.id, myActiveShift.id, {
        logEntries: updated.logEntries,
      });
      setLogText("");
      setLogRequiresFollowUp(false);
      setFeedback("Entrada de log agregada.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback(msg);
    }
  }, [myActiveShift, user, selectedProject, logText, logRequiresFollowUp]);

  const handleAddNote = useCallback(async () => {
    if (!myActiveShift || !selectedProject) return;
    try {
      const updated = addHandoverNote(myActiveShift, {
        category: noteCategory,
        text: noteText,
        severity: noteSeverity,
      });
      await patchShift(selectedProject.id, myActiveShift.id, {
        handoverNotes: updated.handoverNotes,
      });
      setNoteText("");
      setFeedback("Nota de handover agregada.");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback(msg);
    }
  }, [myActiveShift, selectedProject, noteCategory, noteText, noteSeverity]);

  const handleEnd = useCallback(async () => {
    if (!myActiveShift || !selectedProject) return;
    try {
      const ended = endShift(myActiveShift);
      await patchShift(selectedProject.id, myActiveShift.id, {
        endedAt: ended.endedAt,
      });
      setFeedback(
        "Turno cerrado. El siguiente supervisor puede hacer handover.",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback(msg);
    }
  }, [myActiveShift, selectedProject]);

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        <header>
          <h1 className="text-2xl font-black text-primary-token tracking-tight flex items-center gap-2">
            <Clock className="w-6 h-6 text-indigo-500" />{" "}
            {t("shift_handover.title", "Cambio de turno")}
          </h1>
          <p className="text-xs text-zinc-500 mt-1 max-w-2xl">
            {t(
              "shift_handover.subtitle",
              "Handover formal supervisor saliente → supervisor entrante. Log cronológico durante el turno + notas categorizadas con severidad para que el entrante priorice al recibir.",
            )}
          </p>
        </header>

        {handoverZkSummary.total > 0 && (
          <div
            data-testid="shift-handover-zk-summary"
            className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
          >
            <span className="font-semibold">
              Contexto ZK Cambio de Turno ({handoverZkSummary.total})
            </span>
            {handoverZkSummary.fatigueShift > 0 && (
              <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
                Fatiga/Turnos: {handoverZkSummary.fatigueShift}
              </span>
            )}
            {handoverZkSummary.permitsChanges > 0 && (
              <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
                Permisos/Cambios/Libro: {handoverZkSummary.permitsChanges}
              </span>
            )}
            {handoverZkSummary.criticalAlerts > 0 && (
              <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
                Alertas críticas: {handoverZkSummary.criticalAlerts}
              </span>
            )}
          </div>
        )}

        {!selectedProject ? (
          <div className="rounded-2xl border border-default-token bg-elevated p-6 text-center text-sm text-zinc-500">
            {t(
              "shift_handover.empty.select_project",
              "Seleccioná un proyecto para iniciar turnos.",
            )}
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center py-16 text-zinc-500">
            <Loader2 className="w-6 h-6 animate-spin" />
          </div>
        ) : (
          <>
            {feedback && (
              <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                <span>{feedback}</span>
              </div>
            )}

            {/* Pending acknowledge banner. */}
            {pendingAck && (
              <section className="rounded-2xl border border-rose-200 dark:border-rose-800 bg-rose-50/60 dark:bg-rose-900/20 p-4 space-y-3">
                <h2 className="text-sm font-black text-rose-700 dark:text-rose-300 uppercase tracking-widest flex items-center gap-2">
                  <ArrowDownToLine className="w-4 h-4" />{" "}
                  {t(
                    "shift_handover.pending_ack.heading",
                    "Handover pendiente de recibir",
                  )}
                </h2>
                <p className="text-xs text-rose-700 dark:text-rose-300">
                  {t("shift_handover.pending_ack.summary", {
                    defaultValue:
                      "El supervisor saliente cerró el turno {{kind}} con {{notes}} nota(s) y {{followups}} follow-up(s). Confirmá la recepción para tomar el turno entrante.",
                    kind: SHIFT_KIND_LABELS[pendingAck.kind],
                    notes: pendingAck.handoverNotes.length,
                    followups: pendingAck.logEntries.filter(
                      (e) => e.requiresFollowUp,
                    ).length,
                  })}
                </p>
                <ShiftQualityCard shift={pendingAck} />
                {pendingBriefingPack && (
                  <SupervisorBriefingCard pack={pendingBriefingPack} />
                )}
                <ShiftHandoverPanel
                  projectId={selectedProject.id}
                  currentUid={user?.uid ?? ""}
                  currentRole="supervisor"
                  shift={pendingAck}
                  onShiftUpdated={(next) => {
                    setShifts((current) =>
                      current.map((existing) =>
                        existing.id === next.id ? next : existing,
                      ),
                    );
                  }}
                  onError={(message) => setFeedback(message)}
                />
              </section>
            )}

            {/* My active shift OR start form. */}
            {myActiveShift ? (
              <section className="rounded-2xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50/40 dark:bg-indigo-900/15 p-4 space-y-4">
                <h2 className="text-sm font-black text-indigo-700 dark:text-indigo-300 uppercase tracking-widest flex items-center gap-2">
                  {myActiveShift.kind === "night" ? (
                    <Moon className="w-4 h-4" />
                  ) : (
                    <Sun className="w-4 h-4" />
                  )}
                  {t("shift_handover.active.heading", {
                    defaultValue: "Turno activo: {{kind}}",
                    kind: SHIFT_KIND_LABELS[myActiveShift.kind],
                  })}
                </h2>
                <ShiftQualityCard shift={myActiveShift} />

                {/* Log entry form. */}
                <div className="space-y-2">
                  <h3 className="text-xs font-black text-secondary-token">
                    {t("shift_handover.log.heading", {
                      defaultValue:
                        "Agregar entrada al log ({{count}} entradas)",
                      count: myActiveShift.logEntries.length,
                    })}
                  </h3>
                  <input
                    type="text"
                    value={logText}
                    onChange={(e) => setLogText(e.target.value)}
                    placeholder={t(
                      "shift_handover.log.placeholder",
                      "Descripción de lo que pasó (min 5 chars)…",
                    )}
                    className="w-full rounded-lg border border-default-token bg-surface px-2 py-1.5 text-xs text-primary-token"
                  />
                  <label className="flex items-center gap-2 text-[10px] text-secondary-token">
                    <input
                      type="checkbox"
                      checked={logRequiresFollowUp}
                      onChange={(e) => setLogRequiresFollowUp(e.target.checked)}
                    />
                    {t(
                      "shift_handover.log.requires_followup",
                      "Requiere follow-up del próximo turno",
                    )}
                  </label>
                  <button
                    type="button"
                    onClick={handleLogEntry}
                    disabled={logText.trim().length < 5}
                    className="px-3 py-1 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white"
                  >
                    {t("shift_handover.log.submit", "Agregar entrada")}
                  </button>
                </div>

                {/* Handover note form. */}
                <div className="space-y-2 pt-3 border-t border-indigo-200 dark:border-indigo-800">
                  <h3 className="text-xs font-black text-secondary-token">
                    {t("shift_handover.note.heading", {
                      defaultValue: "Nota para handover ({{count}} notas)",
                      count: myActiveShift.handoverNotes.length,
                    })}
                  </h3>
                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={noteCategory}
                      onChange={(e) =>
                        setNoteCategory(e.target.value as HandoverCategory)
                      }
                      className="rounded-lg border border-default-token bg-surface px-2 py-1.5 text-xs text-primary-token"
                    >
                      {Object.entries(CATEGORY_LABELS).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                    <select
                      value={noteSeverity}
                      onChange={(e) =>
                        setNoteSeverity(
                          e.target.value as "info" | "attention" | "urgent",
                        )
                      }
                      className="rounded-lg border border-default-token bg-surface px-2 py-1.5 text-xs text-primary-token"
                    >
                      <option value="info">
                        {t("shift_handover.severity.info", "Info")}
                      </option>
                      <option value="attention">
                        {t("shift_handover.severity.attention", "Atención")}
                      </option>
                      <option value="urgent">
                        {t("shift_handover.severity.urgent", "Urgente")}
                      </option>
                    </select>
                  </div>
                  <input
                    type="text"
                    value={noteText}
                    onChange={(e) => setNoteText(e.target.value)}
                    placeholder={t(
                      "shift_handover.note.placeholder",
                      "Nota para el supervisor entrante (min 5 chars)…",
                    )}
                    className="w-full rounded-lg border border-default-token bg-surface px-2 py-1.5 text-xs text-primary-token"
                  />
                  <button
                    type="button"
                    onClick={handleAddNote}
                    disabled={noteText.trim().length < 5}
                    className="px-3 py-1 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white"
                  >
                    {t("shift_handover.note.submit", "Agregar nota")}
                  </button>
                </div>

                <div className="pt-3 border-t border-indigo-200 dark:border-indigo-800">
                  <button
                    type="button"
                    onClick={handleEnd}
                    className="px-3 py-1.5 rounded-lg text-xs font-black uppercase tracking-widest bg-zinc-700 hover:bg-zinc-600 text-white"
                  >
                    {t("shift_handover.cta_end", "Cerrar turno")}
                  </button>
                </div>
              </section>
            ) : (
              <section className="rounded-2xl border border-default-token bg-elevated p-4 space-y-3">
                <h2 className="text-sm font-black text-secondary-token uppercase tracking-widest">
                  {t("shift_handover.start.heading", "Iniciar turno")}
                </h2>
                <div className="flex flex-wrap gap-2">
                  {(
                    Object.entries(SHIFT_KIND_LABELS) as Array<
                      [ShiftKind, string]
                    >
                  ).map(([k, v]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setShiftKind(k)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold ${
                        shiftKind === k
                          ? "bg-indigo-600 text-white"
                          : "bg-zinc-100 dark:bg-zinc-800 text-secondary-token hover:bg-zinc-200 dark:hover:bg-zinc-700"
                      }`}
                    >
                      {v}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={handleStart}
                  disabled={!user}
                  className="rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white px-3 py-2 text-xs font-black uppercase tracking-widest flex items-center gap-2"
                >
                  <Plus className="w-4 h-4" />{" "}
                  {t("shift_handover.cta_start", "Iniciar turno")}
                </button>
              </section>
            )}

            {/* Historial — endpoint real con quality scores (anti-stub). */}
            {selectedProject && (
              <section className="space-y-2">
                <h2 className="text-xs font-black text-zinc-500 uppercase tracking-widest">
                  {t("shift_handover.history.heading", "Historial reciente")}
                </h2>
                <ShiftHandoverHistoryList
                  projectId={selectedProject.id}
                  defaultDays={30}
                />
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export default ShiftHandover;
