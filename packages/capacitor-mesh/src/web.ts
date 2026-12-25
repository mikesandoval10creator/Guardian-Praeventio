// SPDX-License-Identifier: MIT
//
// @praeventio/capacitor-mesh — BroadcastChannel simulator for web development.
//
// Uses `BroadcastChannel` to bridge multiple tabs of the same origin so
// the engine + UI can be exercised end-to-end without a physical device.
// Each tab acts as one "peer" identified by its `peerId`.
//
// This is NOT real BLE. Native BLE implementations live in the Android and
// iOS plugin files; this remains a multi-tab simulator and never reports
// `deliveryConfidence: 'confirmed'`.

import { WebPlugin } from '@capacitor/core';

import type {
  MeshPlugin,
  MeshSendResult,
  MeshStartOptions,
  MeshStartResult,
  MeshState,
} from './definitions';
import type { MeshPacket } from '../../../src/services/mesh/meshPacket';

interface WireHello {
  kind: 'hello';
  peerId: string;
  rssi: number;
}
interface WireBye {
  kind: 'bye';
  peerId: string;
}
interface WirePacket {
  kind: 'packet';
  fromPeerId: string;
  toPeerId?: string;
  packet: MeshPacket;
}
type WireMsg = WireHello | WireBye | WirePacket;

const HEARTBEAT_INTERVAL_MS = 5_000;
const PEER_TIMEOUT_MS = 15_000;

interface KnownPeer {
  id: string;
  rssi: number;
  lastSeenMs: number;
}

type ChannelFactory = (name: string) => BroadcastChannelLike;

export interface BroadcastChannelLike {
  postMessage(msg: unknown): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

let channelFactory: ChannelFactory | null = null;

export function __setChannelFactoryForTests(
  factory: ChannelFactory | null,
): void {
  channelFactory = factory;
}

function defaultChannelFactory(name: string): BroadcastChannelLike {
  const Ctor = (globalThis as unknown as { BroadcastChannel?: new (n: string) => BroadcastChannelLike })
    .BroadcastChannel;
  if (!Ctor) {
    throw new Error(
      'MeshWeb: BroadcastChannel is not available in this environment. ' +
        'Install the polyfill or inject __setChannelFactoryForTests().',
    );
  }
  return new Ctor(name);
}

export class MeshWeb extends WebPlugin implements MeshPlugin {
  private active = false;
  private peerId: string | null = null;
  private projectId: string | null = null;
  private channel: BroadcastChannelLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly peers: Map<string, KnownPeer> = new Map();
  private packetsRelayed = 0;

  async start(opts: MeshStartOptions): Promise<MeshStartResult> {
    if (this.active) {
      await this.stop();
    }
    try {
      const factory = channelFactory ?? defaultChannelFactory;
      const ch = factory(`praeventio-mesh-${opts.projectId}`);
      this.peerId = opts.peerId;
      this.projectId = opts.projectId;
      this.channel = ch;
      this.channel.onmessage = (ev: { data: unknown }) =>
        this.handleWire(ev.data as WireMsg);
      this.active = true;
      this.announce();
      this.heartbeatTimer = setInterval(() => {
        this.announce();
        this.reapStalePeers();
      }, HEARTBEAT_INTERVAL_MS);
      return { ok: true };
    } catch {
      this.channel = null;
      this.active = false;
      this.peerId = null;
      this.projectId = null;
      return { ok: false, reason: 'unknown' };
    }
  }

  async stop(): Promise<{ ok: true }> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.channel && this.peerId) {
      try {
        this.channel.postMessage({
          kind: 'bye',
          peerId: this.peerId,
        } satisfies WireBye);
      } catch {
        /* channel could already be closed in tests */
      }
      this.channel.onmessage = null;
      this.channel.close();
    }
    this.channel = null;
    this.peers.clear();
    this.active = false;
    this.peerId = null;
    this.projectId = null;
    this.packetsRelayed = 0;
    return { ok: true };
  }

  async send(packet: MeshPacket): Promise<MeshSendResult> {
    if (!this.active || !this.channel || !this.peerId) {
      return { deliveredTo: [], queued: [], deliveryConfidence: 'unknown' };
    }
    const peerIds = Array.from(this.peers.keys());
    if (peerIds.length === 0) {
      return { deliveredTo: [], queued: [], deliveryConfidence: 'queued' };
    }
    this.channel.postMessage({
      kind: 'packet',
      fromPeerId: this.peerId,
      packet,
    } satisfies WirePacket);
    this.packetsRelayed += 1;
    // BroadcastChannel is best-effort fan-out; never claim 'confirmed' without
    // a real ACK from the receiving peer.
    return {
      deliveredTo: peerIds,
      queued: [],
      deliveryConfidence: 'believed',
    };
  }

  async getState(): Promise<MeshState> {
    return {
      active: this.active,
      peers: Array.from(this.peers.values()).map((p) => ({
        id: p.id,
        rssi: p.rssi,
      })),
      packetsRelayed: this.packetsRelayed,
    };
  }

  // ---------------------------------------------------------------------------

  private announce(): void {
    if (!this.channel || !this.peerId) return;
    const msg: WireHello = {
      kind: 'hello',
      peerId: this.peerId,
      rssi: -55,
    };
    this.channel.postMessage(msg);
  }

  private handleWire(msg: WireMsg): void {
    if (!msg || typeof msg !== 'object') return;
    if (!this.active || !this.peerId) return;
    switch (msg.kind) {
      case 'hello':
        if (msg.peerId === this.peerId) return;
        this.upsertPeer(msg.peerId, msg.rssi);
        return;
      case 'bye':
        if (this.peers.delete(msg.peerId)) {
          this.notifyListeners('mesh:peer-lost', { id: msg.peerId });
        }
        return;
      case 'packet':
        if (msg.fromPeerId === this.peerId) return;
        if (msg.toPeerId && msg.toPeerId !== this.peerId) return;
        this.upsertPeer(msg.fromPeerId, -55);
        this.notifyListeners('mesh:packet', msg.packet);
        return;
    }
  }

  private upsertPeer(id: string, rssi: number): void {
    const existing = this.peers.get(id);
    const now = Date.now();
    if (existing) {
      existing.lastSeenMs = now;
      existing.rssi = rssi;
      return;
    }
    this.peers.set(id, { id, rssi, lastSeenMs: now });
    this.notifyListeners('mesh:peer-discovered', { id, rssi });
  }

  private reapStalePeers(): void {
    const cutoff = Date.now() - PEER_TIMEOUT_MS;
    for (const [id, peer] of this.peers.entries()) {
      if (peer.lastSeenMs < cutoff) {
        this.peers.delete(id);
        this.notifyListeners('mesh:peer-lost', { id });
      }
    }
  }
}
