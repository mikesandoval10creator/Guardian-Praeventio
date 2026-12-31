import { describe, expect, it } from "vitest";
import {
  neighbors,
  findShortestPath,
  findPathToAny,
  reachableWithin,
  extractNeighborhood,
  extractZkNeighborhood,
  extractCausalChains,
  extractZkCausalChains,
  CAUSAL_EDGE_TYPES,
} from "./path.js";
import type { ZkEdge } from "./edges.js";

interface TestNode {
  id: string;
  label?: string;
}

const A: TestNode = { id: "A" };
const B: TestNode = { id: "B" };
const C: TestNode = { id: "C" };
const D: TestNode = { id: "D" };
const E: TestNode = { id: "E" };
const F: TestNode = { id: "F" };

const e = (from: string, to: string, type: ZkEdge["type"] = "regulates"): ZkEdge => ({
  id: `${from}->${to}`,
  fromNodeId: from,
  toNodeId: to,
  type,
  inverseType: "regulated_by",
  createdAt: "2026-01-01T00:00:00Z",
  createdBy: "test",
  tenantId: "t1",
});

/** Variante de `e` con validUntil en el pasado → effectiveWeight=0 en `now`. */
const expiredEdge = (from: string, to: string, now: number): ZkEdge => ({
  ...e(from, to),
  id: `${from}->${to}->expired`,
  validUntil: new Date(now - 60_000).toISOString(),
});

describe("neighbors", () => {
  it("retorna solo aristas salientes cuyo target existe en el set de nodos", () => {
    const edges = [e("A", "B"), e("A", "C"), e("B", "D"), e("A", "ghost")];
    const n = neighbors([A, B, C, D], edges, "A");
    expect(n).toEqual(new Set(["B", "C"]));
  });

  it("ignora aristas que NO son outgoing de nodeId", () => {
    const edges = [e("B", "A"), e("A", "B")];
    const n = neighbors([A, B], edges, "A");
    expect(n).toEqual(new Set([("B")]));
  });

  it("excluye aristas con validUntil en el pasado (effectiveWeight=0)", () => {
    const now = Date.now();
    const edges = [e("A", "B"), expiredEdge("A", "C", now)];
    const n = neighbors([A, B, C], edges, "A", now);
    // A→B activa queda; A→C expirada se excluye.
    expect(n).toEqual(new Set(["B"]));
  });
});

describe("findShortestPath", () => {
  it("retorna null si fromId y toId no están en el set de nodos", () => {
    const edges = [e("A", "B")];
    const result = findShortestPath([A, B], edges, "ghost", "A");
    expect(result).toBeNull();
  });

  it("retorna [fromId] cuando fromId === toId", () => {
    expect(findShortestPath([A], [], "A", "A")).toEqual(["A"]);
  });

  it("retorna null cuando no hay conexión", () => {
    const result = findShortestPath([A, B, C], [e("A", "B"), e("C", "D")], "A", "D");
    expect(result).toBeNull();
  });

  it("encuentra el camino corto A->B->C->D (3 hops) vs A->E->D (2 hops)", () => {
    // Aquí el camino corto es A->E->D (2 hops) por construcción: el test
    // verifica que BFS respeta la distancia de hops, no el orden del array.
    const edges = [e("A", "B"), e("B", "C"), e("C", "D"), e("A", "E"), e("E", "D")];
    expect(findShortestPath([A, B, C, D, E], edges, "A", "D")).toEqual(["A", "E", "D"]);
  });

  it("prefiere el camino más corto aunque exista otro más largo", () => {
    // A->B->C->D son 3 hops; A->X->Y->Z->D son 4 hops. BFS elige el corto.
    const X: TestNode = { id: "X" };
    const Y: TestNode = { id: "Y" };
    const Z: TestNode = { id: "Z" };
    const edges = [
      e("A", "B"),
      e("B", "C"),
      e("C", "D"),
      e("A", "X"),
      e("X", "Y"),
      e("Y", "Z"),
      e("Z", "D"),
    ];
    expect(findShortestPath([A, B, C, D, X, Y, Z], edges, "A", "D")).toEqual([
      "A",
      "B",
      "C",
      "D",
    ]);
  });

  it("ignora aristas cuyo target NO está en el set de nodos", () => {
    const edges = [e("A", "B"), e("B", "ghost"), e("ghost", "C")];
    // B sólo conecta a ghost; no hay forma de llegar a C dentro del set.
    expect(findShortestPath([A, B, C], edges, "A", "C")).toBeNull();
  });
});

describe("findPathToAny", () => {
  it("retorna null si targetIds está vacío", () => {
    expect(findPathToAny([A], [], "A", new Set())).toBeNull();
  });

  it("retorna el target mismo si fromId está en targetIds", () => {
    const result = findPathToAny([A, B], [], "A", new Set(["A", "B"]));
    expect(result).toEqual({ target: "A", path: ["A"] });
  });

  it("encuentra el primer target alcanzable en orden BFS", () => {
    const edges = [e("A", "B"), e("B", "C"), e("C", "D"), e("D", "E")];
    const result = findPathToAny([A, B, C, D, E], edges, "A", new Set(["C", "E"]));
    expect(result?.target).toBe("C");
    expect(result?.path).toEqual(["A", "B", "C"]);
  });

  it("retorna null si ningún target es alcanzable", () => {
    const edges = [e("A", "B")];
    const result = findPathToAny([A, B], edges, "A", new Set(["Z", "W"]));
    expect(result).toBeNull();
  });
});

describe("reachableWithin", () => {
  it("devuelve solo el nodo inicial cuando maxDepth = 0", () => {
    const edges = [e("A", "B"), e("B", "C")];
    expect(reachableWithin([A, B, C], edges, "A", 0)).toEqual(new Set(["A"]));
  });

  it("expande hasta la profundidad solicitada", () => {
    const edges = [e("A", "B"), e("B", "C"), e("C", "D")];
    expect(reachableWithin([A, B, C, D], edges, "A", 1)).toEqual(new Set(["A", "B"]));
    expect(reachableWithin([A, B, C, D], edges, "A", 2)).toEqual(new Set(["A", "B", "C"]));
    expect(reachableWithin([A, B, C, D], edges, "A", 5)).toEqual(new Set(["A", "B", "C", "D"]));
  });

  it("termina antes si el frontier se agota", () => {
    const edges = [e("A", "B")];
    expect(reachableWithin([A, B], edges, "A", 10)).toEqual(new Set(["A", "B"]));
  });
});

describe("extractNeighborhood", () => {
  it("retorna vacio si centerId no pertenece a nodeIds", () => {
    const res = extractNeighborhood(["A", "B"], [{ source: "A", target: "B" }], "ghost");
    expect(res.nodeIds.size).toBe(0);
    expect(res.depths.size).toBe(0);
    expect(res.truncated).toBe(false);
  });

  it("respeta maxDepth 0, 1, 2 y 3 y maneja ciclos sin bucles infinitos", () => {
    const links = [
      { source: "A", target: "B" },
      { source: "B", target: "C" },
      { source: "C", target: "D" },
      { source: "D", target: "A" }, // ciclo hacia atrás
      { source: "B", target: "B" }, // self-loop ignorado
    ];
    const r0 = extractNeighborhood(["A", "B", "C", "D"], links, "A", { maxDepth: 0 });
    expect(r0.nodeIds).toEqual(new Set(["A"]));
    expect(r0.depths.get("A")).toBe(0);

    const r1 = extractNeighborhood(["A", "B", "C", "D"], links, "A", {
      maxDepth: 1,
      direction: "outgoing",
    });
    expect(r1.nodeIds).toEqual(new Set(["A", "B"]));
    expect(r1.depths.get("B")).toBe(1);

    const r2 = extractNeighborhood(["A", "B", "C", "D"], links, "A", {
      maxDepth: 2,
      direction: "outgoing",
    });
    expect(r2.nodeIds).toEqual(new Set(["A", "B", "C"]));
    expect(r2.depths.get("C")).toBe(2);

    const r3 = extractNeighborhood(["A", "B", "C", "D"], links, "A", {
      maxDepth: 3,
      direction: "outgoing",
    });
    expect(r3.nodeIds).toEqual(new Set(["A", "B", "C", "D"]));
    expect(r3.depths.get("D")).toBe(3);
    expect(r3.truncated).toBe(false);
  });

  it("soporta direction both, outgoing e incoming", () => {
    const links = [
      { source: "A", target: "B" },
      { source: "B", target: "C" },
    ];
    expect(
      extractNeighborhood(["A", "B", "C"], links, "B", { maxDepth: 1, direction: "outgoing" })
        .nodeIds,
    ).toEqual(new Set(["B", "C"]));
    expect(
      extractNeighborhood(["A", "B", "C"], links, "B", { maxDepth: 1, direction: "incoming" })
        .nodeIds,
    ).toEqual(new Set(["B", "A"]));
    expect(
      extractNeighborhood(["A", "B", "C"], links, "B", { maxDepth: 1, direction: "both" }).nodeIds,
    ).toEqual(new Set(["A", "B", "C"]));
  });

  it("ignora enlaces colgantes hacia nodos ausentes", () => {
    const links = [
      { source: "A", target: "ghost" },
      { source: "ghost", target: "B" },
      { source: "A", target: "C" },
    ];
    const res = extractNeighborhood(["A", "B", "C"], links, "A", { maxDepth: 3 });
    expect(res.nodeIds).toEqual(new Set(["A", "C"]));
    expect(res.truncated).toBe(false);
  });

  it("acota en maxNodes y marca truncated honestamente", () => {
    const links = [
      { source: "A", target: "B" },
      { source: "A", target: "C" },
      { source: "A", target: "D" },
    ];
    const capped = extractNeighborhood(["A", "B", "C", "D"], links, "A", {
      maxDepth: 2,
      maxNodes: 3,
    });
    expect(capped.nodeIds.size).toBe(3);
    expect(capped.truncated).toBe(true);

    const exact = extractNeighborhood(["A", "B", "C", "D"], links, "A", {
      maxDepth: 2,
      maxNodes: 4,
    });
    expect(exact.nodeIds.size).toBe(4);
    expect(exact.truncated).toBe(false);
  });
});

describe("extractZkNeighborhood", () => {
  it("excluye aristas expiradas (effectiveWeight === 0)", () => {
    const now = Date.now();
    const edges = [e("A", "B"), expiredEdge("B", "C", now), e("A", "D")];
    const res = extractZkNeighborhood([A, B, C, D], edges, "A", {
      maxDepth: 3,
      direction: "outgoing",
      now,
    });
    expect(res.nodeIds).toEqual(new Set(["A", "B", "D"]));
    expect(res.depths.get("B")).toBe(1);
    expect(res.depths.get("D")).toBe(1);
    expect(res.truncated).toBe(false);
  });
});

describe("extractNeighborhood edgeTypes filter (Z5)", () => {
  it("filters traversal to only the requested edge types", () => {
    const links = [
      { source: "ctrl", target: "risk", type: "mitigates" },
      { source: "risk", target: "inc", type: "causes" },
      { source: "ctrl", target: "worker", type: "assigned_to" },
    ];
    const res = extractNeighborhood(["ctrl", "risk", "inc", "worker"], links, "ctrl", {
      maxDepth: 3,
      edgeTypes: CAUSAL_EDGE_TYPES,
    });
    expect(res.nodeIds).toEqual(new Set(["ctrl", "risk", "inc"]));
  });
});

describe("extractCausalChains (Z5)", () => {
  it("returns full control -> risk -> incident <- lesson causal chain at maxDepth 3", () => {
    const links = [
      { source: "control", target: "risk", type: "mitigates" },
      { source: "risk", target: "incident", type: "causes" },
      { source: "lesson", target: "incident", type: "derived_from" },
      { source: "control", target: "worker", type: "assigned_to" },
    ];
    const chains = extractCausalChains(
      ["control", "risk", "incident", "lesson", "worker"],
      links,
      "control",
      { maxDepth: 3, direction: "both" },
    );
    expect(chains).toHaveLength(1);
    expect(chains[0].nodeIds).toEqual(["control", "risk", "incident", "lesson"]);
    expect(chains[0].depth).toBe(3);
    expect(chains[0].steps).toEqual([
      { from: "control", to: "risk", edgeType: "mitigates", direction: "outgoing" },
      { from: "risk", to: "incident", edgeType: "causes", direction: "outgoing" },
      { from: "incident", to: "lesson", edgeType: "derived_from", direction: "incoming" },
    ]);
  });

  it("stops at outgoing boundary when direction is outgoing", () => {
    const links = [
      { source: "control", target: "risk", type: "mitigates" },
      { source: "risk", target: "incident", type: "causes" },
      { source: "lesson", target: "incident", type: "derived_from" },
    ];
    const chains = extractCausalChains(
      ["control", "risk", "incident", "lesson"],
      links,
      "control",
      { maxDepth: 3, direction: "outgoing" },
    );
    expect(chains).toHaveLength(1);
    expect(chains[0].nodeIds).toEqual(["control", "risk", "incident"]);
    expect(chains[0].steps.map((s) => s.edgeType)).toEqual(["mitigates", "causes"]);
  });

  it("resists cycles, respects maxDepth/maxNodes, and ignores expired edges in extractZkCausalChains", () => {
    const now = Date.now();
    const edges = [
      e("A", "B", "mitigates"),
      e("B", "C", "causes"),
      e("C", "A", "precedes"),
      expiredEdge("C", "D", now),
    ];
    const chains = extractZkCausalChains([A, B, C, D], edges, "A", {
      maxDepth: 3,
      direction: "outgoing",
      now,
    });
    expect(chains.length).toBeGreaterThanOrEqual(1);
    expect(chains[0].nodeIds).toEqual(["A", "B", "C"]);

    const capped = extractZkCausalChains([A, B, C, D], edges, "A", {
      maxDepth: 3,
      maxNodes: 2,
      direction: "outgoing",
      now,
    });
    expect(capped[0].nodeIds).toEqual(["A", "B"]);
  });
});
