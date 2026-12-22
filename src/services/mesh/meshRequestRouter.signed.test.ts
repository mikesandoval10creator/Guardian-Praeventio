// Real-HMAC signed file-transfer roundtrip tests for MeshRequestRouter + MeshRelayQueue.
//
// Verifies P1 Mesh fix (`3ccaa66d-73fe-819e-82d4-e8841eb81e8e`):
//   1. `requestFile()` signs `file_request` with `buildSignedPacket` (signature verifies,
//      even when deterministic `generateRequestId` overrides `packet.id`).
//   2. `handleIncomingFileRequest()` signs every `file_chunk` (`chunks === totalChunks`),
//      all pass `MeshRelayQueue.receive()` with active signing key and reconstruct the file.
//   3. Tampering `dataBase64` or `fromUid` fails `verifyPacket` and is dropped by the queue.
//   4. `signingKey = null` degrades to unkeyed (and is dropped by a keyed relay queue).
//   5. `totalChunks > 1024` DoS guard still rejects without mutating the active record.

import { describe, it, expect, vi } from 'vitest';
import { MeshRequestRouter, type FileRequestRecord } from './meshRequestRouter';
import { MeshRelayQueue } from './meshRelayQueue';
import {
  UNKEYED_SIGNATURE,
  isFileChunk,
  type FileChunkPayload,
  type MeshPacket,
} from './meshPacket';
import { verifyPacket, type MeshSigningKey } from './meshPacketSigner';
import { computeContentHash } from './fileChunker';

async function makeSigningKey(keyId = 'proj-1:v1'): Promise<MeshSigningKey> {
  const key = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  return { keyId, key };
}

describe('MeshRequestRouter — signed file_request & file_chunk round-trip (P1 mesh)', () => {
  it('signs file_request & every file_chunk so keyed MeshRelayQueues accept and reconstruct the file', async () => {
    const signingKey = await makeSigningKey('proj-1:v1');
    const now = () => 1_700_000_000_000;

    // Requester peer (worker A)
    const queueA = new MeshRelayQueue({
      selfUid: 'worker-A',
      projectId: 'proj-1',
      signingKey,
      now,
    });
    const completed: FileRequestRecord[] = [];
    const routerA = new MeshRequestRouter({
      selfUid: 'worker-A',
      projectId: 'proj-1',
      queue: queueA,
      signingKey,
      localFileLookup: async () => null,
      onFileComplete: (rec) => completed.push(rec),
      chunkSize: 16,
      now,
      generateRequestId: () => 'req-det-1',
    });

    // Responder peer (worker B) holding a multi-chunk file
    const fileContent = 'Protocolo de evacuación subterránea nivel 4 — versión 2026.';
    const blob = new Blob([fileContent], { type: 'text/plain' });
    const contentHash = await computeContentHash(blob);

    const queueB = new MeshRelayQueue({
      selfUid: 'worker-B',
      projectId: 'proj-1',
      signingKey,
      now,
    });
    const routerB = new MeshRequestRouter({
      selfUid: 'worker-B',
      projectId: 'proj-1',
      queue: queueB,
      signingKey,
      localFileLookup: async (nodeId) =>
        nodeId === 'node-evac-1' ? { blob, contentHash } : null,
      onFileComplete: vi.fn(),
      chunkSize: 16,
      now,
    });

    // 1. Worker A emits signed file_request
    const { requestId } = await routerA.requestFile({
      nodeId: 'node-evac-1',
      contentHash,
      title: 'Protocolo Evacuación',
    });
    expect(requestId).toBe('req-det-1');

    const { toSend: reqPackets } = queueA.drainForPeer('worker-B');
    expect(reqPackets).toHaveLength(1);
    expect(reqPackets[0].signaturePublicKeyId).toBe('proj-1:v1');
    expect(reqPackets[0].signature).not.toBe(UNKEYED_SIGNATURE);
    expect(await verifyPacket(reqPackets[0], signingKey)).toBe(true);

    // 2. Worker B's keyed MeshRelayQueue accepts signed file_request (not dropped)
    const recvB = await queueB.receive(reqPackets);
    expect(recvB.dropped).toHaveLength(0);
    expect(recvB.forLocal).toHaveLength(1);

    await routerB.processIncomingPackets(recvB.forLocal);

    // 3. Worker B emits signed file_chunk packets (count === totalChunks)
    const { toSend: chunkPackets } = queueB.drainForPeer('worker-A');
    expect(chunkPackets.length).toBeGreaterThan(1);
    const firstChunk = chunkPackets[0];
    expect(isFileChunk(firstChunk)).toBe(true);
    const expectedTotal = (firstChunk.payload as FileChunkPayload).totalChunks;
    expect(chunkPackets).toHaveLength(expectedTotal);

    for (const pkt of chunkPackets) {
      expect(pkt.signaturePublicKeyId).toBe('proj-1:v1');
      expect(await verifyPacket(pkt, signingKey)).toBe(true);
    }

    // 4. Worker A's keyed MeshRelayQueue accepts all chunks and reconstructs the file
    const recvA = await queueA.receive(chunkPackets);
    expect(recvA.dropped).toHaveLength(0);
    expect(recvA.forLocal).toHaveLength(expectedTotal);

    await routerA.processIncomingPackets(recvA.forLocal);
    expect(completed).toHaveLength(1);
    expect(completed[0].state).toBe('complete');
    expect(await completed[0].reconstructedFile!.text()).toBe(fileContent);
  });

  it('rejects tampered chunk dataBase64 or forged fromUid via verifyPacket and keyed MeshRelayQueue', async () => {
    const signingKey = await makeSigningKey('proj-1:v1');
    const now = () => 1_700_000_000_000;

    const queueA = new MeshRelayQueue({ selfUid: 'worker-A', projectId: 'proj-1', signingKey, now });
    const routerA = new MeshRequestRouter({
      selfUid: 'worker-A',
      projectId: 'proj-1',
      queue: queueA,
      signingKey,
      localFileLookup: async () => null,
      onFileComplete: vi.fn(),
      now,
    });

    await routerA.requestFile({ nodeId: 'n-1', contentHash: null, title: 'Doc' });
    const { toSend: [reqPkt] } = queueA.drainForPeer('worker-B');

    // Forged fromUid fails verifyPacket and is dropped by keyed queue
    const forgedFrom: MeshPacket = { ...reqPkt, fromUid: 'attacker-uid' };
    expect(await verifyPacket(forgedFrom, signingKey)).toBe(false);

    const queueB = new MeshRelayQueue({ selfUid: 'worker-B', projectId: 'proj-1', signingKey, now });
    const recvForged = await queueB.receive([forgedFrom]);
    expect(recvForged.forLocal).toHaveLength(0);
    expect(recvForged.dropped).toHaveLength(1);

    // Tampered chunk dataBase64 fails verifyPacket.
    // NOTE: queueB already marked `reqPkt.id` as seen when the FORGED packet was
    // received above (the relay dedups by packet id and records the id even for
    // a dropped packet). Re-delivering the same packet would be dropped as a
    // duplicate and produce zero chunks, so use a fresh sender queue/router for
    // the tamper case.
    const queueB2 = new MeshRelayQueue({ selfUid: 'worker-B', projectId: 'proj-1', signingKey, now });
    const blob = new Blob(['safe-bytes'], { type: 'text/plain' });
    const contentHash = await computeContentHash(blob);
    const routerB = new MeshRequestRouter({
      selfUid: 'worker-B',
      projectId: 'proj-1',
      queue: queueB2,
      signingKey,
      localFileLookup: async () => ({ blob, contentHash }),
      onFileComplete: vi.fn(),
      now,
    });
    const recvOk = await queueB2.receive([reqPkt]);
    expect(recvOk.forLocal).toHaveLength(1);
    await routerB.processIncomingPackets(recvOk.forLocal);
    const { toSend: [chunkPkt] } = queueB2.drainForPeer('worker-A');

    const tamperedChunk: MeshPacket = {
      ...chunkPkt,
      payload: {
        ...(chunkPkt.payload as FileChunkPayload),
        dataBase64: 'dGFtcGVyZWQ=',
      },
    };
    expect(await verifyPacket(tamperedChunk, signingKey)).toBe(false);
  });

  it('degrades to unkeyed when signingKey is null (and keyed relay queue drops unsigned file_request)', async () => {
    const signingKey = await makeSigningKey('proj-1:v1');
    const now = () => 1_700_000_000_000;

    const queueUnsigned = new MeshRelayQueue({
      selfUid: 'worker-A',
      projectId: 'proj-1',
      signingKey: null,
      now,
    });
    const routerUnsigned = new MeshRequestRouter({
      selfUid: 'worker-A',
      projectId: 'proj-1',
      queue: queueUnsigned,
      signingKey: null,
      localFileLookup: async () => null,
      onFileComplete: vi.fn(),
      now,
    });

    await routerUnsigned.requestFile({ nodeId: 'n-1', contentHash: null, title: 'Doc' });
    const { toSend: [unsignedPkt] } = queueUnsigned.drainForPeer('worker-B');
    expect(unsignedPkt.signature).toBe(UNKEYED_SIGNATURE);
    expect(unsignedPkt.signaturePublicKeyId).toBe(UNKEYED_SIGNATURE);

    const keyedQueueB = new MeshRelayQueue({
      selfUid: 'worker-B',
      projectId: 'proj-1',
      signingKey,
      now,
    });
    const res = await keyedQueueB.receive([unsignedPkt]);
    expect(res.forLocal).toHaveLength(0);
    expect(res.dropped).toHaveLength(1);
  });

  it('preserves MAX_CHUNKS_PER_REQUEST DoS guard (> 1024 rejected without mutating record)', async () => {
    const now = () => 1_700_000_000_000;
    const queue = new MeshRelayQueue({ selfUid: 'worker-A', projectId: 'proj-1', now });
    const onComplete = vi.fn();
    const router = new MeshRequestRouter({
      selfUid: 'worker-A',
      projectId: 'proj-1',
      queue,
      localFileLookup: async () => null,
      onFileComplete: onComplete,
      now,
      generateRequestId: () => 'req-dos',
    });

    await router.requestFile({ nodeId: 'n-1', contentHash: null, title: 'Doc' });
    const maliciousChunk: MeshPacket = {
      id: 'dos-pkt-1',
      type: 'file_chunk',
      fromUid: 'evil-peer',
      toUid: 'worker-A',
      ttl: 12,
      hopCount: 1,
      bornAtMs: now(),
      expiresAtMs: now() + 60_000,
      signature: UNKEYED_SIGNATURE,
      signaturePublicKeyId: UNKEYED_SIGNATURE,
      relayedBy: [],
      projectId: 'proj-1',
      priority: 'normal',
      payload: {
        requestId: 'req-dos',
        contentHash: 'abc',
        chunkIndex: 0,
        totalChunks: 2048, // exceeds 1024 cap
        dataBase64: 'AAAA',
        projectId: 'proj-1',
      } satisfies FileChunkPayload,
    };

    await router.processIncomingPackets([maliciousChunk]);
    const [rec] = router.getActiveRequests();
    expect(rec.totalChunks).toBeNull();
    expect(rec.receivedChunks.size).toBe(0);
    expect(onComplete).not.toHaveBeenCalled();
  });
});
