import { describe, it, expect } from 'vitest';
import {
  assessClimateRisk,
  buildCanonicalClimateAssessments,
  buildClimateRiskNodes,
  buildWindFunnelTopographicNode,
  generateVenturiRiskNode,
  generateWindloadRiskNode,
  type ClimateForecastDay,
} from './climateRiskCoupling';
import type { RiskNodeType } from './types';
import { VALID_ZK_NODE_TYPES } from '../../server/routes/zettelkastenNodeTypes';

const CANONICAL_CLIMATE_NODE_TYPES = [
  'climate-risk',
  'CLIMATE_RISK',
  'venturi-warning',
  'windload-warning',
  'heat-wave-window',
  'cold-snap-window',
  'fog-low-visibility',
  'snowfall-event',
  'lightning-strike-proximate',
] as const satisfies readonly RiskNodeType[];

describe('assessClimateRisk', () => {
  it('1) rainy + outdoor + electrical work => slippery-surface + electrical-hazard', () => {
    const forecast: ClimateForecastDay = {
      date: new Date('2026-04-25T00:00:00.000Z'),
      conditionCode: 'rainy',
      temperatureC: 15,
      precipMm: 25,
    };
    const factors = assessClimateRisk(forecast, {
      outdoor: true,
      workTypes: ['altura', 'electrico'],
    });
    expect(factors).toContain('slippery-surface');
    expect(factors).toContain('electrical-hazard');
  });

  it('2) extreme-heat 38C outdoor => heat-stress', () => {
    const factors = assessClimateRisk(
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'extreme-heat',
        temperatureC: 38,
      },
      { outdoor: true, workTypes: [] },
    );
    expect(factors).toContain('heat-stress');
  });

  it('3) sunny benign weather => no risk factors', () => {
    const factors = assessClimateRisk(
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'sunny',
        temperatureC: 22,
      },
      { outdoor: true, workTypes: [] },
    );
    expect(factors).toEqual([]);
  });

  it('stormy => lightning-exposure + reduced-visibility', () => {
    const factors = assessClimateRisk(
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'stormy',
        temperatureC: 18,
      },
      { outdoor: true, workTypes: [] },
    );
    expect(factors).toContain('lightning-exposure');
    expect(factors).toContain('reduced-visibility');
  });

  it('cold-snap => hypothermia', () => {
    const factors = assessClimateRisk(
      {
        date: new Date('2026-07-15T00:00:00.000Z'),
        conditionCode: 'cold-snap',
        temperatureC: -2,
      },
      { outdoor: true, workTypes: [] },
    );
    expect(factors).toContain('hypothermia');
  });

  it('windy with high speeds => falling-objects', () => {
    const factors = assessClimateRisk(
      {
        date: new Date('2026-07-15T00:00:00.000Z'),
        conditionCode: 'windy',
        temperatureC: 16,
        windKmh: 70,
      },
      { outdoor: true, workTypes: ['altura'] },
    );
    expect(factors).toContain('falling-objects');
  });

  it('indoor projects skip outdoor-only hazards', () => {
    const factors = assessClimateRisk(
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'rainy',
        temperatureC: 15,
        precipMm: 30,
      },
      { outdoor: false, workTypes: [] },
    );
    expect(factors).not.toContain('slippery-surface');
  });
});

describe('buildClimateRiskNodes', () => {
  it('4) builds up to 6 assessments for 3 days × 2 outdoor projects', () => {
    const forecasts: ClimateForecastDay[] = [
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'rainy',
        temperatureC: 15,
        precipMm: 25,
      },
      {
        date: new Date('2026-04-26T00:00:00.000Z'),
        conditionCode: 'stormy',
        temperatureC: 16,
      },
      {
        date: new Date('2026-04-27T00:00:00.000Z'),
        conditionCode: 'extreme-heat',
        temperatureC: 36,
      },
    ];
    const projects = [
      { id: 'proj-A', workTypes: ['altura'], outdoor: true },
      { id: 'proj-B', workTypes: ['general'], outdoor: true },
    ];
    const out = buildClimateRiskNodes(forecasts, projects);
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThanOrEqual(6);
    for (const a of out) {
      expect([projects[0].id, projects[1].id]).toContain(a.projectId);
      expect(a.riskNodePayload.connections).toContain(a.projectId);
      expect(a.riskNodePayload.type).toBe('climate-risk');
      expect(a.riskNodePayload.title).toMatch(/Riesgo climático/);
    }
  });

  it('skips benign forecasts (no risk factors → no node)', () => {
    const forecasts: ClimateForecastDay[] = [
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'sunny',
        temperatureC: 22,
      },
    ];
    const out = buildClimateRiskNodes(forecasts, [
      { id: 'proj-A', workTypes: [], outdoor: true },
    ]);
    expect(out).toEqual([]);
  });

  it('generateVenturiRiskNode emits node when wind > 40 km/h on tunnel project', () => {
    const node = generateVenturiRiskNode(
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'windy',
        temperatureC: 14,
        windKmh: 70,
      },
      { id: 'proj-tunnel', workTypes: ['construcción de túnel'], outdoor: true },
    );
    expect(node).not.toBeNull();
    expect(node!.riskNodePayload.type).toBe('venturi-warning');
    expect(node!.riskNodePayload.title).toMatch(/Venturi/);
  });

  it('generateVenturiRiskNode returns null when project is not a tunnel/mine', () => {
    const node = generateVenturiRiskNode(
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'windy',
        temperatureC: 14,
        windKmh: 80,
      },
      { id: 'proj-x', workTypes: ['general'], outdoor: true },
    );
    expect(node).toBeNull();
  });

  it('generateWindloadRiskNode emits node when wind > 60 km/h with temp structures', () => {
    const node = generateWindloadRiskNode(
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'windy',
        temperatureC: 14,
        windKmh: 90,
      },
      { id: 'proj-y', workTypes: ['grúa torre', 'andamios'], outdoor: true },
    );
    expect(node).not.toBeNull();
    expect(node!.riskNodePayload.type).toBe('windload-warning');
    expect(node!.riskNodePayload.description).toMatch(/NCh 432/);
  });

  it('generateWindloadRiskNode returns null below 60 km/h trigger', () => {
    const node = generateWindloadRiskNode(
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'windy',
        temperatureC: 14,
        windKmh: 55,
      },
      { id: 'proj-y', workTypes: ['grúa torre'], outdoor: true },
    );
    expect(node).toBeNull();
  });

  it('buildClimateRiskNodes wires venturi + windload alongside CLIMATE_RISK', () => {
    const forecasts: ClimateForecastDay[] = [
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'windy',
        temperatureC: 14,
        windKmh: 90,
      },
    ];
    const projects = [
      { id: 'tunnel-A', workTypes: ['túnel ferroviario', 'altura'], outdoor: true },
      { id: 'crane-B', workTypes: ['grúa torre', 'altura'], outdoor: true },
    ];
    const out = buildClimateRiskNodes(forecasts, projects);
    const types = out.map((a) => a.riskNodePayload.type);
    expect(types).toContain('venturi-warning');
    expect(types).toContain('windload-warning');
  });

  it('riskNodePayload has Spanish recommendedControls', () => {
    const forecasts: ClimateForecastDay[] = [
      {
        date: new Date('2026-04-25T00:00:00.000Z'),
        conditionCode: 'rainy',
        temperatureC: 15,
        precipMm: 25,
      },
    ];
    const out = buildClimateRiskNodes(forecasts, [
      { id: 'proj-A', workTypes: ['electrico'], outdoor: true },
    ]);
    expect(out[0].recommendedControls.length).toBeGreaterThan(0);
    expect(out[0].recommendedControls.some(c => /[áéíóúñ]|piso|lluvia|EPP/i.test(c))).toBe(true);
  });

  it('canonical climate types are accepted by the ZK validator', () => {
    for (const type of CANONICAL_CLIMATE_NODE_TYPES) {
      expect(VALID_ZK_NODE_TYPES.has(type)).toBe(true);
    }
  });
});

describe('buildCanonicalClimateAssessments', () => {
  const project = { id: 'proj-canon', workTypes: ['altura', 'electrico'], outdoor: true };

  it('maps extreme-heat to heat-wave-window', () => {
    const legacy = buildClimateRiskNodes(
      [
        {
          date: new Date('2026-01-15T00:00:00.000Z'),
          conditionCode: 'extreme-heat',
          temperatureC: 37,
        },
      ],
      [project],
    );
    const canonical = buildCanonicalClimateAssessments(legacy, () => 'high');
    expect(canonical).toHaveLength(1);
    expect(canonical[0]!.riskNodePayload.type).toBe('heat-wave-window');
    expect(canonical[0]!.riskNodePayload.severity).toBe('high');
    expect(canonical[0]!.riskNodePayload.metadata.projectId).toBe('proj-canon');
    expect(canonical[0]!.riskNodePayload.metadata.temperatureC).toBe(37);
    expect(canonical[0]!.riskNodePayload.metadata.forecastDateISO).toBe(
      '2026-01-15T00:00:00.000Z',
    );
  });

  it('maps cold-snap to cold-snap-window', () => {
    const legacy = buildClimateRiskNodes(
      [
        {
          date: new Date('2026-07-15T00:00:00.000Z'),
          conditionCode: 'cold-snap',
          temperatureC: -3,
        },
      ],
      [project],
    );
    const canonical = buildCanonicalClimateAssessments(legacy);
    expect(canonical.map((c) => c.riskNodePayload.type)).toEqual(['cold-snap-window']);
  });

  it('maps rainy with reduced-visibility to fog-low-visibility', () => {
    const legacy = buildClimateRiskNodes(
      [
        {
          date: new Date('2026-06-10T00:00:00.000Z'),
          conditionCode: 'rainy',
          temperatureC: 12,
          precipMm: 25,
        },
      ],
      [project],
    );
    const canonical = buildCanonicalClimateAssessments(legacy);
    expect(canonical.map((c) => c.riskNodePayload.type)).toEqual(['fog-low-visibility']);
  });

  it('maps snow to include snowfall-event', () => {
    const legacy = buildClimateRiskNodes(
      [
        {
          date: new Date('2026-07-20T00:00:00.000Z'),
          conditionCode: 'snow',
          temperatureC: -1,
        },
      ],
      [project],
    );
    const canonical = buildCanonicalClimateAssessments(legacy);
    expect(canonical.map((c) => c.riskNodePayload.type)).toContain('snowfall-event');
  });

  it('maps stormy to include lightning-strike-proximate', () => {
    const legacy = buildClimateRiskNodes(
      [
        {
          date: new Date('2026-05-04T00:00:00.000Z'),
          conditionCode: 'stormy',
          temperatureC: 18,
          precipMm: 25,
        },
      ],
      [project],
    );
    const canonical = buildCanonicalClimateAssessments(legacy);
    expect(canonical.map((c) => c.riskNodePayload.type)).toContain(
      'lightning-strike-proximate',
    );
  });

  it('does not invent canonical types for slippery-surface, electrical-hazard, or falling-objects', () => {
    const legacy = buildClimateRiskNodes(
      [
        {
          date: new Date('2026-05-05T00:00:00.000Z'),
          conditionCode: 'rainy',
          temperatureC: 14,
          precipMm: 5,
        },
        {
          date: new Date('2026-05-06T00:00:00.000Z'),
          conditionCode: 'windy',
          temperatureC: 15,
          windKmh: 70,
        },
      ],
      [{ id: 'proj-only-unmapped', workTypes: ['altura', 'electrico'], outdoor: true }],
    );
    expect(buildCanonicalClimateAssessments(legacy)).toEqual([]);
  });

  it('is deterministic across repeated calls', () => {
    const legacy = buildClimateRiskNodes(
      [
        {
          date: new Date('2026-05-04T00:00:00.000Z'),
          conditionCode: 'extreme-heat',
          temperatureC: 39,
        },
      ],
      [project],
    );
    const run1 = buildCanonicalClimateAssessments(legacy, () => 'high');
    const run2 = buildCanonicalClimateAssessments(legacy, () => 'high');
    expect(run1).toEqual(run2);
  });

  it('accepts both canonical climate-risk and legacy CLIMATE_RISK inputs', () => {
    const generated = buildClimateRiskNodes(
      [
        {
          date: new Date('2026-05-04T00:00:00.000Z'),
          conditionCode: 'extreme-heat',
          temperatureC: 39,
        },
      ],
      [project],
    );
    const legacyShape = generated.map((a) => ({
      ...a,
      riskNodePayload: {
        ...a.riskNodePayload,
        type: 'CLIMATE_RISK' as const,
      },
    }));
    const fromCanonical = buildCanonicalClimateAssessments(generated, () => 'high');
    const fromLegacy = buildCanonicalClimateAssessments(legacyShape, () => 'high');
    expect(fromCanonical.map((c) => c.riskNodePayload.type)).toEqual(['heat-wave-window']);
    expect(fromLegacy).toEqual(fromCanonical);
  });
});

describe('buildWindFunnelTopographicNode (PR F9-6)', () => {
  it('returns null for blank projectId, invalid inputs, or wind below Venturi trigger', () => {
    expect(
      buildWindFunnelTopographicNode({
        projectId: '   ',
        ambientWindKmh: 45,
        funnelAmplificationFactor: 1.7,
      }),
    ).toBeNull();
    expect(
      buildWindFunnelTopographicNode({
        projectId: 'p1',
        ambientWindKmh: Number.NaN,
        funnelAmplificationFactor: 1.7,
      }),
    ).toBeNull();
    expect(
      buildWindFunnelTopographicNode({
        projectId: 'p1',
        ambientWindKmh: 25,
        funnelAmplificationFactor: 1.4,
      }),
    ).toBeNull();
  });

  it('builds a wind-funnel-topographic payload when amplified wind crosses thresholds', () => {
    const high = buildWindFunnelTopographicNode({
      projectId: 'p-funnel-1',
      ambientWindKmh: 40,
      funnelAmplificationFactor: 1.7,
      workTypes: ['tunel'],
    });
    expect(high).not.toBeNull();
    expect(high?.type).toBe('wind-funnel-topographic');
    expect(high?.severity).toBe('high');
    expect(high?.connections).toEqual(['p-funnel-1']);
    expect(high?.references).toEqual(['NCh-432']);
    expect(high?.metadata.effectiveWindKmh).toBeCloseTo(68, 4);
    expect(Number(high?.metadata.dynamicPressurePa)).toBeGreaterThanOrEqual(200);

    const critical = buildWindFunnelTopographicNode({
      projectId: 'p-funnel-1',
      ambientWindKmh: 45,
      funnelAmplificationFactor: 1.7,
    });
    expect(critical?.severity).toBe('critical');
  });
});
