// Hy3-audit SOS delivery contract tests for `TransportFacade` and `MeshWeb`:
//   1. `plugin.start()` returning `{ ok: false, reason: 'permission_denied' }`
//      rejects `startMesh()` cleanly without attaching listeners or marking active.
//   2. `sendLocal()` with `deliveredTo: ['peer-1']` and no ACK returns
//      `deliveryConfidence: 'believed'` (never `'confirmed'`).
//   3. `sendLocal()` with no peers returns `deliveryConfidence: 'queued'`.
//   4. `deliveryStatus(packetId)` transitions `'pending'` -> `'confirmed'` after
//      a verified ACK packet arrives (`handleDeliveryAck` -> `confirmDelivery`).
//   5. `MeshWeb.start()` catches channelFactory throws -> `{ ok: false, reason: 'unknown' }`
//      and `MeshWeb.send()` never reports `'confirmed'`.

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { PluginListenerHandle } from '@capacitor/core';
import type {
  MeshPlugin,
  MeshSendResult,
  MeshStartResult,
} from '@praeventio/capacitor-mesh';
import {
  MeshWeb,
  __setChannelFactoryForTests,
  type BroadcastChannelLike,
} from '../../../packages/capacitor-mesh/src/web';
import { TransportFacade } from './transportFacade';
import { MeshRelayQueue } from './meshRelayQueue';
import { buildSignedPacket, type MeshPacket } from './meshPacket';
import type { MeshSigningKey } from './meshPacketSigner';

async function makeSigningKey(keyId = 'p1:v1'): Promise<MeshSigningKey> {
  const key = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  return { keyId, key };
}

function makeFakePlugin(opts: {
  startResult?: MeshStartResult;
  sendResult?: MeshSendResult;
} = {}) {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  let addListenerCalls = 0;

  const plugin: MeshPlugin & {
    __emit: (eventName: string, payload: unknown) => void;
    __addListenerCalls: () => number;
  } = {
    async start() {
      return opts.startResult ?? { ok: true };
    },
    async stop() {
      return { ok: true };
    },
    async send() {
      return opts.sendResult ?? { deliveredTo: [], queued: [] };
    },
    async addListener(eventName: string, cb: (payload: any) => void): Promise<PluginListenerHandle> {
      addListenerCalls += 1;
      const list = listeners.get(eventName) ?? [];
      list.push(cb);
      listeners.set(eventName, list);
      return {
        remove: async () => {
          const cur = listeners.get(eventName) ?? [];
          listeners.set(eventName, cur.filter((h) => h !== cb));
        },
      };
    },
    async getState() {
      return { active: true, peers: [], packetsRelayed: 0 };
    },
    async removeAllListeners() {
      listeners.clear();
    },
    __emit(eventName: string, payload: unknown) {
      for (const cb of listeners.get(eventName) ?? []) cb(payload);
    },
    __addListenerCalls: () => addListenerCalls,
  };

  return plugin;
}

afterEach(() => {
  __setChannelFactoryForTests(null);
});

describe('TransportFacade — SOS delivery contract & start failure', () => {
  it('propagates typed start failure and attaches zero listeners when plugin.start returns ok:false', async () => {
    const plugin = makeFakePlugin({
      startResult: { ok: false, reason: 'permission_denied' },
    });
    const queue = new MeshRelayQueue({ selfUid: 'w-1', projectId: 'p1' });
    const facade = new TransportFacade({
      peerId: 'w-1',
      projectId: 'p1',
      queue,
      plugin,
      isNativePlatform: () => false,
    });

    await expect(facade.startMesh()).rejects.toThrow('mesh_start_failed:permission_denied');
    expect(plugin.__addListenerCalls()).toBe(0);
  });

  it('sendLocal returns deliveryConfidence="believed" (never confirmed) without ACK, and "queued" without peers', async () => {
    const signingKey = await makeSigningKey();
    const now = () => 1_700_000_000_000;

    // Case A: delivered to peer-1 without ACK -> 'believed'
    const pluginWithPeer = makeFakePlugin({
      sendResult: { deliveredTo: ['peer-1'], queued: [] },
    });
    const queueA = new MeshRelayQueue({ selfUid: 'w-1', projectId: 'p1', signingKey, now });
    const facadeA = new TransportFacade({
      peerId: 'w-1',
      projectId: 'p1',
      queue: queueA,
      plugin: pluginWithPeer,
      signingKey,
      now,
      isNativePlatform: () => false,
    });
    await facadeA.startMesh();

    const pktA = await buildSignedPacket(
      {
        type: 'sos',
        fromUid: 'w-1',
        toUid: 'broadcast',
        bornAtMs: now(),
        projectId: 'p1',
        payload: { workerUid: 'w-1', location: { lat: 0, lng: 0, accuracyM: -1 }, capturedAtMs: now(), triggerReason: 'manual', projectId: 'p1' },
      },
      signingKey,
    );
    const resA = await facadeA.sendLocal(pktA);
    expect(resA.enqueued).toBe(true);
    expect(resA.deliveryConfidence).toBe('believed');
    expect(resA.confirmedTo).toEqual([]);
    expect(facadeA.deliveryStatus(pktA.id)).toBe('pending');
    await facadeA.stopMesh();

    // Case B: no peers reachable -> 'queued'
    const pluginNoPeers = makeFakePlugin({
      sendResult: { deliveredTo: [], queued: [] },
    });
    const queueB = new MeshRelayQueue({ selfUid: 'w-1', projectId: 'p1', signingKey, now });
    const facadeB = new TransportFacade({
      peerId: 'w-1',
      projectId: 'p1',
      queue: queueB,
      plugin: pluginNoPeers,
      signingKey,
      now,
      isNativePlatform: () => false,
    });
    await facadeB.startMesh();

    const pktB = await buildSignedPacket(
      {
        type: 'sos',
        fromUid: 'w-1',
        toUid: 'broadcast',
        bornAtMs: now() + 1,
        projectId: 'p1',
        payload: { workerUid: 'w-1', location: { lat: 0, lng: 0, accuracyM: -1 }, capturedAtMs: now(), triggerReason: 'manual', projectId: 'p1' },
      },
      signingKey,
    );
    const resB = await facadeB.sendLocal(pktB);
    expect(resB.enqueued).toBe(true);
    expect(resB.deliveryConfidence).toBe('queued');
    await facadeB.stopMesh();
  });

  it('deliveryStatus transitions from "pending" to "confirmed" when a verified ACK arrives', async () => {
    const signingKey = await makeSigningKey();
    const now = () => 1_700_000_000_000;
    const plugin = makeFakePlugin({
      sendResult: { deliveredTo: ['sup-1'], queued: [] },
    });
    const queue = new MeshRelayQueue({ selfUid: 'w-1', projectId: 'p1', signingKey, now });
    const facade = new TransportFacade({
      peerId: 'w-1',
      projectId: 'p1',
      queue,
      plugin,
      signingKey,
      now,
      isNativePlatform: () => false,
    });
    await facade.startMesh();

    const sos = await buildSignedPacket(
      {
        type: 'sos',
        fromUid: 'w-1',
        toUid: 'broadcast',
        bornAtMs: now(),
        projectId: 'p1',
        payload: { workerUid: 'w-1', location: { lat: 0, lng: 0, accuracyM: -1 }, capturedAtMs: now(), triggerReason: 'manual', projectId: 'p1' },
      },
      signingKey,
    );
    await facade.sendLocal(sos);
    expect(facade.deliveryStatus(sos.id)).toBe('pending');

    const ack: MeshPacket = await buildSignedPacket(
      {
        type: 'ack',
        fromUid: 'sup-1',
        toUid: 'w-1',
        bornAtMs: now() + 50,
        projectId: 'p1',
        payload: { ackedPacketId: sos.id, confirmedBy: 'sup-1' },
      },
      signingKey,
    );
    plugin.__emit('mesh:packet', ack);

    await vi.waitFor(() => {
      expect(facade.deliveryStatus(sos.id)).toBe('confirmed');
    });
    await facade.stopMesh();
  });

  it('MeshWeb.start returns { ok: false, reason: "unknown" } if channelFactory throws and send never claims confirmed', async () => {
    __setChannelFactoryForTests(() => {
      throw new Error('BroadcastChannel unavailable');
    });
    const meshWeb = new MeshWeb();
    const failedStart = await meshWeb.start({ peerId: 'w-1', projectId: 'p1' });
    expect(failedStart).toEqual({ ok: false, reason: 'unknown' });

    // Working fake channel with 1 peer -> deliveryConfidence must be 'believed', never 'confirmed'.
    const channels: BroadcastChannelLike[] = [];
    __setChannelFactoryForTests(() => {
      const ch: BroadcastChannelLike = {
        onmessage: null,
        postMessage(msg: unknown) {
          for (const other of channels) {
            if (other !== ch) other.onmessage?.({ data: msg });
          }
        },
        close() {},
      };
      channels.push(ch);
      return ch;
    });

    const peerA = new MeshWeb();
    const peerB = new MeshWeb();
    expect(await peerA.start({ peerId: 'a', projectId: 'p1' })).toEqual({ ok: true });
    expect(await peerB.start({ peerId: 'b', projectId: 'p1' })).toEqual({ ok: true });

    const dummyPacket = {
      id: 'pkt-1',
      type: 'sos',
      fromUid: 'a',
      toUid: 'broadcast',
      ttl: 16,
      hopCount: 0,
      bornAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
      payload: {},
      signature: 'unkeyed',
      signaturePublicKeyId: 'unkeyed',
      relayedBy: [],
      priority: 'sos',
    } as MeshPacket;
    const sendRes = await peerA.send(dummyPacket);
    expect(sendRes.deliveredTo).toEqual(['b']);
    expect(sendRes.deliveryConfidence).toBe('believed');
    expect(sendRes.deliveryConfidence).not.toBe('confirmed');

    await peerA.stop();
    await peerB.stop();
  });
});
