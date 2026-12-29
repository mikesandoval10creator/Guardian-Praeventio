// @vitest-environment jsdom

import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

const H = vi.hoisted(() => ({
  selectedProject: null as null | {
    id: string;
    name: string;
    coordinates?: { lat: number; lng: number };
  },
  isAuthReady: false,
  user: null as null | { uid: string },
  fetchEnvironmentContext: vi.fn(),
  limit: vi.fn((n: number) => ({ type: "limit", n })),
  query: vi.fn((...args: unknown[]) => ({ args })),
  onSnapshot: vi.fn(),
  handleFirestoreError: vi.fn(),
}));

vi.mock("./FirebaseContext", () => ({
  useFirebase: () => ({
    isAuthReady: H.isAuthReady,
    user: H.user,
    userIndustry: null,
  }),
}));
vi.mock("./ProjectContext", () => ({
  useProject: () => ({ selectedProject: H.selectedProject }),
}));
vi.mock("../services/orchestratorService", () => ({
  fetchEnvironmentContext: H.fetchEnvironmentContext,
}));
vi.mock("../services/firebase", () => ({
  db: {},
  collection: vi.fn((_db: unknown, name: string) => ({ name })),
  onSnapshot: H.onSnapshot,
  query: H.query,
  orderBy: vi.fn((field: string, dir?: string) => ({ type: "orderBy", field, dir })),
  where: vi.fn((field: string, op: string, val: unknown) => ({ type: "where", field, op, val })),
  limit: H.limit,
  getDocs: vi.fn(async () => ({ docs: [] })),
  handleFirestoreError: H.handleFirestoreError,
  OperationType: {},
}));
vi.mock("../services/zettelkasten/graphMutations", () => ({
  connectGraphNodes: vi.fn(),
  createGraphNode: vi.fn(),
  migrateGraphNodes: vi.fn(async () => undefined),
}));
vi.mock("idb-keyval", () => ({ get: vi.fn(), set: vi.fn() }));

import {
  UNIVERSAL_KNOWLEDGE_STRUCTURAL_LIMIT,
  UNIVERSAL_KNOWLEDGE_RECENT_LIMIT,
  UniversalKnowledgeProvider,
  useUniversalKnowledge,
} from "./UniversalKnowledgeContext";

function Probe() {
  const { environment, truncated, nodes } = useUniversalKnowledge();
  return (
    <>
      <span data-testid="source">
        {environment?.weather?.location ?? "unavailable"}
      </span>
      <span data-testid="truncated">{String(truncated)}</span>
      <span data-testid="node-ids">{nodes.map((n) => n.id).join(",")}</span>
    </>
  );
}

function renderProvider(key: string) {
  return render(
    <UniversalKnowledgeProvider key={key}>
      <Probe />
    </UniversalKnowledgeProvider>,
  );
}

beforeEach(() => {
  H.isAuthReady = false;
  H.user = null;
  H.limit.mockClear();
  H.query.mockClear();
  H.onSnapshot.mockReset();
  H.handleFirestoreError.mockReset();
  H.fetchEnvironmentContext.mockReset();
  H.fetchEnvironmentContext.mockImplementation(
    async (lat: number, lng: number) => ({
      weather: {
        location: `${lat},${lng}`,
        temp: 10,
        condition: "Despejado",
        humidity: 50,
        uv: 1,
        airQuality: null,
        altitude: null,
        recommendations: [],
        sourceCoordinates: { lat, lng },
        measuredAt: 123,
      },
      seismic: null,
      lastUpdated: 123,
    }),
  );
});

afterEach(() => {
  cleanup();
});

describe("UniversalKnowledgeProvider project-scoped environment", () => {
  it("fetches environment with the selected project coordinates", async () => {
    H.selectedProject = {
      id: "site-lima",
      name: "Lima",
      coordinates: { lat: -12.05, lng: -77.04 },
    };

    renderProvider("lima");

    await waitFor(() => {
      expect(H.fetchEnvironmentContext).toHaveBeenCalledWith(-12.05, -77.04);
    });
  });

  it("refetches with distinct coordinates after switching projects", async () => {
    H.selectedProject = {
      id: "site-santiago",
      name: "Santiago",
      coordinates: { lat: -33.45, lng: -70.67 },
    };
    const first = renderProvider("santiago");
    await waitFor(() =>
      expect(H.fetchEnvironmentContext).toHaveBeenCalledTimes(1),
    );
    first.unmount();

    H.selectedProject = {
      id: "site-lima",
      name: "Lima",
      coordinates: { lat: -12.05, lng: -77.04 },
    };
    renderProvider("lima");

    await waitFor(() => {
      expect(H.fetchEnvironmentContext).toHaveBeenLastCalledWith(
        -12.05,
        -77.04,
      );
    });
  });

  it("does not fetch or relabel weather when the project has no coordinates", async () => {
    H.selectedProject = { id: "site-no-coords", name: "Sin ubicación" };
    renderProvider("missing");

    await waitFor(() => {
      expect(H.fetchEnvironmentContext).not.toHaveBeenCalled();
    });
  });

  it("caps the two-lane nodes subscriptions (structural + recent) and exposes truncated=true at the cap", async () => {
    H.isAuthReady = true;
    H.user = { uid: "u1" };
    H.selectedProject = { id: "proj-cap", name: "Cap" };
    const fakeDocs = Array.from(
      { length: UNIVERSAL_KNOWLEDGE_RECENT_LIMIT },
      (_, i) => ({
        id: `n-${i}`,
        data: () => ({
          projectId: "proj-cap",
          type: "Riesgo",
          title: `Nodo ${i}`,
          description: "d",
          tags: [],
          connections: [],
          metadata: {},
        }),
      }),
    );
    H.onSnapshot
      .mockImplementationOnce(() => () => undefined)
      .mockImplementationOnce(
        (_q: unknown, cb: (snap: { docs: typeof fakeDocs }) => void) => {
          cb({ docs: fakeDocs });
          return () => undefined;
        },
      );

    const { getByTestId } = renderProvider("cap");

    await waitFor(() => {
      expect(H.limit).toHaveBeenCalledWith(UNIVERSAL_KNOWLEDGE_STRUCTURAL_LIMIT);
      expect(H.limit).toHaveBeenCalledWith(UNIVERSAL_KNOWLEDGE_RECENT_LIMIT);
      expect(getByTestId("truncated").textContent).toBe("true");
    });
  });

  it("F6-6b: merges structural anchors and recent events without duplicating shared IDs", async () => {
    H.isAuthReady = true;
    H.user = { uid: "u1" };
    H.selectedProject = { id: "proj-merge", name: "Merge" };
    const makeDoc = (id: string, type: string, updatedAt: string) => ({
      id,
      data: () => ({
        projectId: "proj-merge",
        type,
        title: id,
        description: "d",
        tags: [],
        connections: [],
        metadata: {},
        updatedAt,
      }),
    });
    H.onSnapshot
      .mockImplementationOnce(
        (_q: unknown, cb: (snap: { docs: ReturnType<typeof makeDoc>[] }) => void) => {
          cb({
            docs: [
              makeDoc("anchor-old", "Normativa", "2025-01-01T00:00:00.000Z"),
              makeDoc("shared", "Riesgo", "2026-06-01T00:00:00.000Z"),
            ],
          });
          return () => undefined;
        },
      )
      .mockImplementationOnce(
        (_q: unknown, cb: (snap: { docs: ReturnType<typeof makeDoc>[] }) => void) => {
          cb({
            docs: [
              makeDoc("shared", "Riesgo", "2026-12-29T00:00:00.000Z"),
              makeDoc("event-new", "Incidente", "2026-12-28T00:00:00.000Z"),
            ],
          });
          return () => undefined;
        },
      );

    const { getByTestId } = renderProvider("merge");

    await waitFor(() => {
      expect(getByTestId("node-ids").textContent).toBe("shared,event-new,anchor-old");
    });
  });

  it("F6-6b: falls back gracefully when structural graphLayer index is missing", async () => {
    H.isAuthReady = true;
    H.user = { uid: "u1" };
    H.selectedProject = { id: "proj-fallback", name: "Fallback" };
    H.onSnapshot
      .mockImplementationOnce(
        (
          _q: unknown,
          _cb: unknown,
          onErr: (err: Error & { code?: string }) => void,
        ) => {
          onErr(
            Object.assign(new Error("The query requires an index."), {
              code: "failed-precondition",
            }),
          );
          return () => undefined;
        },
      )
      .mockImplementationOnce(
        (
          _q: unknown,
          cb: (snap: {
            docs: Array<{ id: string; data: () => Record<string, unknown> }>;
          }) => void,
        ) => {
          cb({
            docs: [
              {
                id: "evt-1",
                data: () => ({
                  projectId: "proj-fallback",
                  type: "Incidente",
                  title: "evt",
                  description: "d",
                  tags: [],
                  connections: [],
                  metadata: {},
                  updatedAt: "2026-12-29T00:00:00.000Z",
                }),
              },
            ],
          });
          return () => undefined;
        },
      );

    const { getByTestId } = renderProvider("fallback");

    await waitFor(() => {
      expect(getByTestId("node-ids").textContent).toBe("evt-1");
      expect(H.handleFirestoreError).not.toHaveBeenCalled();
    });
  });
});
