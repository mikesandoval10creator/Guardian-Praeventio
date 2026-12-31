// Praeventio Guard — Sprint 39 Fase H.2: Libro de Obra Digital Preventivo.
//
// Cierra: Documento usuario "Recomendaciones nuevas §6"
//         Plan integral Top 15 #6
//
// Registro cronológico formal del proyecto — equivalente digital del
// libro de obra tradicional pero específico para prevención:
//
//   - Inspecciones
//   - Incidentes / near-miss
//   - Visitas (mandante, fiscalizador, mutualidad)
//   - Cambios en el proyecto
//   - Instrucciones del prevencionista
//   - Paralizaciones / reanudaciones
//   - Entregas documentales
//   - Resoluciones de hallazgos
//
// Diseño:
//   - Cada entrada es INMUTABLE post-firma (solo se agregan correcciones
//     como entries posteriores que referencian la original)
//   - Numeración consecutiva por proyecto/año
//   - Hash content-addressed para cadena de custodia

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type {
  RiskNodePayload,
  RiskNodeSeverity,
  SiteBookEntryZkNodeType,
  SiteTopologyZkNodeType,
} from '../zettelkasten/types';

/**
 * Canonical Firestore subcollection for site-book entries:
 * `projects/{projectId}/site_book_entries/{entryId}`.
 *
 * AUDIT-2026-06 B9 — the client store used to write `site_book` while the
 * WebAuthn sign routes read `site_book_entries`, so signing could never
 * find the entry the user just created. Client store (siteBookStore.ts)
 * and server sign routes (sitebookSignRoutes.ts) both import this
 * constant; firestore.rules keeps the legacy `site_book` match for
 * pre-existing data (read/no-new-feature).
 */
export const SITE_BOOK_COLLECTION = 'site_book_entries';

// ────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────

export type SiteBookEntryKind =
  | 'inspection'
  | 'incident'
  | 'near_miss'
  | 'visit'
  | 'change'
  | 'instruction'
  | 'stoppage'
  | 'resumption'
  | 'document_delivery'
  | 'finding_closure'
  | 'training_event'
  | 'observation';

export type SiteBookEntryStatus = 'open' | 'signed' | 'corrected';

export interface SiteBookEntry {
  /** Content-addressed hash of (projectId + sequenceNumber + body). */
  id: string;
  projectId: string;
  /** Año + sequenceNumber: SB-2026-000042. */
  folio: string;
  /** Año (para particionar por año fiscal). */
  year: number;
  /** Número consecutivo dentro del año. */
  sequenceNumber: number;
  kind: SiteBookEntryKind;
  /** ISO-8601 — momento del hecho registrado (puede ser pasado si se
   *  documenta a posteriori). */
  occurredAt: string;
  /** ISO-8601 — cuándo se ingresó al libro. */
  recordedAt: string;
  recordedByUid: string;
  recordedByRole: string;
  /** Cuerpo principal del registro. */
  description: string;
  /** Personas involucradas. */
  involvedWorkerUids?: string[];
  /** Lugar dentro del proyecto. */
  location?: string;
  /** Evidencias adjuntas (Storage URLs). */
  evidenceUrls?: string[];
  /** Si esta entrada CORRIGE una anterior, referencia su folio. */
  correctsEntryFolio?: string;
  /** Razón de la corrección. */
  correctionReason?: string;
  /** Status — signed=inmutable. */
  status: SiteBookEntryStatus;
  /** Firma digital (WebAuthn ECDSA-P256 o KMS-RSA). */
  signature?: {
    signerUid: string;
    signedAt: string;
    algorithm: 'webauthn-ecdsa-p256' | 'kms-sign-rsa';
    payloadHashHex: string;
    /**
     * Plan 2026-05-24 §D.X — credenciales WebAuthn opcionales para
     * trazabilidad legal DS 76. `credentialId` identifica QUÉ
     * authenticator firmó (TPM laptop, security key, passkey iOS).
     * `authenticatorDataB64u` permite re-verificación posterior por
     * un auditor externo sin necesidad de archivar más datos.
     * Ausentes en firmas pre-D.X (kms-sign-rsa) — siempre opcionales.
     */
    credentialId?: string;
    authenticatorDataB64u?: string;
  };
}

export class SiteBookValidationError extends Error {
  constructor(public readonly code: string, msg: string) {
    super(`[${code}] ${msg}`);
    this.name = 'SiteBookValidationError';
  }
}

// ────────────────────────────────────────────────────────────────────────
// Folio generation
// ────────────────────────────────────────────────────────────────────────

/**
 * Formato: SB-{year}-{seq:06d}. El caller atómicamente incrementa el
 * counter en Firestore (transaction) y pasa el seq aquí.
 */
export function buildFolio(year: number, sequenceNumber: number): string {
  if (!Number.isInteger(year) || year < 2020 || year > 2100) {
    throw new SiteBookValidationError('INVALID_YEAR', `year out of range: ${year}`);
  }
  if (sequenceNumber < 1 || sequenceNumber > 999_999) {
    throw new SiteBookValidationError(
      'INVALID_SEQUENCE',
      `sequenceNumber must be in [1, 999999]`,
    );
  }
  return `SB-${year}-${String(sequenceNumber).padStart(6, '0')}`;
}

function computeEntryId(
  projectId: string,
  folio: string,
  description: string,
): string {
  const payload = `${projectId}\x00${folio}\x00${description}`;
  return bytesToHex(sha256(new TextEncoder().encode(payload))).slice(0, 32);
}

// ────────────────────────────────────────────────────────────────────────
// Entry creation
// ────────────────────────────────────────────────────────────────────────

export interface CreateEntryInput {
  projectId: string;
  year: number;
  sequenceNumber: number;
  kind: SiteBookEntryKind;
  occurredAt: string;
  recordedByUid: string;
  recordedByRole: string;
  description: string;
  involvedWorkerUids?: string[];
  location?: string;
  evidenceUrls?: string[];
  now?: Date;
}

const MIN_DESCRIPTION_LENGTH = 20;

export function createEntry(input: CreateEntryInput): SiteBookEntry {
  if (input.description.trim().length < MIN_DESCRIPTION_LENGTH) {
    throw new SiteBookValidationError(
      'DESCRIPTION_TOO_SHORT',
      `description must be at least ${MIN_DESCRIPTION_LENGTH} chars`,
    );
  }
  const folio = buildFolio(input.year, input.sequenceNumber);
  const id = computeEntryId(input.projectId, folio, input.description);
  const now = input.now ?? new Date();
  return {
    id,
    projectId: input.projectId,
    folio,
    year: input.year,
    sequenceNumber: input.sequenceNumber,
    kind: input.kind,
    occurredAt: input.occurredAt,
    recordedAt: now.toISOString(),
    recordedByUid: input.recordedByUid,
    recordedByRole: input.recordedByRole,
    description: input.description.trim(),
    involvedWorkerUids: input.involvedWorkerUids,
    location: input.location,
    evidenceUrls: input.evidenceUrls,
    status: 'open',
  };
}

// ────────────────────────────────────────────────────────────────────────
// Signing (immutability gate)
// ────────────────────────────────────────────────────────────────────────

export function signEntry(
  entry: SiteBookEntry,
  signature: NonNullable<SiteBookEntry['signature']>,
): SiteBookEntry {
  if (entry.status !== 'open') {
    throw new SiteBookValidationError(
      'NOT_OPEN',
      `cannot sign entry in status '${entry.status}'`,
    );
  }
  return { ...entry, status: 'signed', signature };
}

/**
 * Para corregir un registro FIRMADO, se crea una NUEVA entry que
 * referencia el folio original. NO se modifica el original.
 */
export function createCorrection(
  original: SiteBookEntry,
  input: Omit<CreateEntryInput, 'kind'> & { correctionReason: string },
): SiteBookEntry {
  if (original.status !== 'signed') {
    throw new SiteBookValidationError(
      'CAN_ONLY_CORRECT_SIGNED',
      `only signed entries can be corrected, got '${original.status}'`,
    );
  }
  if (input.correctionReason.trim().length < 20) {
    throw new SiteBookValidationError(
      'REASON_TOO_SHORT',
      'correctionReason must be at least 20 chars',
    );
  }
  const correction = createEntry({ ...input, kind: 'observation' });
  return {
    ...correction,
    correctsEntryFolio: original.folio,
    correctionReason: input.correctionReason.trim(),
  };
}

// ────────────────────────────────────────────────────────────────────────
// Queries
// ────────────────────────────────────────────────────────────────────────

export interface SiteBookQuery {
  projectId: string;
  year?: number;
  kind?: SiteBookEntryKind;
  fromDate?: string;
  toDate?: string;
  workerUid?: string;
}

export function filterEntries(
  entries: SiteBookEntry[],
  query: SiteBookQuery,
): SiteBookEntry[] {
  return entries.filter((e) => {
    if (e.projectId !== query.projectId) return false;
    if (query.year !== undefined && e.year !== query.year) return false;
    if (query.kind && e.kind !== query.kind) return false;
    if (query.fromDate && e.occurredAt < query.fromDate) return false;
    if (query.toDate && e.occurredAt > query.toDate) return false;
    if (
      query.workerUid &&
      !(e.involvedWorkerUids ?? []).includes(query.workerUid)
    ) {
      return false;
    }
    return true;
  });
}

export interface SiteBookSummary {
  totalEntries: number;
  byKind: Record<SiteBookEntryKind, number>;
  signedCount: number;
  pendingSignatureCount: number;
  correctionsCount: number;
  lastEntryAt?: string;
}

export function summarizeSiteBook(entries: SiteBookEntry[]): SiteBookSummary {
  const byKind: Partial<Record<SiteBookEntryKind, number>> = {};
  let signed = 0;
  let pending = 0;
  let corrections = 0;
  for (const e of entries) {
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    if (e.status === 'signed') signed += 1;
    if (e.status === 'open') pending += 1;
    if (e.correctsEntryFolio) corrections += 1;
  }
  const lastEntry = entries
    .map((e) => e.recordedAt)
    .sort()
    .pop();
  return {
    totalEntries: entries.length,
    byKind: byKind as Record<SiteBookEntryKind, number>,
    signedCount: signed,
    pendingSignatureCount: pending,
    correctionsCount: corrections,
    lastEntryAt: lastEntry,
  };
}

// ────────────────────────────────────────────────────────────────────────
// PR F9-1 (Ola 5) — Pure Zettelkasten topology classifier & payload builder
// (type-only import above → zero runtime ZK bytes in client bundles).
// ZERO PII: never copies recordedByUid, involvedWorkerUids, signerUid or email.
// ────────────────────────────────────────────────────────────────────────

export const SITE_TOPOLOGY_ZK_RULES: ReadonlyArray<{
  readonly type: SiteTopologyZkNodeType;
  readonly pattern: RegExp;
}> = [
  { type: 'site-zona-explosion-atex', pattern: /atex|explosiv/ },
  { type: 'site-zona-confinada-declarada', pattern: /confinad|espacio confinado|estanq/ },
  { type: 'site-zona-restringida', pattern: /restringid|acceso controlado|voladura/ },
  { type: 'site-helipuerto', pattern: /helipuerto|heliport/ },
  { type: 'site-punto-encuentro', pattern: /punto.*encuentro|encuentro|\bpee\b/ },
  { type: 'site-via-evacuacion', pattern: /via.*evacuac|ruta.*evacuac|evacuac/ },
  { type: 'site-zona-segura', pattern: /zona.*segur|refugio/ },
  { type: 'site-enfermeria', pattern: /enfermer|policlinic|paramedic|primeros auxilios/ },
  { type: 'site-sala-mando', pattern: /sala.*mando|sala.*control|centro.*control/ },
  { type: 'site-bodega', pattern: /bodega|almacen|panol/ },
  { type: 'site-comedor', pattern: /comedor|casino/ },
  { type: 'site-banos', pattern: /bano|sanitar|higien|ducha|camarin/ },
  { type: 'site-acceso', pattern: /acceso|portal|porteria|garita/ },
  { type: 'site-frente-trabajo', pattern: /frente/ },
  { type: 'site-zona', pattern: /zona|sector|area|nivel|piso/ },
];

export function classifySiteLocationZkType(location?: string): SiteTopologyZkNodeType {
  if (!location || location.trim().length === 0) return 'site-faena';
  const normalized = location
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  for (const rule of SITE_TOPOLOGY_ZK_RULES) {
    if (rule.pattern.test(normalized)) return rule.type;
  }
  return 'site-faena';
}

function siteBookSeverityForKind(kind: SiteBookEntryKind): RiskNodeSeverity {
  if (kind === 'stoppage' || kind === 'incident') return 'high';
  if (kind === 'near_miss' || kind === 'finding_closure' || kind === 'change') {
    return 'medium';
  }
  return 'info';
}

export function buildSiteBookZkNodes(
  entry: SiteBookEntry,
): [RiskNodePayload, RiskNodePayload] {
  const siteType = classifySiteLocationZkType(entry.location);
  const locationLabel = entry.location?.trim() || 'Faena general';
  const sitePayload: RiskNodePayload = {
    type: siteType,
    severity: 'info',
    title: `Ubicación faena: ${locationLabel.slice(0, 80)}`,
    description: `Ancla topológica (${siteType}) derivada del asiento ${entry.folio} del Libro de Obra.`,
    metadata: {
      siteTopologyType: siteType,
      location: locationLabel.slice(0, 120),
      folio: entry.folio,
      year: entry.year,
    },
    connections: [entry.projectId],
    references: ['DS-76', 'DS-132'],
  };

  const entryType: SiteBookEntryZkNodeType = 'libro-obras-entry';
  const entryPayload: RiskNodePayload = {
    type: entryType,
    severity: siteBookSeverityForKind(entry.kind),
    title: `Asiento Libro de Obra ${entry.folio}`,
    description: entry.description.slice(0, 240),
    metadata: {
      folio: entry.folio,
      year: entry.year,
      sequenceNumber: entry.sequenceNumber,
      kind: entry.kind,
      status: entry.status,
      siteTopologyType: siteType,
      hasSignature: Boolean(entry.signature),
      ...(entry.correctsEntryFolio
        ? { correctsEntryFolio: entry.correctsEntryFolio }
        : {}),
    },
    connections: [entry.projectId, entry.folio],
    references: ['DS-132', 'DS-76'],
  };

  return [sitePayload, entryPayload];
}
