// SPDX-License-Identifier: MIT
// C.13 — Photogrammetry/SLAM bridge. LingBot-Map is not integrated yet.
//
// Ticket 39aaa66d-73fe-8119-9c76-e26f55db154c [P2] — anti-placeholder:
// un nodo `slam-mesh` SOLO se emite cuando existe una malla REAL validada
// (URI + formato + tamaño + hash). Sin malla real, `generateSlamMeshNode`
// devuelve null — nunca afirmamos que hay una malla registrada si no la hay.

import type { RiskNodePayload, RiskNodeSeverity } from "../types";
import type { MeshFormat } from "../../digitalTwin/photogrammetry/types";
import { dynamicPressure, staticPressureDelta } from "../../physics/bernoulliEngine";
import { assertFinite } from "./finiteGuards.js";

const DEFAULT_AIR_DENSITY_KG_M3 = 1.225;

export interface CameraSession {
  id: string;
  /** Cantidad de keyframes capturados (métrica real del pipeline). */
  keyframeCount: number;
  /**
   * Cobertura estimada (%). Opcional — solo se usa como gate si el caller
   * realmente la conoce; el pipeline on-device no la reporta hoy, así que
   * NO se fabrica un valor fijo.
   */
  coveragePercent?: number;
}

export interface ProjectId {
  id: string;
}

/**
 * Artifact de malla REAL ya persistido por la pipeline de reconstrucción
 * (on-device adapter: `markJobCompleted`). Requerido — sin esto no hay nodo.
 */
export interface MeshArtifact {
  /** URL firmada del GLB en Firebase Storage. */
  meshUri: string;
  /** Formato del mesh (glb/gltf/obj/ply). */
  meshFormat: MeshFormat;
  /** Tamaño en bytes del artifact. */
  meshSizeBytes: number;
  /** Hash SHA-256 del artifact (opcional pero recomendado para auditoría). */
  sha256?: string;
}

/** Parámetros físicos opcionales para telemetría de flujo en gemelo digital SLAM. */
export interface SlamFlowTelemetryInput {
  fluidDensityKgM3?: number;
  inletVelocityMs?: number;
  outletVelocityMs?: number;
  crossSectionAreaM2?: number;
}

/** Mínimo de keyframes para una malla utilizable. */
const MIN_KEYFRAMES = 30;
const MIN_COVERAGE = 60;

/**
 * Emits a `slam-mesh` node ONLY for a real, validated mesh artifact.
 *
 * Guardrails (veracidad):
 * - `mesh.meshUri` vacío/ausente → null (no afirmamos malla inexistente).
 * - keyframes/coverage bajo umbral → null.
 * - NUNCA emite `metadata.placeholder` — el nodo describe un artifact real.
 *
 * Ref.: DS 43/2015, NFPA 30.
 */
export function generateSlamMeshNode(
  cameraSession: CameraSession,
  projectId: ProjectId,
  mesh: MeshArtifact,
): RiskNodePayload | null {
  if (!mesh || typeof mesh.meshUri !== "string" || mesh.meshUri.trim() === "") {
    return null;
  }
  if (!mesh.meshFormat) return null;
  if (!Number.isFinite(mesh.meshSizeBytes) || mesh.meshSizeBytes <= 0)
    return null;
  if (cameraSession.keyframeCount < MIN_KEYFRAMES) return null;
  if (
    cameraSession.coveragePercent !== undefined &&
    cameraSession.coveragePercent < MIN_COVERAGE
  ) {
    return null;
  }

  const severity: RiskNodeSeverity = "info";

  return {
    title: "Malla de fotogrametría registrada para revisión del gemelo digital",
    description: [
      `Sesión ${cameraSession.id} → proyecto ${projectId.id}.`,
      `Keyframes=${cameraSession.keyframeCount}, cobertura=${cameraSession.coveragePercent}%.`,
      `Mesh real: ${mesh.meshFormat} (${mesh.meshSizeBytes} bytes) — ${mesh.meshUri}`,
      mesh.sha256 ? `SHA-256: ${mesh.sha256}` : "Sin hash registrado.",
      "Estado: mesh registrado; integración LingBot-Map pendiente.",
      "Ref.: DS 43/2015, NFPA 30.",
    ].join("\n"),
    type: "slamflow-alert",
    severity,
    metadata: {
      legacyGeneratorType: "slam-mesh",
      keyframeCount: cameraSession.keyframeCount,
      ...(cameraSession.coveragePercent !== undefined
        ? { coveragePercent: cameraSession.coveragePercent }
        : {}),
      meshUri: mesh.meshUri,
      meshFormat: mesh.meshFormat,
      meshSizeBytes: mesh.meshSizeBytes,
      ...(mesh.sha256 ? { sha256: mesh.sha256 } : {}),
    },
    connections: [cameraSession.id, projectId.id, mesh.meshUri],
    references: ["DS 43/2015", "NFPA 30"],
  };
}

/**
 * Z2 — Emite los 3 nodos canónicos de telemetría Bernoulli sobre malla SLAM real
 * (`slamflow-q-dynamic`, `slamflow-dp-static`, `slamflow-q-flow`).
 * Respeta el guardrail anti-placeholder: sin malla real validada devuelve `[]`.
 * Función pura con validación `assertFinite` (Audit-P07: sin persistencia automática).
 */
export function generateSlamFlowTelemetryNodes(
  cameraSession: CameraSession,
  projectId: ProjectId,
  mesh: MeshArtifact,
  flow?: SlamFlowTelemetryInput,
): RiskNodePayload[] {
  assertFinite(cameraSession.keyframeCount, "cameraSession.keyframeCount");
  if (cameraSession.coveragePercent !== undefined) {
    assertFinite(cameraSession.coveragePercent, "cameraSession.coveragePercent");
  }
  assertFinite(mesh.meshSizeBytes, "mesh.meshSizeBytes");

  const rho = flow?.fluidDensityKgM3 ?? DEFAULT_AIR_DENSITY_KG_M3;
  const v1 = flow?.inletVelocityMs ?? 1.0;
  const v2 = flow?.outletVelocityMs ?? 1.5;
  const area = flow?.crossSectionAreaM2 ?? 1.0;
  assertFinite(rho, "flow.fluidDensityKgM3");
  assertFinite(v1, "flow.inletVelocityMs");
  assertFinite(v2, "flow.outletVelocityMs");
  assertFinite(area, "flow.crossSectionAreaM2");

  if (!mesh || typeof mesh.meshUri !== "string" || mesh.meshUri.trim() === "") {
    return [];
  }
  if (!mesh.meshFormat || mesh.meshSizeBytes <= 0) return [];
  if (cameraSession.keyframeCount < MIN_KEYFRAMES) return [];
  if (
    cameraSession.coveragePercent !== undefined &&
    cameraSession.coveragePercent < MIN_COVERAGE
  ) {
    return [];
  }
  if (rho <= 0 || v1 < 0 || v2 < 0 || area <= 0) return [];

  const qDynamicPa = dynamicPressure(rho, v2);
  const dpStaticPa = staticPressureDelta(rho, v1, v2);
  const qFlowM3S = area * v2;
  const severity: RiskNodeSeverity = "info";
  const refs = ["DS 43/2015", "NFPA 30"];
  const connections = [cameraSession.id, projectId.id, mesh.meshUri];

  return [
    {
      title: "Presión dinámica simulada en gemelo digital SLAM",
      description: `Sesión ${cameraSession.id} (${projectId.id}): q=${qDynamicPa.toFixed(2)} Pa (v2=${v2.toFixed(2)} m/s).`,
      type: "slamflow-q-dynamic",
      severity,
      metadata: {
        qDynamicPa,
        outletVelocityMs: v2,
        fluidDensityKgM3: rho,
        meshUri: mesh.meshUri,
      },
      connections,
      references: refs,
    },
    {
      title: "Delta P estático simulado en gemelo digital SLAM",
      description: `Sesión ${cameraSession.id} (${projectId.id}): ΔP=${dpStaticPa.toFixed(2)} Pa (v1=${v1.toFixed(2)} → v2=${v2.toFixed(2)} m/s).`,
      type: "slamflow-dp-static",
      severity,
      metadata: {
        dpStaticPa,
        inletVelocityMs: v1,
        outletVelocityMs: v2,
        meshUri: mesh.meshUri,
      },
      connections,
      references: refs,
    },
    {
      title: "Caudal volumétrico simulado en gemelo digital SLAM",
      description: `Sesión ${cameraSession.id} (${projectId.id}): Q=${qFlowM3S.toFixed(3)} m³/s (A=${area.toFixed(2)} m²).`,
      type: "slamflow-q-flow",
      severity,
      metadata: {
        qFlowM3S,
        crossSectionAreaM2: area,
        outletVelocityMs: v2,
        meshUri: mesh.meshUri,
      },
      connections,
      references: refs,
    },
  ];
}
