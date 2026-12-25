// @vitest-environment jsdom
//
// P2 VIDA/offline + P80-01 — Firestore SnapshotMetadata.fromCache surface and
// cross-project stale-data clearing on `collectionPath` switch.

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

let snapshotCb: ((snapshot: any) => void) | null = null;
let snapshotErr: ((err: Error) => void) | null = null;
const unsubscribe = vi.fn();

vi.mock("firebase/firestore", () => ({
  collection: vi.fn((_db: unknown, path: string) => ({ path })),
  query: vi.fn((col: unknown, ...constraints: unknown[]) => ({
    col,
    constraints,
  })),
  onSnapshot: vi.fn(
    (_q: unknown, cb: (snapshot: any) => void, err: (error: Error) => void) => {
      snapshotCb = cb;
      snapshotErr = err;
      return unsubscribe;
    },
  ),
}));

vi.mock("../services/firebase", () => ({ db: {} }));
vi.mock("./usePendingActions", () => ({ usePendingActions: () => [] }));
vi.mock("../utils/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { useFirestoreCollection } from "./useFirestoreCollection";

beforeEach(() => {
  snapshotCb = null;
  snapshotErr = null;
  unsubscribe.mockClear();
});

describe("useFirestoreCollection — SnapshotMetadata", () => {
  it("exposes fromCache and hasPendingWrites from the Firestore snapshot", async () => {
    const { result } = renderHook(() =>
      useFirestoreCollection<{ id: string; name: string }>(
        "projects/proj-1/epp_items",
      ),
    );

    expect(snapshotCb).not.toBeNull();

    act(() => {
      snapshotCb?.({
        metadata: { fromCache: true, hasPendingWrites: true },
        docs: [
          {
            id: "epp-casco",
            data: () => ({ name: "Casco clase B" }),
          },
        ],
      });
    });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual([
      { id: "epp-casco", name: "Casco clase B" },
    ]);
    expect(result.current.fromCache).toBe(true);
    expect(result.current.hasPendingWrites).toBe(true);
  });

  it("resets stale metadata when the collection path is cleared", async () => {
    const { result, rerender } = renderHook(
      ({ path }: { path: string | null }) => useFirestoreCollection(path),
      { initialProps: { path: "projects/proj-1/epp_items" as string | null } },
    );

    act(() => {
      snapshotCb?.({
        metadata: { fromCache: true, hasPendingWrites: false },
        docs: [],
      });
    });
    await waitFor(() => expect(result.current.fromCache).toBe(true));

    rerender({ path: null });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual([]);
    expect(result.current.fromCache).toBe(false);
    expect(result.current.hasPendingWrites).toBe(false);
  });

  it("P80-01: clears previous project data, cache flags and error immediately when collectionPath switches", async () => {
    const { result, rerender } = renderHook(
      ({ path }: { path: string }) =>
        useFirestoreCollection<{ id: string; name: string }>(path),
      { initialProps: { path: "projects/proj-1/workers" } },
    );

    act(() => {
      snapshotCb?.({
        metadata: { fromCache: true, hasPendingWrites: true },
        docs: [{ id: "w-1", data: () => ({ name: "Ana Faena 1" }) }],
      });
    });
    await waitFor(() => expect(result.current.data).toHaveLength(1));

    // Switch to project 2 — stale proj-1 rows MUST be cleared immediately.
    rerender({ path: "projects/proj-2/workers" });
    await waitFor(() => expect(result.current.data).toEqual([]));
    expect(result.current.loading).toBe(true);
    expect(result.current.fromCache).toBe(false);
    expect(result.current.hasPendingWrites).toBe(false);
    expect(result.current.error).toBeNull();

    // If project 2 fails to read, data stays empty (no proj-1 leak) and error surfaces.
    act(() => {
      snapshotErr?.(new Error("permission-denied"));
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual([]);
    expect(result.current.error).toBeInstanceOf(Error);
  });
});
