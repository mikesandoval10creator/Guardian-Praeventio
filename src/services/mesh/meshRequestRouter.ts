// SPDX-License-Identifier: MIT
//
// Sprint 26 — Mesh Request Router (ADR 0013)
//
// File request lifecycle service. Construye encima de:
//   - meshPacket.ts: types FileRequestPayload + FileChunkPayload
//   - meshRelayQueue.ts: enqueueLocal / receive / drainForPeer
//
// P1 Mesh fix: `requestFile()` and `handleIncomingFileRequest()` now sign
// outgoing `file_request` and `file_chunk` packets with `buildSignedPacket`
// using the injected `signingKey` (null degrades to unkeyed).

import {
  buildSignedPacket,
  isEventToSupervisor,
  isFileChunk,
  isFileRequest,
  isSos,
  type EventToSupervisorPayload,
  type FileChunkPayload,
  type FileRequestPayload,
  type MeshPacket,
  type SosPayload,
} from './meshPacket';
import type { MeshSigningKey } from './meshPacketSigner';
import { MeshRelayQueue } from './meshRelayQueue';
import { chunkBlob, computeContentHash, reconstructBlob } from './fileChunker';
import { logger } from '../../utils/logger';

export type FileRequestState =
  | 'pending'
  | 'in_transit'
  | 'complete'
  | 'expired'
  | 'cancelled';

export interface FileRequestRecord {
  requestId: string;
  requesterUid: string;
  nodeId: string;
  contentHash: string | null;
  title: string;
  state: FileRequestState;
  createdAt: number;
  expiresAt: number;
  receivedChunks: Map<number, Uint8Array>;
  /** Hash declared by the received chunk stream, once its first chunk arrives. */
  receivedContentHash: string | null;
  /** First explicit MIME declaration; missing legacy metadata never overwrites it. */
  receivedMimeType?: string | null;
  totalChunks: number | null;
  reconstructedFile: Blob | null;
}

export interface MeshRequestRouterOptions {
  selfUid: string;
  projectId: string;
  queue: MeshRelayQueue;
  /**
   * Optional per-project HMAC signing key (provisioned via `meshKeyStore`).
   * When present, outgoing `file_request` and `file_chunk` packets are signed
   * with `buildSignedPacket`; when `null`/omitted, packets degrade to unkeyed.
   */
  signingKey?: MeshSigningKey | null;
  /** Lookup local del archivo por nodeId — retorna Blob si está cached. */
  localFileLookup: (
    nodeId: string,
  ) => Promise<{ blob: Blob; contentHash: string } | null>;
  /** Llamado cuando un archivo se reconstruye exitosamente. */
  onFileComplete: (record: FileRequestRecord) => void;
  /**
   * [P0][VIDA] Llamado cuando llega un SOS verificado dirigido a este peer
   * (o broadcast).
   */
  onSosReceived?: (packet: MeshPacket & { type: 'sos'; payload: SosPayload }) => void;
  /**
   * [P0][VIDA] Llamado cuando llega un evento verificado para supervisores.
   */
  onSupervisorEventReceived?: (packet: MeshPacket & { type: 'event_to_supervisor'; payload: EventToSupervisorPayload }) => void;
  /** Tamaño de chunk por default (BLE-safe). */
  chunkSize?: number;
  /** Lifetime de un request del lado del requester. */
  requestLifetimeMs?: number;
  /** Override de "ahora" para tests. */
  now?: () => number;
  /** Override de IDs (tests deterministas). */
  generateRequestId?: () => string;
}

const DEFAULT_CHUNK_SIZE = 512;
const DEFAULT_REQUEST_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_CHUNKS_PER_REQUEST = 1024;

const PREVIEW_MIME_TYPES = new Set([
  'application/pdf', 'application/json', 'text/plain',
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'video/mp4', 'video/webm',
]);

function fileMimeType(value: unknown): string {
  if (typeof value !== 'string' || value.length > 100) return 'application/octet-stream';
  const mime = value.toLowerCase();
  return PREVIEW_MIME_TYPES.has(mime) ? mime : 'application/octet-stream';
}

export class MeshRequestRouter {
  private readonly selfUid: string;
  private readonly projectId: string;
  private readonly queue: MeshRelayQueue;
  private readonly signingKey: MeshSigningKey | null;
  private readonly localFileLookup: (
    nodeId: string,
  ) => Promise<{ blob: Blob; contentHash: string } | null>;
  private readonly onFileComplete: (record: FileRequestRecord) => void;
  private readonly onSosReceived?: (packet: MeshPacket & { type: 'sos'; payload: SosPayload }) => void;
  private readonly onSupervisorEventReceived?: (packet: MeshPacket & { type: 'event_to_supervisor'; payload: EventToSupervisorPayload }) => void;
  private readonly chunkSize: number;
  private readonly requestLifetimeMs: number;
  private readonly nowFn: () => number;
  private readonly idGen?: () => string;

  /** requestId → record (lado requester). */
  private readonly active: Map<string, FileRequestRecord> = new Map();

  constructor(opts: MeshRequestRouterOptions) {
    this.selfUid = opts.selfUid;
    this.projectId = opts.projectId;
    this.queue = opts.queue;
    this.signingKey = opts.signingKey ?? null;
    this.localFileLookup = opts.localFileLookup;
    this.onFileComplete = opts.onFileComplete;
    this.onSosReceived = opts.onSosReceived;
    this.onSupervisorEventReceived = opts.onSupervisorEventReceived;
    this.chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
    this.requestLifetimeMs =
      opts.requestLifetimeMs ?? DEFAULT_REQUEST_LIFETIME_MS;
    this.nowFn = opts.now ?? Date.now;
    this.idGen = opts.generateRequestId;
  }

  /**
   * Worker pide un archivo del Zettelkasten que no tiene cached.
   * Crea un packet `file_request` firmado (o unkeyed si `signingKey === null`),
   * lo enqueueLocal en la queue mesh, y registra el FileRequestRecord local.
   */
  async requestFile(opts: {
    nodeId: string;
    contentHash: string | null;
    title: string;
    mimeType?: string;
  }): Promise<{ requestId: string }> {
    const now = this.nowFn();
    const payload: FileRequestPayload = {
      requesterUid: this.selfUid,
      nodeId: opts.nodeId,
      contentHash: opts.contentHash,
      title: opts.title,
      projectId: this.projectId,
      ...(opts.mimeType === undefined ? {} : { mimeType: fileMimeType(opts.mimeType) }),
    };

    const packet = await buildSignedPacket(
      {
        type: 'file_request',
        fromUid: this.selfUid,
        toUid: 'broadcast',
        payload,
        bornAtMs: now,
        projectId: this.projectId,
        expiresAtMs: now + this.requestLifetimeMs,
      },
      this.signingKey,
    );

    // Note: `id` is NOT included in `canonicalSignedBytes` (`meshPacketSigner.ts`),
    // so injecting a deterministic test `requestId` preserves the HMAC signature.
    const requestId = this.idGen ? this.idGen() : packet.id;
    if (this.idGen) {
      (packet as { id: string }).id = requestId;
    }

    const record: FileRequestRecord = {
      requestId,
      requesterUid: this.selfUid,
      nodeId: opts.nodeId,
      contentHash: opts.contentHash,
      title: opts.title,
      state: 'pending',
      createdAt: now,
      expiresAt: now + this.requestLifetimeMs,
      receivedChunks: new Map(),
      receivedContentHash: null,
      receivedMimeType: null,
      totalChunks: null,
      reconstructedFile: null,
    };
    this.active.set(requestId, record);

    this.queue.enqueueLocal(packet);
    return { requestId };
  }

  /** Cancela un request pendiente. No-op si no existe o ya completó. */
  cancelRequest(requestId: string): void {
    const record = this.active.get(requestId);
    if (!record) return;
    if (record.state === 'complete') return;
    record.state = 'cancelled';
  }

  async processIncomingPackets(packets: MeshPacket[]): Promise<void> {
    for (const packet of packets) {
      if (isFileRequest(packet)) {
        await this.handleIncomingFileRequest(packet);
        continue;
      }
      if (isFileChunk(packet)) {
        await this.handleIncomingFileChunk(packet);
        continue;
      }
      if (isSos(packet)) {
        this.onSosReceived?.(packet);
        continue;
      }
      if (isEventToSupervisor(packet)) {
        this.onSupervisorEventReceived?.(packet);
        continue;
      }
    }
  }

  /** Snapshot de requests activos (UI). */
  getActiveRequests(): FileRequestRecord[] {
    return Array.from(this.active.values()).map((r) => ({
      ...r,
      receivedChunks: new Map(r.receivedChunks),
    }));
  }

  /** Cleanup de expirados. Marca state='expired' si TTL agotado y no completo. */
  cleanup(): void {
    const now = this.nowFn();
    for (const record of this.active.values()) {
      if (record.state === 'complete' || record.state === 'cancelled') continue;
      if (record.state === 'expired') continue;
      if (now > record.expiresAt) {
        record.state = 'expired';
      }
    }
  }

  // ---------------------------------------------------------------------------

  private async handleIncomingFileRequest(
    packet: MeshPacket & {
      type: 'file_request';
      payload: FileRequestPayload;
    },
  ): Promise<void> {
    if (packet.fromUid === this.selfUid) return;
    if (packet.payload.projectId !== this.projectId) return;

    const local = await this.localFileLookup(packet.payload.nodeId);
    if (!local) {
      return;
    }

    if (
      packet.payload.contentHash !== null &&
      packet.payload.contentHash !== local.contentHash
    ) {
      return;
    }

    const chunks = await chunkBlob(local.blob, this.chunkSize);
    const totalChunks = chunks.length;
    const now = this.nowFn();

    for (let idx = 0; idx < chunks.length; idx++) {
      const chunkPayload: FileChunkPayload = {
        requestId: packet.id,
        contentHash: local.contentHash,
        mimeType: fileMimeType(local.blob.type),
        chunkIndex: idx,
        totalChunks,
        dataBase64: uint8ToBase64(chunks[idx]),
        projectId: this.projectId,
      };

      // `bornAtMs: now + idx` is part of `canonicalSignedBytes` and is signed directly.
      const chunkPacket = await buildSignedPacket(
        {
          type: 'file_chunk',
          fromUid: this.selfUid,
          toUid: packet.payload.requesterUid,
          payload: chunkPayload,
          bornAtMs: now + idx,
          projectId: this.projectId,
        },
        this.signingKey,
      );

      this.queue.enqueueLocal(chunkPacket);
    }
  }

  private async handleIncomingFileChunk(
    packet: MeshPacket & { type: 'file_chunk'; payload: FileChunkPayload },
  ): Promise<void> {
    const {
      requestId,
      contentHash,
      chunkIndex,
      totalChunks,
      dataBase64,
    } = packet.payload;
    if (
      !Number.isFinite(totalChunks) ||
      totalChunks <= 0 ||
      totalChunks > MAX_CHUNKS_PER_REQUEST
    ) {
      logger.warn?.('mesh.chunk.totalChunks_out_of_range', {
        requestId,
        totalChunks,
        max: MAX_CHUNKS_PER_REQUEST,
      });
      return;
    }
    if (chunkIndex < 0 || chunkIndex >= totalChunks) {
      logger.warn?.('mesh.chunk.index_out_of_range', {
        requestId,
        chunkIndex,
        totalChunks,
      });
      return;
    }
    const record = this.active.get(requestId);
    if (!record) {
      return;
    }
    if (record.state === 'complete' || record.state === 'cancelled') {
      return;
    }
    if (record.state === 'expired') {
      return;
    }

    if (record.totalChunks === null) {
      record.totalChunks = totalChunks;
    } else if (record.totalChunks !== totalChunks) {
      return;
    }

    if (record.contentHash !== null && record.contentHash !== contentHash) {
      return;
    }
    if (
      record.receivedContentHash !== null &&
      record.receivedContentHash !== contentHash
    ) {
      return;
    }
    if (record.receivedChunks.has(chunkIndex)) return;

    const declaredMime = packet.payload.mimeType === undefined
      ? null : fileMimeType(packet.payload.mimeType);
    if (declaredMime !== null && record.receivedMimeType != null && record.receivedMimeType !== declaredMime) return;

    const bytes = base64ToUint8(dataBase64);
    if (declaredMime !== null) record.receivedMimeType = declaredMime;
    record.receivedContentHash ??= contentHash;
    record.receivedChunks.set(chunkIndex, bytes);
    if (record.state === 'pending') {
      record.state = 'in_transit';
    }

    if (
      record.totalChunks !== null &&
      record.receivedChunks.size === record.totalChunks
    ) {
      const ordered: Uint8Array[] = [];
      for (let i = 0; i < record.totalChunks; i++) {
        const piece = record.receivedChunks.get(i);
        if (!piece) {
          return;
        }
        ordered.push(piece);
      }
      const reconstructed = reconstructBlob(
        ordered,
        record.receivedMimeType ?? 'application/octet-stream',
      );
      const expectedHash = record.contentHash ?? record.receivedContentHash;
      const actualHash = expectedHash
        ? await computeContentHash(reconstructed)
        : null;
      if (actualHash !== expectedHash) {
        record.receivedChunks.clear();
        record.receivedContentHash = null;
        record.receivedMimeType = null;
        record.totalChunks = null;
        record.reconstructedFile = null;
        record.state = 'in_transit';
        return;
      }
      record.reconstructedFile = reconstructed;
      record.state = 'complete';
      this.onFileComplete(record);
    }
  }
}

// ---------------------------------------------------------------------------
// Base64 helpers — agnósticos de Node/browser.
// ---------------------------------------------------------------------------

function uint8ToBase64(buf: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(buf).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  return btoa(bin);
}

function base64ToUint8(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
