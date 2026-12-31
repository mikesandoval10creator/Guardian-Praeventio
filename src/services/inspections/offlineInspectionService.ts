// Praeventio Guard — Sprint 42 Fase F.6: Modo Sin Señal para Inspecciones.
//
// Cierra Plan F.6 "Modo Sin Señal para Inspecciones" + P42-01 (templates con
// ítems reales verificables por `validateSession`).
//
// El servicio es 100% determinístico y sin I/O:
//   - No toca IndexedDB ni el FS (lo hace el caller).
//   - No sube Blobs (los reemplaza por un placeholder de storage path).
//   - Mismo input → mismo sessionId (content-addressed con sha256).

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type {
  OfflineInspectionZkNodeType,
  RiskNodePayload,
} from '../zettelkasten/types';

// ────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────

export type InspectionItemKind = 'yes_no' | 'photo' | 'text' | 'rating';

export interface InspectionItem {
  id: string;
  label: string;
  kind: InspectionItemKind;
  required: boolean;
}

export interface InspectionTemplate {
  id: string;
  title: string;
  items: InspectionItem[];
}

export interface InspectionContext {
  projectId: string;
  workerUid: string;
  /** Epoch ms cuando arrancó la inspección (provisto por caller). */
  startedAt: number;
}

export type InspectionResponse =
  | { kind: 'yes_no'; value: 'yes' | 'no' | 'na' }
  | { kind: 'photo'; blobRef: string }
  | { kind: 'text'; value: string }
  | { kind: 'rating'; value: number };

export interface InspectionObservation {
  itemId: string;
  response: InspectionResponse;
  notes?: string;
  photoBlobRef?: string;
  locationLatLng?: { lat: number; lng: number };
}

export type InspectionSyncStatus = 'draft' | 'queued' | 'synced';

export interface InspectionSession {
  id: string;
  templateId: string;
  projectId: string;
  workerUid: string;
  startedAt: number;
  observations: InspectionObservation[];
  syncStatus: InspectionSyncStatus;
  syncedAt?: number;
}

export interface ValidationResult {
  valid: boolean;
  missingRequired: string[];
}

export interface SyncReadyPayload {
  id: string;
  templateId: string;
  projectId: string;
  workerUid: string;
  startedAt: number;
  observations: Array<{
    itemId: string;
    response: InspectionResponse;
    notes?: string;
    photoStoragePath?: string;
    locationLatLng?: { lat: number; lng: number };
  }>;
}

// ────────────────────────────────────────────────────────────────────────
// P42-01: Canonical launch checklist templates (shared by UI and server).
// Every template carries real items (`items.length === itemCount`).
// ────────────────────────────────────────────────────────────────────────

export const LAUNCH_INSPECTION_TEMPLATES: readonly InspectionTemplate[] = [
  {
    id: 'tpl_altura_v1',
    title: 'Inspección Trabajo en Altura',
    items: [
      { id: 'alt_1', label: 'Arnés de cuerpo completo inspeccionado y vigente', kind: 'yes_no', required: true },
      { id: 'alt_2', label: 'Línea de vida / cabo de vida con amortiguador sin daños', kind: 'yes_no', required: true },
      { id: 'alt_3', label: 'Punto de anclaje certificado (≥ 22 kN)', kind: 'yes_no', required: true },
      { id: 'alt_4', label: 'Casco con barbiquejo ajustado', kind: 'yes_no', required: true },
      { id: 'alt_5', label: 'Superficie o andamio nivelado y con rodapiés', kind: 'yes_no', required: true },
      { id: 'alt_6', label: 'Zona inferior delimitada contra caída de objetos', kind: 'yes_no', required: true },
      { id: 'alt_7', label: 'Permiso de trabajo en altura firmado', kind: 'yes_no', required: true },
      { id: 'alt_8', label: 'Plan de rescate en altura disponible en terreno', kind: 'yes_no', required: true },
    ],
  },
  {
    id: 'tpl_loto_v1',
    title: 'Inspección LOTO / Bloqueo',
    items: [
      { id: 'loto_1', label: 'Fuentes de energía identificadas y aisladas', kind: 'yes_no', required: true },
      { id: 'loto_2', label: 'Candado personal instalado en punto de bloqueo', kind: 'yes_no', required: true },
      { id: 'loto_3', label: 'Tarjeta de identificación legible y firmada', kind: 'yes_no', required: true },
      { id: 'loto_4', label: 'Energía residual liberada o contenida', kind: 'yes_no', required: true },
      { id: 'loto_5', label: 'Prueba de energía cero verificada', kind: 'yes_no', required: true },
      { id: 'loto_6', label: 'Personal afectado notificado del bloqueo', kind: 'yes_no', required: true },
    ],
  },
  {
    id: 'tpl_caliente_v1',
    title: 'Trabajo en Caliente',
    items: [
      { id: 'cal_1', label: 'Área despejada de materiales combustibles (radio 11 m)', kind: 'yes_no', required: true },
      { id: 'cal_2', label: 'Extintor PQS/CO2 vigente y accesible en el punto', kind: 'yes_no', required: true },
      { id: 'cal_3', label: 'Biombos o mantas ignífugas instalados', kind: 'yes_no', required: true },
      { id: 'cal_4', label: 'Equipos de soldadura/oxicorte sin fugas ni cables dañados', kind: 'yes_no', required: true },
      { id: 'cal_5', label: 'EPP de trabajo en caliente completo (careta, guantes, coleto)', kind: 'yes_no', required: true },
      { id: 'cal_6', label: 'Vigilante de fuego asignado durante y post-trabajo', kind: 'yes_no', required: true },
      { id: 'cal_7', label: 'Permiso de trabajo en caliente autorizado', kind: 'yes_no', required: true },
    ],
  },
  {
    id: 'tpl_confinado_v1',
    title: 'Espacios Confinados',
    items: [
      { id: 'conf_1', label: 'Medición atmosférica inicial realizada (O2, LEL, CO, H2S)', kind: 'yes_no', required: true },
      { id: 'conf_2', label: 'Monitoreo continuo de gases operativo', kind: 'yes_no', required: true },
      { id: 'conf_3', label: 'Ventilación forzada instalada y verificada', kind: 'yes_no', required: true },
      { id: 'conf_4', label: 'Aislamiento y bloqueo de líneas de entrada (LOTO)', kind: 'yes_no', required: true },
      { id: 'conf_5', label: 'Vigía exterior asignado con comunicación permanente', kind: 'yes_no', required: true },
      { id: 'conf_6', label: 'Trípode, winche y arnés de rescate listos', kind: 'yes_no', required: true },
      { id: 'conf_7', label: 'Iluminación antiexplosiva o de bajo voltaje', kind: 'yes_no', required: true },
      { id: 'conf_8', label: 'Control de ingreso y salida de personal activo', kind: 'yes_no', required: true },
      { id: 'conf_9', label: 'Permiso de ingreso a espacio confinado firmado', kind: 'yes_no', required: true },
    ],
  },
  {
    id: 'tpl_epp_v1',
    title: 'EPP — Recorrido General',
    items: [
      { id: 'epp_1', label: 'Casco de seguridad certificado en buen estado', kind: 'yes_no', required: true },
      { id: 'epp_2', label: 'Lentes de seguridad con protección lateral', kind: 'yes_no', required: true },
      { id: 'epp_3', label: 'Calzado de seguridad con puntera reforzada', kind: 'yes_no', required: true },
      { id: 'epp_4', label: 'Chaleco o ropa de alta visibilidad', kind: 'yes_no', required: true },
      { id: 'epp_5', label: 'Guantes y protección auditiva acordes a la tarea', kind: 'yes_no', required: true },
    ],
  },
  {
    id: 'tpl_orden_aseo_v1',
    title: 'Orden y Aseo (5S)',
    items: [
      { id: 'oa_1', label: 'Pasillos y vías de evacuación despejados', kind: 'yes_no', required: true },
      { id: 'oa_2', label: 'Herramientas almacenadas y sin cables atravesados', kind: 'yes_no', required: true },
      { id: 'oa_3', label: 'Residuos segregados en contenedores rotulados', kind: 'yes_no', required: true },
      { id: 'oa_4', label: 'Pisos secos y libres de derrames o tropiezos', kind: 'yes_no', required: true },
      { id: 'oa_5', label: 'Extintores y salidas de emergencia visibles y sin obstrucciones', kind: 'yes_no', required: true },
      { id: 'oa_6', label: 'Iluminación y señalética en buen estado', kind: 'yes_no', required: true },
    ],
  },
];

export function getInspectionTemplate(
  templateId: string,
): InspectionTemplate | undefined {
  return LAUNCH_INSPECTION_TEMPLATES.find((tpl) => tpl.id === templateId);
}

// ────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────

export function startInspection(
  templateId: string,
  ctx: InspectionContext,
): InspectionSession {
  const id = computeSessionId(templateId, ctx);
  return {
    id,
    templateId,
    projectId: ctx.projectId,
    workerUid: ctx.workerUid,
    startedAt: ctx.startedAt,
    observations: [],
    syncStatus: 'draft',
  };
}

export function recordObservation(
  session: InspectionSession,
  itemId: string,
  response: InspectionResponse,
  extra: {
    notes?: string;
    photoBlobRef?: string;
    locationLatLng?: { lat: number; lng: number };
  } = {},
): InspectionSession {
  const newObs: InspectionObservation = {
    itemId,
    response,
    ...(extra.notes !== undefined ? { notes: extra.notes } : {}),
    ...(extra.photoBlobRef !== undefined
      ? { photoBlobRef: extra.photoBlobRef }
      : {}),
    ...(extra.locationLatLng !== undefined
      ? { locationLatLng: extra.locationLatLng }
      : {}),
  };
  const filtered = session.observations.filter((o) => o.itemId !== itemId);
  return {
    ...session,
    observations: [...filtered, newObs],
  };
}

export function validateSession(
  session: InspectionSession,
  template: InspectionTemplate,
): ValidationResult {
  if (session.templateId !== template.id) {
    return {
      valid: false,
      missingRequired: template.items
        .filter((i) => i.required)
        .map((i) => i.id),
    };
  }
  const answered = new Set(session.observations.map((o) => o.itemId));
  const missing = template.items
    .filter((i) => i.required && !answered.has(i.id))
    .map((i) => i.id);
  return { valid: missing.length === 0, missingRequired: missing };
}

export function prepareForSync(session: InspectionSession): SyncReadyPayload {
  return {
    id: session.id,
    templateId: session.templateId,
    projectId: session.projectId,
    workerUid: session.workerUid,
    startedAt: session.startedAt,
    observations: session.observations.map((o) => {
      const hasPhoto = o.photoBlobRef !== undefined || o.response.kind === 'photo';
      const photoStoragePath = hasPhoto
        ? `inspections/${session.id}/${o.itemId}.jpg`
        : undefined;
      const response: InspectionResponse =
        o.response.kind === 'photo'
          ? { kind: 'photo', blobRef: photoStoragePath ?? '' }
          : o.response;
      return {
        itemId: o.itemId,
        response,
        ...(o.notes !== undefined ? { notes: o.notes } : {}),
        ...(photoStoragePath !== undefined ? { photoStoragePath } : {}),
        ...(o.locationLatLng !== undefined
          ? { locationLatLng: o.locationLatLng }
          : {}),
      };
    }),
  };
}

export function markSynced(
  session: InspectionSession,
  syncedAt: number,
): InspectionSession {
  return { ...session, syncStatus: 'synced', syncedAt };
}

export function markQueued(session: InspectionSession): InspectionSession {
  return { ...session, syncStatus: 'queued' };
}

// ────────────────────────────────────────────────────────────────────────
// Internals
// ────────────────────────────────────────────────────────────────────────

function computeSessionId(
  templateId: string,
  ctx: InspectionContext,
): string {
  const canonical = JSON.stringify({
    templateId,
    projectId: ctx.projectId,
    workerUid: ctx.workerUid,
    startedAt: ctx.startedAt,
  });
  return bytesToHex(sha256(new TextEncoder().encode(canonical))).slice(0, 32);
}

// ────────────────────────────────────────────────────────────────────────
// PR F9-2 (Ola 5) — Pure Zettelkasten inspection builder (type-only import).
// ZERO PII: never copies workerUid / responsibleUid / emails.
// ────────────────────────────────────────────────────────────────────────

export function classifyInspectionZkType(
  templateId?: string,
): OfflineInspectionZkNodeType {
  if (!templateId) return 'inspection-pre-task';
  const normalized = templateId.toLowerCase();
  if (/equip|maquin|vehic|herram|grua|loto/.test(normalized)) {
    return 'inspection-equipment';
  }
  if (/area|zona|orden|aseo|bodega|faena|altura|excav|confin/.test(normalized)) {
    return 'inspection-area';
  }
  return 'inspection-pre-task';
}

export function buildOfflineInspectionZkNode(input: {
  id: string;
  templateId: string;
  projectId: string;
  observationCount: number;
  completedAt?: string;
}): RiskNodePayload {
  const type = classifyInspectionZkType(input.templateId);
  return {
    type,
    severity: 'info',
    title: `Inspección completada (${input.templateId})`,
    description: `Inspección offline completada (${type}) con ${input.observationCount} observación(es).`,
    metadata: {
      inspectionId: input.id,
      templateId: input.templateId,
      observationCount: input.observationCount,
      ...(input.completedAt ? { completedAt: input.completedAt } : {}),
    },
    connections: [input.projectId, input.id],
    references: ['DS-594', 'NCh-432'],
  };
}
