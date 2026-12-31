import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  BERNOULLI_TYPE_TO_NODE_TYPE,
  materializeNode,
  dematerializeNode,
  bernoulliTypeToCanonicalNodeType,
  resolveCanonicalKind,
  canonicalNodePath,
  parseCanonicalNodePath,
  materializeBatch,
  validateMaterializeInput,
  type MaterializeInput,
} from './materializer.js';
import { ALL_FAMILY_NODES } from '../families/index.js';
import type { RiskNodePayload } from '../types.js';

const NOW = new Date('2026-05-12T12:00:00Z');

function samplePayload(over: Partial<RiskNodePayload> = {}): RiskNodePayload {
  return {
    title: 'Andamio con uplift',
    description: 'Carga viento 38 km/h supera umbral 30 km/h.',
    type: 'scaffold-uplift',
    severity: 'high',
    metadata: { windSpeedKmh: 38, threshold: 30 },
    connections: ['proj-1', 'sensor-NE'],
    references: ['NCh 997', 'OSHA 1926.451'],
    ...over,
  };
}

describe('bernoulliTypeToCanonicalNodeType', () => {
  it('mapea scaffold-uplift → Riesgo', () => {
    expect(bernoulliTypeToCanonicalNodeType('scaffold-uplift')).toBe('Riesgo');
  });
  it('mapea safety-learning → Lección Aprendida', () => {
    expect(bernoulliTypeToCanonicalNodeType('safety-learning')).toBe('Lección Aprendida');
  });
  it('default = Riesgo para tipos desconocidos', () => {
    expect(bernoulliTypeToCanonicalNodeType('unknown-gen-xyz')).toBe('Riesgo');
  });

  // PR 1A-1 — los 11 tipos del allowlist que faltaban en el mapa y caían al
  // fallback 'Riesgo'. Medido con SUPPORTED_RISK_NODE_TYPES (31) vs el mapa (20).
  it('los 11 tipos del allowlist que faltaban no caen al fallback Riesgo', () => {
    expect(bernoulliTypeToCanonicalNodeType('epp_inspection')).toBe('Inspección');
    expect(bernoulliTypeToCanonicalNodeType('horometro-reading')).toBe('Activo');
    expect(bernoulliTypeToCanonicalNodeType('maintenance-threshold-reached')).toBe('Hallazgo');
    expect(bernoulliTypeToCanonicalNodeType('maintenance-task-created')).toBe('Tarea');
    expect(bernoulliTypeToCanonicalNodeType('maintenance-task-completed')).toBe('Tarea');
    expect(bernoulliTypeToCanonicalNodeType('investigation-opened')).toBe('Incidente');
    expect(bernoulliTypeToCanonicalNodeType('root-cause-identified')).toBe('Hallazgo');
    expect(bernoulliTypeToCanonicalNodeType('lesson-published')).toBe('Lección Aprendida');
    expect(bernoulliTypeToCanonicalNodeType('microtraining-assigned')).toBe('Capacitación');
    expect(bernoulliTypeToCanonicalNodeType('microtraining-completed')).toBe('Capacitación');
    expect(bernoulliTypeToCanonicalNodeType('incident-investigation-closed')).toBe('Incidente');
  });
  it('mapea incident-reported → Incidente (paridad NodeType.INCIDENT, D2 slice 2)', () => {
    expect(bernoulliTypeToCanonicalNodeType('incident-reported')).toBe('Incidente');
  });
  it('mapea tipos climáticos (CLIMATE_RISK, venturi-warning, windload-warning) → Riesgo', () => {
    expect(bernoulliTypeToCanonicalNodeType('CLIMATE_RISK')).toBe('Riesgo');
    expect(bernoulliTypeToCanonicalNodeType('venturi-warning')).toBe('Riesgo');
    expect(bernoulliTypeToCanonicalNodeType('windload-warning')).toBe('Riesgo');
  });
});

describe('materializeNode', () => {
  it('preserva título, descripción y conexiones', () => {
    const node = materializeNode({
      zkNodeId: 'zk-abc',
      payload: samplePayload(),
      projectId: 'proj-1',
      tenantId: 'tenant-A',
      now: NOW,
    });
    expect(node.title).toBe('Andamio con uplift');
    expect(node.connections).toEqual(['proj-1', 'sensor-NE']);
    expect(node.type).toBe('Riesgo');
  });

  it('preserva severity en doc + tag sev:*', () => {
    const node = materializeNode({
      zkNodeId: 'zk-abc',
      payload: samplePayload(),
      projectId: 'proj-1',
      now: NOW,
    });
    expect(node.severity).toBe('high');
    expect(node.tags).toContain('sev:high');
  });

  it('inyecta tags extra + dedupe', () => {
    const node = materializeNode({
      zkNodeId: 'zk-abc',
      payload: samplePayload(),
      projectId: 'proj-1',
      extraTags: ['bernoulli', 'auto', 'materialized'],
      now: NOW,
    });
    expect(node.tags.filter((t) => t === 'materialized')).toHaveLength(1);
    expect(node.tags).toContain('bernoulli');
  });

  it('metadata.references y sourceType se inyectan', () => {
    const node = materializeNode({
      zkNodeId: 'zk-abc',
      payload: samplePayload(),
      projectId: 'proj-1',
      now: NOW,
    });
    expect(node.metadata.references).toEqual(['NCh 997', 'OSHA 1926.451']);
    expect(node.metadata.sourceType).toBe('scaffold-uplift');
  });

  it('createdAt / updatedAt: usa override si llega, sino now', () => {
    const node = materializeNode({
      zkNodeId: 'zk-x',
      payload: samplePayload(),
      projectId: 'p',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-02-01T00:00:00Z',
      now: NOW,
    });
    expect(node.createdAt).toBe('2026-01-01T00:00:00Z');
    expect(node.updatedAt).toBe('2026-02-01T00:00:00Z');
    expect(node.materializedAt).toBe(NOW.toISOString());
  });

  it('connections se copia (no aliasing)', () => {
    const payload = samplePayload();
    const node = materializeNode({
      zkNodeId: 'zk',
      payload,
      projectId: 'p',
      now: NOW,
    });
    payload.connections.push('extra');
    expect(node.connections).not.toContain('extra');
  });

  it('materializa tipos climáticos (CLIMATE_RISK, venturi-warning, windload-warning)', () => {
    for (const climateType of ['CLIMATE_RISK', 'venturi-warning', 'windload-warning'] as const) {
      const node = materializeNode({
        zkNodeId: `zk-${climateType}`,
        payload: samplePayload({ type: climateType }),
        projectId: 'proj-1',
        tenantId: 'tenant-A',
        now: NOW,
      });
      expect(node.type).toBe('Riesgo');
      expect(node.sourceGeneratorType).toBe(climateType);
      expect(node.metadata.sourceType).toBe(climateType);
    }
  });

  it('rechaza title vacío antes de producir un CanonicalNode', () => {
    expect(() => materializeNode({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ title: '' }),
      projectId: 'proj-1',
      now: NOW,
    })).toThrow('invalid_payload');
  });

  it('rechaza type/severity desconocidos, metadata no finita y arrays inválidos', () => {
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ type: 'future-type' as RiskNodePayload['type'] }),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'invalid_type' });
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ severity: 'urgent' as RiskNodePayload['severity'] }),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'invalid_severity' });
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ metadata: { score: Number.NaN } }),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'invalid_metadata' });
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ connections: ['ok', null] as unknown as string[] }),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'invalid_connections' });
  });

  it('rechaza IDs vacíos y tenantId whitespace', () => {
    expect(validateMaterializeInput({
      zkNodeId: ' ',
      payload: samplePayload(),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'missing_zkNodeId' });
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload(),
      projectId: 'proj-1',
      tenantId: '  ',
    })).toMatchObject({ code: 'invalid_tenantId' });
  });

  it('rechaza límites de title/description, arrays y metadata', () => {
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ title: 'x'.repeat(257) }),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'title_too_long' });
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ description: 'x'.repeat(4097) }),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'description_too_long' });
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ connections: Array.from({ length: 201 }, (_, i) => `node-${i}`) }),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'connections_too_many' });
    expect(validateMaterializeInput({
      zkNodeId: 'zk-invalid',
      payload: samplePayload({ metadata: { summary: 'x'.repeat(4097) } }),
      projectId: 'proj-1',
    } as MaterializeInput)).toMatchObject({ code: 'metadata_value_too_long' });
  });
});

describe('dematerializeNode (inversa)', () => {
  it('round-trip preserva título y conexiones', () => {
    const original = samplePayload();
    const canonical = materializeNode({
      zkNodeId: 'zk-1',
      payload: original,
      projectId: 'p',
      now: NOW,
    });
    const back = dematerializeNode(canonical);
    expect(back.title).toBe(original.title);
    expect(back.type).toBe(original.type);
    expect(back.connections).toEqual(original.connections);
    expect(back.references).toEqual(original.references);
  });

  it('default a safety-learning si no hay sourceType en metadata', () => {
    const back = dematerializeNode({
      id: 'x',
      type: 'Riesgo',
      title: 'T',
      description: 'D',
      tags: [],
      metadata: {}, // sin sourceType
      connections: [],
      graphLayer: 'event',
      createdAt: '',
      updatedAt: '',
      materializedAt: '',
      materializedFromZkNodeId: '',
    });
    expect(back.type).toBe('safety-learning');
  });
});

describe('canonicalNodePath / parseCanonicalNodePath', () => {
  it('crea path con tenant', () => {
    expect(
      canonicalNodePath({ tenantId: 'tA', projectId: 'p1', zkNodeId: 'zk-1' }),
    ).toBe('nodes/tA_p1_zk-1');
  });

  it('crea path sin tenant', () => {
    expect(canonicalNodePath({ projectId: 'p1', zkNodeId: 'zk-1' })).toBe('nodes/p1_zk-1');
  });

  it('parse round-trip con tenant', () => {
    const p = canonicalNodePath({ tenantId: 'tA', projectId: 'p1', zkNodeId: 'zk-1' });
    expect(parseCanonicalNodePath(p)).toEqual({
      tenantId: 'tA',
      projectId: 'p1',
      zkNodeId: 'zk-1',
    });
  });

  it('parse round-trip sin tenant', () => {
    const p = canonicalNodePath({ projectId: 'p1', zkNodeId: 'zk-1' });
    expect(parseCanonicalNodePath(p)).toEqual({ projectId: 'p1', zkNodeId: 'zk-1' });
  });

  it('parse non-nodes path → null', () => {
    expect(parseCanonicalNodePath('users/abc')).toBeNull();
  });

  it('escapa delimitadores y evita colisiones entre scopes', () => {
    const first = canonicalNodePath({ tenantId: 'a_b', projectId: 'c', zkNodeId: 'd' });
    const second = canonicalNodePath({ tenantId: 'a', projectId: 'b_c', zkNodeId: 'd' });
    expect(first).not.toBe(second);
    expect(parseCanonicalNodePath(first)).toEqual({
      tenantId: 'a_b',
      projectId: 'c',
      zkNodeId: 'd',
    });
    expect(parseCanonicalNodePath(canonicalNodePath({
      tenantId: 'tenant/x',
      projectId: 'project_y',
      zkNodeId: 'node/z',
    }))).toEqual({
      tenantId: 'tenant/x',
      projectId: 'project_y',
      zkNodeId: 'node/z',
    });
  });
});

describe('materializeBatch', () => {
  it('procesa inputs válidos y reporta skipped por payload inválido', () => {
    const inputs: MaterializeInput[] = [
      {
        zkNodeId: 'zk-1',
        payload: samplePayload(),
        projectId: 'p1',
        now: NOW,
      },
      {
        zkNodeId: 'zk-2',
        payload: samplePayload({ title: '' }),
        projectId: 'p1',
        now: NOW,
      },
      {
        zkNodeId: 'zk-3',
        payload: samplePayload(),
        projectId: '',
        now: NOW,
      },
    ];
    const r = materializeBatch({ inputs });
    expect(r.upserts).toHaveLength(1);
    expect(r.skipped).toHaveLength(2);
    expect(r.skipped.find((s) => s.zkNodeId === 'zk-2')?.reason).toBe('invalid_payload');
    expect(r.skipped.find((s) => s.zkNodeId === 'zk-3')?.reason).toBe('missing_projectId');
  });

  it('produce paths consistentes', () => {
    const r = materializeBatch({
      inputs: [
        {
          zkNodeId: 'zk-1',
          payload: samplePayload(),
          projectId: 'p1',
          tenantId: 'tA',
          now: NOW,
        },
      ],
    });
    expect(r.upserts[0].path).toBe('nodes/tA_p1_zk-1');
    expect(r.upserts[0].data.tenantId).toBe('tA');
  });

  it('usa el mismo validador y reporta tipos/metadata inválidos sin escribir', () => {
    const r = materializeBatch({
      inputs: [
        {
          zkNodeId: 'zk-unknown',
          payload: samplePayload({ type: 'future-type' as RiskNodePayload['type'] }),
          projectId: 'p1',
          now: NOW,
        },
        {
          zkNodeId: 'zk-nan',
          payload: samplePayload({ metadata: { score: Number.POSITIVE_INFINITY } }),
          projectId: 'p1',
          now: NOW,
        },
      ],
    });
    expect(r.upserts).toHaveLength(0);
    expect(r.skipped).toEqual([
      { zkNodeId: 'zk-unknown', reason: 'invalid_type' },
      { zkNodeId: 'zk-nan', reason: 'invalid_metadata' },
    ]);
  });
});

describe('PR 1A-2 — canonicalKind y flowStage', () => {
  it('canonicalKind se calcula y NO pisa sourceType ni el round-trip', () => {
    const node = materializeNode({
      zkNodeId: 'zk-canon-1',
      payload: samplePayload({ type: 'incident-reported' }),
      projectId: 'proj-1',
      tenantId: 'tenant-A',
      now: NOW,
    });
    expect(node.metadata.canonicalKind).toBe('incident-reported');
    expect(node.metadata.sourceType).toBe('incident-reported');
    const back = dematerializeNode(node);
    expect(back.type).toBe('incident-reported');
  });

  it('canonicalKind resuelve los 2 alias homologados', () => {
    expect(resolveCanonicalKind('investigation-opened')).toBe('incident-investigation-opened');
    expect(resolveCanonicalKind('lesson-published')).toBe('lessons-learned-published');
    expect(resolveCanonicalKind('incident-reported')).toBe('incident-reported');
  });

  it('no confunde claves de Object.prototype con un id del catálogo', () => {
    expect(resolveCanonicalKind('toString')).toBe('toString');
    expect(resolveCanonicalKind('constructor')).toBe('constructor');
  });

  it('flowStage preserva la etapa EPP sin ensuciar canonicalKind (caso testigo)', () => {
    // Las 7 etapas EPP viajan con payload.type='safety-learning' y la etapa real
    // en metadata.sourceType. Antes esa etapa se perdia (sourceType se sobrescribia).
    const node = materializeNode({
      zkNodeId: 'zk-epp-1',
      payload: samplePayload({
        type: 'safety-learning',
        metadata: { sourceType: 'epp-inspection-event', inspectionId: 'insp-1' },
      }),
      projectId: 'proj-1',
      tenantId: 'tenant-A',
      now: NOW,
    });
    expect(node.metadata.canonicalKind).toBe('safety-learning');
    expect(node.metadata.flowStage).toBe('epp-inspection-event');
    expect(node.metadata.sourceType).toBe('safety-learning');
    // y el round-trip sigue intacto
    expect(dematerializeNode(node).type).toBe('safety-learning');
  });

  it('flowStage NO se escribe cuando coincide con payload.type', () => {
    const node = materializeNode({
      zkNodeId: 'zk-canon-2',
      payload: samplePayload({ type: 'incident-reported' }),
      projectId: 'proj-1',
      tenantId: 'tenant-A',
      now: NOW,
    });
    expect(node.metadata.flowStage).toBeUndefined();
    expect(Object.hasOwn(node.metadata, 'flowStage')).toBe(false);
  });
});

describe('PR F7-1+ — los 31 tipos emitidos en BERNOULLI_TYPE_TO_NODE_TYPE', () => {
  // `string` porque las 7 etapas EPP y los 4 canónicos de F7-3+ ya existen en
  // `ACCEPTED_NODE_TYPE_IDS` (runtime), aunque todavía no están en la unión TS
  // `RiskNodeType` (`types.ts` queda fuera de alcance de F7-1+; se amplía en 7-B y F7-3+).
  const EXPECTED_31: ReadonlyArray<readonly [string, string]> = [
    // Bloque 1 — 12 emitidos de F3-4..F4-11
    ['brigade-resource-expired', 'Emergencia'],
    ['lone-worker-escalated', 'Emergencia'],
    ['compliance-category-status', 'Auditoría'],
    ['operational-change-declared', 'Control'],
    ['ergonomics-assessment', 'Ergonomía'],
    ['weekly-digest-snapshot', 'Informe'],
    ['circadian-alertness-assessment', 'Medicina'],
    ['bowtie-analysis', 'Riesgo'],
    ['bbs-observation', 'Patrón de Comportamiento'],
    ['ai-quality-audit', 'Auditoría'],
    ['annual-sgi-review', 'Auditoría'],
    ['audit-chain-verified', 'Auditoría'],
    // Bloque 2 — 7 etapas EPP (7-B)
    ['epp-inspection-event', 'Inspección'],
    ['epp-item-failed', 'Hallazgo'],
    ['inventory-adjusted', 'EPP'],
    ['inventory-below-threshold', 'Hallazgo'],
    ['purchase-order-suggested', 'Tarea'],
    ['purchase-order-signed', 'Documento'],
    ['purchase-order-pdf-generated', 'Documento'],
    // Bloque 3 — 5 climáticos canónicos (F6-2)
    ['lightning-strike-proximate', 'Riesgo'],
    ['cold-snap-window', 'Riesgo'],
    ['heat-wave-window', 'Riesgo'],
    ['snowfall-event', 'Riesgo'],
    ['fog-low-visibility', 'Riesgo'],
    // Bloque 4 — 7 canónicos de F7-3+ (alias + fuera de producerHint)
    ['epp-inspection', 'Inspección'],
    ['climate-risk', 'Riesgo'],
    ['incident-investigation-opened', 'Incidente'],
    ['lessons-learned-published', 'Lección Aprendida'],
    ['epp-replacement-due', 'EPP'],
    ['man-down-confirmed', 'Emergencia'],
    ['permit-expired', 'Hallazgo'],
    // Alta de nodo (540 → 541) — control de ingenieria de la jerarquia
    ['engineering-control', 'Control'],
  ];

  it('mapea exactamente los 32 tipos nuevos (31 + engineering-control) y conserva las 4 claves legacy', () => {
    expect(EXPECTED_31).toHaveLength(32);
    for (const [id, expectedNodeType] of EXPECTED_31) {
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(expectedNodeType);
      const node = materializeNode({
        zkNodeId: `zk-f71-${id}`,
        payload: samplePayload({ type: id as RiskNodePayload['type'] }),
        projectId: 'proj-1',
        tenantId: 'tenant-A',
        now: NOW,
      });
      expect(node.type, id).toBe(expectedNodeType);
      expect(node.sourceGeneratorType, id).toBe(id);
    }

    // Conservación de las 4 claves legacy para documentos históricos
    expect(bernoulliTypeToCanonicalNodeType('epp_inspection')).toBe('Inspección');
    expect(bernoulliTypeToCanonicalNodeType('CLIMATE_RISK')).toBe('Riesgo');
    expect(bernoulliTypeToCanonicalNodeType('investigation-opened')).toBe('Incidente');
    expect(bernoulliTypeToCanonicalNodeType('lesson-published')).toBe('Lección Aprendida');
  });

  it('ningún tipo no-Riesgo de los 32 cae al fallback Riesgo y claves desconocidas/prototype devuelven Riesgo', () => {
    const nonRiskEntries = EXPECTED_31.filter(([, expected]) => expected !== 'Riesgo');
    expect(nonRiskEntries).toHaveLength(25);
    for (const [id, expectedNodeType] of nonRiskEntries) {
      expect(bernoulliTypeToCanonicalNodeType(id), id).not.toBe('Riesgo');
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(expectedNodeType);
    }
    expect(bernoulliTypeToCanonicalNodeType('unknown-gen-xyz')).toBe('Riesgo');
    expect(bernoulliTypeToCanonicalNodeType('toString')).toBe('Riesgo');
    expect(bernoulliTypeToCanonicalNodeType('constructor')).toBe('Riesgo');
  });

  it('guardrail: todo id emitido en producerHint (ALL_FAMILY_NODES) tiene entrada explícita en BERNOULLI_TYPE_TO_NODE_TYPE', () => {
    const hintSourceCache = new Map<string, string>();
    const emitted: string[] = [];
    const missing: string[] = [];

    for (const spec of ALL_FAMILY_NODES) {
      let src = hintSourceCache.get(spec.producerHint);
      if (src === undefined) {
        const absPath = path.resolve(process.cwd(), spec.producerHint);
        src = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf8') : '';
        hintSourceCache.set(spec.producerHint, src);
      }
      if (src.includes(`'${spec.id}'`) || src.includes(`"${spec.id}"`)) {
        emitted.push(spec.id);
        if (!Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, spec.id)) {
          missing.push(spec.id);
        }
      }
    }

    expect(emitted.length).toBeGreaterThanOrEqual(34);
    expect(missing).toEqual([]);
  });

  it('F6-6a: materializeNode stamps root graphLayer without breaking sourceType', () => {
    const climateNode = materializeNode({
      zkNodeId: 'zk-climate-1',
      projectId: 'p1',
      tenantId: 't1',
      payload: {
        title: 'Ola de calor',
        description: 'Temp >= 35C',
        type: 'heat-wave-window',
        severity: 'high',
        metadata: { tempC: 37 },
        connections: ['p1'],
        references: ['DS-594'],
      },
      now: NOW,
    });
    expect(climateNode.type).toBe('Riesgo');
    expect(climateNode.graphLayer).toBe('event');
    expect(climateNode.metadata.sourceType).toBe('heat-wave-window');
  });

  it('F8-1: OHS normativa trunks and articles materialize as Normativa on structural lane', () => {
    for (const id of ['norma-DS-594', 'norma-DS-594-Art-65']) {
      const node = materializeNode({
        zkNodeId: `zk-${id}`,
        projectId: 'p1',
        tenantId: 't1',
        payload: {
          title: `Titulo ${id}`,
          description: `Descripcion ${id}`,
          type: id as never,
          severity: 'info',
          metadata: { source: 'DS-594' },
          connections: ['p1'],
          references: ['DS-594'],
        },
        now: NOW,
      });
      expect(node.type).toBe('Normativa');
      expect(node.graphLayer).toBe('structural');
      expect(node.metadata.canonicalKind).toBe(id);
    }
  });

  it('F8-2: all 15 canonical *-alert and 8 climate/geotech types have explicit mappings (no fallback)', () => {
    const expected: Record<string, string> = {
      'hydrant-alert': 'Riesgo',
      'misting-alert': 'Control',
      'uplift-alert': 'Riesgo',
      'hvac-alert': 'Control',
      'gasleak-alert': 'Riesgo',
      'mineventuri-alert': 'Riesgo',
      'hazmatpipe-alert': 'Riesgo',
      'windload-alert': 'Riesgo',
      'respirator-alert': 'Hallazgo',
      'altitude-resp-alert': 'Hallazgo',
      'microwind-alert': 'Activo',
      'soilflow-alert': 'Riesgo',
      'slamflow-alert': 'Riesgo',
      'damflow-alert': 'Riesgo',
      'plumeflow-alert': 'Riesgo',
      'altitude-hypoxia-risk': 'Riesgo',
      'gas-dispersion-plume': 'Riesgo',
      'plume-zone-red': 'Emergencia',
      'plume-zone-orange': 'Emergencia',
      'plume-zone-yellow': 'Riesgo',
      'piezometer-anomaly': 'Hallazgo',
      'seepage-zone': 'Riesgo',
      'slope-instability': 'Riesgo',
    };
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
    }
  });

  it('F8-3: all 32 incident and 6 emergency protocol types have explicit mappings (no fallback)', () => {
    const expected: Record<string, string> = {
      'evacuation-triggered': 'Emergencia',
      'evacuation-completed': 'Emergencia',
      'shelter-in-place-triggered': 'Emergencia',
      'lockdown-triggered': 'Emergencia',
      'rescue-team-dispatched': 'Emergencia',
      'medevac-dispatched': 'Emergencia',
      'fire-event': 'Emergencia',
      'explosion-event': 'Emergencia',
      'gas-release-event': 'Emergencia',
      'safety-alert-broadcast': 'Emergencia',
      'stop-work-issued': 'Control',
      'stop-work-lifted': 'Control',
      'odor-anomaly-report': 'Hallazgo',
      'exposure-chronic-flag': 'Hallazgo',
      'sif-precursor': 'Hallazgo',
      'near-miss': 'Incidente',
      'first-aid-event': 'Incidente',
      'lost-time-injury': 'Incidente',
      'restricted-work-injury': 'Incidente',
      'medical-treatment-injury': 'Incidente',
      'fatality': 'Incidente',
      'property-damage': 'Incidente',
      'environmental-spill': 'Incidente',
      'electric-arc-event': 'Incidente',
      'fall-from-height': 'Incidente',
      'struck-by': 'Incidente',
      'caught-in-between': 'Incidente',
      'overexertion-event': 'Incidente',
      'exposure-acute': 'Incidente',
      'asphyxiation-risk-event': 'Incidente',
      'crush-event': 'Incidente',
      'cut-laceration': 'Incidente',
      'burn-thermal': 'Incidente',
      'burn-chemical': 'Incidente',
      'burn-electrical': 'Incidente',
      'noise-overexposure-event': 'Incidente',
      'vibration-overexposure-event': 'Incidente',
      'falling-objects': 'Incidente',
    };
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
    }
  });

  it('F8-4: all 15 permit/worker-auth and 2 stoppage types have explicit mappings (no fallback) and graphLayer=event', () => {
    const expected: Record<string, string> = {
      'permit-issued': 'Control',
      'permit-revoked': 'Hallazgo',
      'worker-hot-work-permit': 'Documento',
      'worker-hv-electrical-permit': 'Documento',
      'permit-trabajo-altura': 'Control',
      'permit-trabajo-caliente': 'Control',
      'permit-espacio-confinado': 'Control',
      'permit-electrico-bt': 'Control',
      'permit-electrico-mt-at': 'Control',
      'permit-izaje-critico': 'Control',
      'permit-excavacion': 'Control',
      'permit-buceo': 'Control',
      'permit-radiografia': 'Control',
      'permit-trabajo-nocturno': 'Control',
      'permit-aislamiento-loto': 'Control',
      'orden-paralizacion': 'Emergencia',
      'levantamiento-paralizacion': 'Control',
    };
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'medium',
          metadata: {},
          connections: [],
          references: ['DS-594'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(canonical.graphLayer, id).toBe('event');
    }
  });

  it('F8-5: all 11 SUSESO, predictiveAlerts, and safetyPosts types have explicit mappings (no fallback) and graphLayer=event', () => {
    const expected: Record<string, string> = {
      'diat': 'Documento',
      'diep': 'Documento',
      'denuncia-mutual': 'Documento',
      'comunicado-cphs': 'Documento',
      'ai-recommendation-stop-work': 'Control',
      'ai-recommendation-epp': 'EPP',
      'ai-recommendation-training': 'Capacitación',
      'ai-recommendation-route': 'Control',
      'ai-recommendation-control': 'Control',
      'ai-alert-triggered': 'Hallazgo',
      'ai-alert-escalated': 'Emergencia',
    };
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'medium',
          metadata: {},
          connections: [],
          references: ['Ley-16744'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(canonical.graphLayer, id).toBe('event');
    }
  });

  it('F8-6a: all 46 asset-* (structural), 2 beacon-ble-* (event), and check-list-pre-uso (event) map explicitly', () => {
    const assetIds = [
      'asset-grua-torre', 'asset-grua-movil', 'asset-grua-pluma', 'asset-grua-puente',
      'asset-andamio-tubular', 'asset-andamio-colgante', 'asset-andamio-multidireccional',
      'asset-plataforma-elevadora', 'asset-tijera', 'asset-brazo-articulado',
      'asset-hidrante', 'asset-bie', 'asset-rociador', 'asset-extintor',
      'asset-tanque-hazmat', 'asset-tanque-combustible', 'asset-tanque-glp',
      'asset-cilindro-gas', 'asset-bombona-soldadura',
      'asset-tuberia-proceso', 'asset-tuberia-incendio', 'asset-ducto-ventilacion',
      'asset-bomba-centrifuga', 'asset-compresor-aire', 'asset-generador',
      'asset-tablero-electrico-bt', 'asset-tablero-electrico-mt', 'asset-tablero-electrico-at',
      'asset-transformador', 'asset-ups', 'asset-banco-baterias',
      'asset-camion-tolva', 'asset-camion-cisterna', 'asset-camion-pluma',
      'asset-cargador-frontal', 'asset-bulldozer', 'asset-excavadora',
      'asset-perforadora', 'asset-jumbo', 'asset-lhd',
      'asset-soldadora-arc', 'asset-soldadora-mig', 'asset-soldadora-tig',
      'asset-radial', 'asset-taladro-percutor', 'asset-sierra-circular',
    ];
    for (const id of assetIds) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe('Activo');
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'low',
          metadata: {},
          connections: [],
          references: ['NCh-432'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe('Activo');
      expect(canonical.graphLayer, id).toBe('structural');
    }

    for (const id of ['beacon-ble-mandown', 'beacon-ble-geofence'] as const) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id,
          severity: 'low',
          metadata: {},
          connections: [],
          references: ['internal'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe('Activo');
      expect(canonical.graphLayer, id).toBe('event');
    }

    expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, 'check-list-pre-uso')).toBe(true);
    const preUse = materializeNode({
      zkNodeId: 'zk-preuse',
      payload: {
        title: 'Pre-uso',
        description: 'Checklist pre-uso',
        type: 'check-list-pre-uso',
        severity: 'low',
        metadata: {},
        connections: [],
        references: ['NCh-432'],
      },
      projectId: 'p1',
      now: NOW,
    });
    expect(preUse.type).toBe('Inspección');
    expect(preUse.graphLayer).toBe('event');
  });

  it('F8-6b: all 16 typed EPP items and 3 compliance/stockout signals map explicitly with graphLayer=event', () => {
    const expected: Record<string, string> = {
      'epp-helmet': 'EPP',
      'epp-harness': 'EPP',
      'epp-respirator-half': 'EPP',
      'epp-respirator-full': 'EPP',
      'epp-respirator-papr': 'EPP',
      'epp-eye-protection': 'EPP',
      'epp-hearing-double': 'EPP',
      'epp-hearing-single': 'EPP',
      'epp-gloves-cut-A': 'EPP',
      'epp-gloves-chemical': 'EPP',
      'epp-boots-dielectric': 'EPP',
      'epp-boots-steel': 'EPP',
      'epp-flame-retardant': 'EPP',
      'epp-arc-flash': 'EPP',
      'epp-hi-vis': 'EPP',
      'epp-fall-arrest': 'EPP',
      'epp-exposure-pairing': 'Control',
      'epp-fit-test': 'Inspección',
      'epp-stockout-warning': 'Hallazgo',
    };
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'low',
          metadata: {},
          connections: [],
          references: ['DS-594'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(canonical.graphLayer, id).toBe('event');
    }
  });

  it('F9-1: all 16 site-* materialize on structural lane and libro-obras-entry on event lane', () => {
    const expectedSite: Record<string, string> = {
      'site-faena': 'Proyecto',
      'site-zona': 'Activo',
      'site-frente-trabajo': 'Activo',
      'site-acceso': 'Activo',
      'site-bodega': 'Activo',
      'site-comedor': 'Activo',
      'site-banos': 'Activo',
      'site-enfermeria': 'Activo',
      'site-sala-mando': 'Activo',
      'site-helipuerto': 'Activo',
      'site-punto-encuentro': 'Zona de Seguridad',
      'site-via-evacuacion': 'Zona de Seguridad',
      'site-zona-segura': 'Zona de Seguridad',
      'site-zona-restringida': 'Activo',
      'site-zona-explosion-atex': 'Activo',
      'site-zona-confinada-declarada': 'Activo',
    };
    for (const [id, nodeType] of Object.entries(expectedSite)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'info',
          metadata: {},
          connections: [],
          references: ['DS-76'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(canonical.graphLayer, id).toBe('structural');
    }

    expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, 'libro-obras-entry')).toBe(true);
    const entryNode = materializeNode({
      zkNodeId: 'zk-libro-obras-entry',
      payload: {
        title: 'Asiento Libro de Obra SB-2026-000001',
        description: 'Registro de inspección',
        type: 'libro-obras-entry',
        severity: 'info',
        metadata: { folio: 'SB-2026-000001' },
        connections: [],
        references: ['DS-132'],
      },
      projectId: 'p1',
      now: NOW,
    });
    expect(entryNode.type).toBe('Documento');
    expect(entryNode.graphLayer).toBe('event');
  });

  it('F9-2: offline inspections, geofence policy and man-down types map explicitly on event lane', () => {
    const expected: Record<string, string> = {
      'inspection-pre-task': 'Inspección',
      'inspection-equipment': 'Inspección',
      'inspection-area': 'Inspección',
      'geofence-breach-entry': 'Riesgo',
      'geofence-breach-exit': 'Riesgo',
      'geofence-restricted-zone-violation': 'Emergencia',
      'man-down-event': 'Emergencia',
      'man-down-cancelled-by-user': 'Control',
    };
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'high',
          metadata: {},
          connections: [],
          references: ['DS-594'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(canonical.graphLayer, id).toBe('event');
    }
  });

  it('F9-3: all 33 sensorBus IoT/environmental/geohazard types map explicitly on event lane', () => {
    const expected: Record<string, string> = {
      'air-quality-pm10': 'Higiene',
      'air-quality-pm25': 'Higiene',
      'air-quality-co': 'Higiene',
      'air-quality-so2': 'Higiene',
      'air-quality-no2': 'Higiene',
      'air-quality-o3': 'Higiene',
      'noise-environmental': 'Higiene',
      'vibration-environmental': 'Higiene',
      'humidity-extreme': 'Riesgo',
      'pressure-anomaly-baro': 'Riesgo',
      'lel-proximity-warning': 'Emergencia',
      'soil-moisture-saturation': 'Riesgo',
      'frost-heave-zone': 'Riesgo',
      'icefall-zone': 'Riesgo',
      'rockfall-zone': 'Riesgo',
      'permafrost-thaw': 'Riesgo',
      'sinkhole-detected': 'Emergencia',
      'sensor-iot-co': 'Higiene',
      'sensor-iot-co2': 'Higiene',
      'sensor-iot-h2s': 'Higiene',
      'sensor-iot-o2': 'Higiene',
      'sensor-iot-pm25': 'Higiene',
      'sensor-iot-pm10': 'Higiene',
      'sensor-iot-noise': 'Higiene',
      'sensor-iot-vibration': 'Higiene',
      'sensor-iot-temperatura': 'Higiene',
      'sensor-iot-humedad': 'Higiene',
      'sensor-iot-uv': 'Higiene',
      'sensor-iot-radiacion': 'Higiene',
      'sensor-iot-lel': 'Emergencia',
      'sensor-iot-presion': 'Activo',
      'sensor-iot-flujo': 'Activo',
      'sensor-iot-piezometro': 'Activo',
    };
    expect(Object.keys(expected)).toHaveLength(33);
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Sensor ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'high',
          metadata: {},
          connections: [],
          references: ['DS-594'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(canonical.graphLayer, id).toBe('event');
    }
  });

  it('F9-4: vision, LLM audit-trail, MatrizIper and Training types map explicitly with proper graphLayer', () => {
    const expected: Record<string, { nodeType: string; layer: 'structural' | 'event' }> = {
      'epp-non-compliance-detected': { nodeType: 'Hallazgo', layer: 'event' },
      'vision-detection-epp-present': { nodeType: 'Control', layer: 'event' },
      'vision-detection-epp-missing': { nodeType: 'Hallazgo', layer: 'event' },
      'vision-detection-posture-bad': { nodeType: 'Ergonomía', layer: 'event' },
      'vision-detection-zone-intrusion': { nodeType: 'Emergencia', layer: 'event' },
      'vision-detection-fire': { nodeType: 'Emergencia', layer: 'event' },
      'vision-detection-smoke': { nodeType: 'Emergencia', layer: 'event' },
      'audit-trail-prompt': { nodeType: 'Auditoría', layer: 'event' },
      'audit-trail-response': { nodeType: 'Auditoría', layer: 'event' },
      'audit-trail-tool-call': { nodeType: 'Auditoría', layer: 'event' },
      'audit-trail-decision': { nodeType: 'Auditoría', layer: 'event' },
      'audit-trail-override-by-human': { nodeType: 'Control', layer: 'event' },
      'matriz-iper': { nodeType: 'Riesgo', layer: 'structural' },
      'iper-finding': { nodeType: 'Hallazgo', layer: 'event' },
      'iper-finding-closed': { nodeType: 'Control', layer: 'event' },
      'iper-corrective-action-overdue': { nodeType: 'Hallazgo', layer: 'event' },
      'training-induccion': { nodeType: 'Capacitación', layer: 'event' },
      'training-charla-5min': { nodeType: 'Capacitación', layer: 'event' },
      'training-evacuacion': { nodeType: 'Capacitación', layer: 'event' },
      'capacitacion-anual-plan': { nodeType: 'Capacitación', layer: 'event' },
      'capacitacion-evidencia': { nodeType: 'Documento', layer: 'event' },
      'capacitacion-evaluacion': { nodeType: 'Capacitación', layer: 'event' },
    };
    expect(Object.keys(expected)).toHaveLength(22);
    for (const [id, spec] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(spec.nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'medium',
          metadata: {},
          connections: [],
          references: ['ISO-45001'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(spec.nodeType);
      expect(canonical.graphLayer, id).toBe(spec.layer);
    }
  });

  it('F9-5: all 35 Workers, Audits, Orchestrator hazard and fatigue-alert types map explicitly', () => {
    const expected: Record<string, string> = {
      // Workers (13)
      'worker-profile': 'Trabajador',
      'cert-iperc': 'Capacitación',
      'cert-altura': 'Capacitación',
      'cert-confinado': 'Capacitación',
      'cert-rigger': 'Capacitación',
      'cert-grua': 'Capacitación',
      'cert-soldador': 'Capacitación',
      'manual-handling-load': 'Ergonomía',
      'worker-vacation-window': 'Asistencia',
      'worker-shift-pattern': 'Asistencia',
      'worker-overtime-alert': 'Riesgo',
      'subcontractor-credential': 'Contratista',
      'visitor-induction': 'Capacitación',
      // Audits (4)
      'audit-finding': 'Hallazgo',
      'audit-non-conformity': 'Hallazgo',
      'audit-observation': 'Auditoría',
      'auditoria-externa': 'Auditoría',
      // Orchestrator climate/geophysical (17)
      'seismic-event': 'Emergencia',
      'seismic-aftershock-window': 'Riesgo',
      'uv-extreme-window': 'Riesgo',
      'volcanic-ash-fallout': 'Emergencia',
      'tsunami-warning': 'Emergencia',
      'flood-watch': 'Riesgo',
      'wildfire-proximity': 'Emergencia',
      'hail-event': 'Riesgo',
      'river-flood-stage': 'Riesgo',
      'tide-extreme': 'Riesgo',
      'storm-surge': 'Emergencia',
      'dust-storm-event': 'Riesgo',
      'sandstorm-event': 'Riesgo',
      'avalanche-corridor': 'Riesgo',
      'lahar-corridor': 'Emergencia',
      'ozone-depletion-local': 'Riesgo',
      'glacier-retreat-marker': 'Impacto Ambiental',
      // Respirator fatigue (1)
      'fatigue-alert': 'Hallazgo',
    };
    expect(Object.keys(expected)).toHaveLength(35);
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-f95-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'medium',
          metadata: {},
          connections: [],
          references: ['DS-594'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(['structural', 'event']).toContain(canonical.graphLayer);
    }
  });

  it('F9-6: all 45 AI/Orchestrator, Bio, RAG, topographic wind and env-context types map explicitly', () => {
    const expected: Record<string, string> = {
      // Orchestrator AI/ML/Forecast/ModelOps (30)
      'ai-prediction-accident': 'Riesgo',
      'ai-prediction-equipment-failure': 'Riesgo',
      'ai-prediction-weather': 'Riesgo',
      'ai-prediction-fatigue': 'Riesgo',
      'ai-prediction-non-compliance': 'Hallazgo',
      'ai-alert-acknowledged': 'Hallazgo',
      'ai-alert-dismissed': 'Hallazgo',
      'ai-alert-false-positive-flag': 'Hallazgo',
      'orchestrator-call-weather': 'Informe',
      'orchestrator-call-seismic': 'Informe',
      'orchestrator-call-aqi': 'Informe',
      'gran-maestro-output-json': 'Informe',
      'embedding-document': 'Documento',
      'embedding-incident-narrative': 'Documento',
      'embedding-image': 'Documento',
      'cluster-similar-incidents': 'Patrón de Comportamiento',
      'cluster-similar-near-misses': 'Patrón de Comportamiento',
      'anomaly-detection-sensor': 'Hallazgo',
      'anomaly-detection-behavior': 'Patrón de Comportamiento',
      'anomaly-detection-shift': 'Patrón de Comportamiento',
      'forecast-accident-risk-7d': 'Riesgo',
      'forecast-fatigue-rolling-72h': 'Riesgo',
      'forecast-weather-coupled-risk': 'Riesgo',
      'forecast-seismic-aftershock': 'Riesgo',
      'model-drift-warning': 'Hallazgo',
      'model-retrain-event': 'Informe',
      'model-version-deployed': 'Informe',
      'feature-flag-experiment': 'Informe',
      'a-b-test-cohort': 'Informe',
      'a-b-test-result': 'Informe',
      // Bio occupational clearances/exams (10)
      'worker-medical-clearance': 'Medicina',
      'worker-altitude-clearance': 'Medicina',
      'worker-confined-space-clearance': 'Medicina',
      'exam-audiometria': 'Medicina',
      'exam-espirometria': 'Medicina',
      'exam-vista': 'Medicina',
      'exam-altura-geografica': 'Medicina',
      'exam-musculo-esqueletico': 'Medicina',
      'exam-psicosensometrico': 'Medicina',
      'biometric-anomaly': 'Hallazgo',
      // RAG provenance (3)
      'rag-citation': 'Documento',
      'rag-chunk-retrieved': 'Documento',
      'rag-context-augmented': 'Informe',
      // Topographic wind funnel (1)
      'wind-funnel-topographic': 'Riesgo',
      // Env context snapshot (1)
      'env-context-snapshot': 'Informe',
    };
    expect(Object.keys(expected)).toHaveLength(45);
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-f96-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'medium',
          metadata: {},
          connections: [],
          references: ['internal'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(['structural', 'event']).toContain(canonical.graphLayer);
    }
  });

  it('F9-7: all 55 Compliance/Workflow types map explicitly', () => {
    const expected: Record<string, string> = {
      'acta-cphs': 'Documento',
      'plan-evacuacion': 'Emergencia',
      'plan-emergencia': 'Emergencia',
      'plan-prevencion': 'Documento',
      'simulacro-evacuacion': 'Emergencia',
      'simulacro-incendio': 'Emergencia',
      'simulacro-rescate-confinado': 'Emergencia',
      'simulacro-derrame-quimico': 'Emergencia',
      'simulacro-medevac': 'Emergencia',
      'matriz-aspectos-ambientales': 'Impacto Ambiental',
      'matriz-legal-aplicable': 'Normativa',
      'procedimiento-trabajo-seguro': 'Documento',
      'instructivo-tarea': 'Documento',
      'estandar-operacional': 'Documento',
      'check-list-cinco-pasos': 'Inspección',
      'ats-analisis-trabajo-seguro': 'Inspección',
      'certificacion-iso-45001': 'Normativa',
      'certificacion-ohsas-18001': 'Normativa',
      'mutual-rate-cotizacion': 'Informe',
      'investigacion-causa-raiz': 'Incidente',
      'plan-accion-correctivo': 'Tarea',
      'plan-accion-preventivo': 'Tarea',
      'verificacion-eficacia-accion': 'Auditoría',
      'reglamento-interno': 'Documento',
      'mof-manual-organizacion-funciones': 'Documento',
      'organigrama-prevencion': 'Documento',
      'comite-paritario-acta': 'Documento',
      'comite-paritario-eleccion': 'Documento',
      'comite-paritario-capacitacion': 'Capacitación',
      'derecho-saber': 'Capacitación',
      'derecho-saber-recibido': 'Capacitación',
      'odi-obligacion-informar': 'Capacitación',
      'kpi-tasa-frecuencia': 'Informe',
      'kpi-tasa-gravedad': 'Informe',
      'kpi-tasa-accidentabilidad': 'Informe',
      'kpi-cumplimiento-ipercs': 'Informe',
      'kpi-cumplimiento-charlas': 'Informe',
      'kpi-cumplimiento-inspecciones': 'Informe',
      'reporte-mensual-cphs': 'Informe',
      'reporte-mensual-mutual': 'Informe',
      'reporte-anual-superintendencia': 'Informe',
      'multa-recibida': 'Hallazgo',
      'fiscalizacion-dt': 'Auditoría',
      'fiscalizacion-seremi': 'Auditoría',
      'fiscalizacion-sernageomin': 'Auditoría',
      'observacion-seremi': 'Hallazgo',
      'cierre-faena': 'Proyecto',
      'apertura-faena': 'Proyecto',
      'aviso-faena-dt': 'Documento',
      'aviso-faena-seremi': 'Documento',
      'contrato-trabajador': 'Documento',
      'finiquito-trabajador': 'Documento',
      'historial-medico-pre-ocupacional': 'Medicina',
      'historial-medico-ocupacional': 'Medicina',
      'historial-medico-egreso': 'Medicina',
    };
    expect(Object.keys(expected)).toHaveLength(55);
    for (const [id, nodeType] of Object.entries(expected)) {
      expect(Object.hasOwn(BERNOULLI_TYPE_TO_NODE_TYPE, id), id).toBe(true);
      expect(bernoulliTypeToCanonicalNodeType(id), id).toBe(nodeType);
      const canonical = materializeNode({
        zkNodeId: `zk-f97-${id}`,
        payload: {
          title: `Test ${id}`,
          description: `Desc ${id}`,
          type: id as MaterializeInput['payload']['type'],
          severity: 'medium',
          metadata: {},
          connections: [],
          references: ['DS 44/2024'],
        },
        projectId: 'p1',
        now: NOW,
      });
      expect(canonical.type, id).toBe(nodeType);
      expect(['structural', 'event']).toContain(canonical.graphLayer);
    }
  });
});
