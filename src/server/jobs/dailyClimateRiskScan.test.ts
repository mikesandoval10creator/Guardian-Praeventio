// SPDX-License-Identifier: MIT
//
// Sprint 25 Bucket TT — Tests for runDailyClimateRiskScan.
//
// Pure DI fakes — no Firestore, no Open-Meteo, no FCM. The function under
// test is the orchestrator; the climateRiskCoupling pure module is exercised
// via its own test file. Here we verify the CHAIN: skip rules, persistence
// invocation, FCM gating, error containment, audit always logs.

import { describe, it, expect, vi } from 'vitest';
import {
  runDailyClimateRiskScan,
  type ClimateRiskScanDeps,
  type DailyScanProject,
} from './dailyClimateRiskScan';
import type {
  ClimateForecastDay,
  ClimateRiskAssessment,
} from '../../services/zettelkasten/climateRiskCoupling';
import { nodeIdFor } from '../../services/zettelkasten/persistence/writeNode';
import type { RiskNodePayload } from '../../services/zettelkasten/types';

const FIXED_NOW = Date.UTC(2026, 4, 4, 8, 0, 0);

function dayUTC(daysFromToday: number): Date {
  return new Date(FIXED_NOW + daysFromToday * 24 * 3_600_000);
}

function makeProject(overrides: Partial<DailyScanProject> = {}): DailyScanProject {
  return {
    id: 'p1',
    tenantId: 't1',
    name: 'Faena Norte',
    geo: { lat: -33.45, lng: -70.66 },
    outdoor: true,
    workTypes: ['altura', 'andamio'],
    supervisorUids: ['sup1', 'sup2'],
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ClimateRiskScanDeps> = {}): ClimateRiskScanDeps {
  return {
    listActiveProjects: async () => [],
    fetchForecast: async () => [],
    persistNodes: async () => ({ ok: true, ids: [] }),
    sendFcmMulticast: async () => ({ successCount: 0, failureCount: 0 }),
    audit: async () => {},
    now: () => FIXED_NOW,
    ...overrides,
  };
}

const STORMY_DAY: ClimateForecastDay = {
  date: dayUTC(1),
  conditionCode: 'stormy',
  temperatureC: 18,
  windKmh: 30,
  precipMm: 25,
};

const RAINY_DAY: ClimateForecastDay = {
  date: dayUTC(2),
  conditionCode: 'rainy',
  temperatureC: 12,
  windKmh: 15,
  precipMm: 5,
};

const SUNNY_DAY: ClimateForecastDay = {
  date: dayUTC(0),
  conditionCode: 'sunny',
  temperatureC: 22,
  windKmh: 5,
  precipMm: 0,
};

describe('runDailyClimateRiskScan', () => {
  it('returns zero counts when no projects are active', async () => {
    const audit = vi.fn(async () => {});
    const result = await runDailyClimateRiskScan(makeDeps({ audit }));
    expect(result.projectsScanned).toBe(0);
    expect(result.nodesGenerated).toBe(0);
    expect(result.notificationsSent).toBe(0);
    expect(audit).toHaveBeenCalledWith(
      'climate.daily_scan.completed',
      expect.objectContaining({ projectsScanned: 0, errorCount: 0 }),
    );
  });

  it('skips projects without geo coordinates', async () => {
    const fetchForecast = vi.fn();
    const persist = vi.fn();
    await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => [makeProject({ geo: undefined })],
        fetchForecast,
        persistNodes: persist,
      }),
    );
    expect(fetchForecast).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('skips indoor projects', async () => {
    const fetchForecast = vi.fn();
    await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => [makeProject({ outdoor: false })],
        fetchForecast,
      }),
    );
    expect(fetchForecast).not.toHaveBeenCalled();
  });

  it('generates and persists nodes for outdoor projects with risk', async () => {
    const persist = vi.fn(async () => ({ ok: true, ids: ['x1', 'x2'] }));
    const result = await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => [makeProject()],
        fetchForecast: async () => [STORMY_DAY, RAINY_DAY],
        persistNodes: persist,
      }),
    );
    expect(result.forecastsFetched).toBe(2);
    expect(result.nodesGenerated).toBeGreaterThan(0);
    expect(result.nodesPersisted).toBe(result.nodesGenerated);
    expect(persist).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledWith(expect.any(Array), 'p1');
  });

  it('does not send FCM when severity is below threshold (sunny day)', async () => {
    const fcm = vi.fn(async () => ({ successCount: 0, failureCount: 0 }));
    const result = await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => [makeProject()],
        fetchForecast: async () => [SUNNY_DAY],
        sendFcmMulticast: fcm,
      }),
      { minSeverityForFcm: 'medium' },
    );
    expect(fcm).not.toHaveBeenCalled();
    expect(result.notificationsSent).toBe(0);
  });

  it('sends FCM when severity >= medium (stormy → lightning critical)', async () => {
    const fcm = vi.fn<ClimateRiskScanDeps['sendFcmMulticast']>(
      async () => ({ successCount: 2, failureCount: 0 }),
    );
    const result = await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => [makeProject()],
        fetchForecast: async () => [STORMY_DAY],
        sendFcmMulticast: fcm,
      }),
      { minSeverityForFcm: 'medium' },
    );
    expect(fcm).toHaveBeenCalledOnce();
    const call = fcm.mock.calls[0]![0]!;
    expect(call.uids).toEqual(['sup1', 'sup2']);
    expect(call.data!.type).toBe('climate_risk_daily');
    expect(call.data!.projectId).toBe('p1');
    expect(call.data!.tenantId).toBe('t1');
    expect(['high', 'critical']).toContain(call.data!.topSeverity);
    expect(result.notificationsSent).toBe(2);
  });

  it('marks partial FCM delivery as degraded and records a retryable failure', async () => {
    const audit = vi.fn(async () => {});
    const fcm = vi.fn(async () => ({ successCount: 1, failureCount: 2 }));
    const result = await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => [makeProject()],
        fetchForecast: async () => [STORMY_DAY],
        sendFcmMulticast: fcm,
        audit,
      }),
    );

    expect(result.notificationsSent).toBe(1);
    expect(result.notificationsFailed).toBe(2);
    expect(result.deliveryDegraded).toBe(true);
    expect(result.errors).toContainEqual({ projectId: 'p1', reason: 'fcm_delivery_failed:2' });
    expect(audit).toHaveBeenCalledWith(
      'climate.daily_scan.completed',
      expect.objectContaining({ deliveryStatus: 'degraded' }),
    );
  });
  it('does NOT send FCM when project has no supervisors, even on storm', async () => {
    const fcm = vi.fn(async () => ({ successCount: 0, failureCount: 0 }));
    await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => [makeProject({ supervisorUids: [] })],
        fetchForecast: async () => [STORMY_DAY],
        sendFcmMulticast: fcm,
      }),
    );
    expect(fcm).not.toHaveBeenCalled();
  });

  it('error in fetchForecast for one project does not abort the others', async () => {
    const projects = [
      makeProject({ id: 'p1' }),
      makeProject({ id: 'p2' }),
      makeProject({ id: 'p3' }),
    ];
    const fetchForecast = vi.fn(async (_geo, _days) => {
      const callIdx = fetchForecast.mock.calls.length;
      if (callIdx === 2) throw new Error('upstream timeout');
      return [STORMY_DAY];
    });
    const persist = vi.fn(async () => ({ ok: true }));
    const result = await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => projects,
        fetchForecast,
        persistNodes: persist,
      }),
    );
    expect(result.projectsScanned).toBe(3);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0].projectId).toBe('p2');
    // p1 and p3 still persisted
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('audit log is invoked even when projects fail', async () => {
    const audit = vi.fn(async () => {});
    await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => [makeProject()],
        fetchForecast: async () => {
          throw new Error('boom');
        },
        audit,
      }),
    );
    expect(audit).toHaveBeenCalledWith(
      'climate.daily_scan.completed',
      expect.objectContaining({ errorCount: 1 }),
    );
  });

  it('audit log is invoked even when listActiveProjects throws', async () => {
    const audit = vi.fn<ClimateRiskScanDeps['audit']>(async () => {});
    const result = await runDailyClimateRiskScan(
      makeDeps({
        listActiveProjects: async () => {
          throw new Error('firestore down');
        },
        audit,
      }),
    );
    expect(audit).toHaveBeenCalledOnce();
    const callArgs = audit.mock.calls[0]!;
    expect(callArgs[0]).toBe('climate.daily_scan.completed');
    expect((callArgs[1] as Record<string, unknown>).fatal).toBe(
      'listActiveProjects_failed',
    );
    expect(result.errors[0].projectId).toBe('*');
  });

  it('does not throw when audit itself throws', async () => {
    const audit = vi.fn(async () => {
      throw new Error('audit unavailable');
    });
    await expect(
      runDailyClimateRiskScan(
        makeDeps({
          listActiveProjects: async () => [makeProject()],
          fetchForecast: async () => [STORMY_DAY],
          audit,
        }),
      ),
    ).resolves.toBeDefined();
  });

  describe('canonical climate catalog emissions (F6-2)', () => {
    const EXTREME_HEAT_DAY: ClimateForecastDay = {
      date: dayUTC(1),
      conditionCode: 'extreme-heat',
      temperatureC: 38,
    };

    const COLD_SNAP_DAY: ClimateForecastDay = {
      date: dayUTC(1),
      conditionCode: 'cold-snap',
      temperatureC: -2,
    };

    const HEAVY_RAIN_DAY: ClimateForecastDay = {
      date: dayUTC(1),
      conditionCode: 'rainy',
      temperatureC: 12,
      precipMm: 25,
    };

    const SNOW_DAY: ClimateForecastDay = {
      date: dayUTC(1),
      conditionCode: 'snow',
      temperatureC: -1,
    };

    it('emits heat-wave-window alongside legacy CLIMATE_RISK for extreme-heat', async () => {
      const captured: ClimateRiskAssessment[][] = [];
      await runDailyClimateRiskScan(
        makeDeps({
          listActiveProjects: async () => [makeProject()],
          fetchForecast: async () => [EXTREME_HEAT_DAY],
          persistNodes: async (assessments) => {
            captured.push(assessments);
            return { ok: true, ids: assessments.map((_, i) => `id-${i}`) };
          },
        }),
      );
      expect(captured).toHaveLength(1);
      const types = captured[0]!.map((a) => a.riskNodePayload.type);
      expect(types).toContain('CLIMATE_RISK');
      expect(types).toContain('heat-wave-window');
      const heatNode = captured[0]!.find((a) => a.riskNodePayload.type === 'heat-wave-window')!;
      expect(heatNode.riskNodePayload.severity).toBe('high');
      expect(heatNode.riskNodePayload.metadata.forecastDateISO).toBe(
        EXTREME_HEAT_DAY.date.toISOString(),
      );
      expect(heatNode.riskNodePayload.metadata.temperatureC).toBe(38);
      expect(heatNode.riskNodePayload.metadata.projectId).toBe('p1');
    });

    it('emits cold-snap-window alongside legacy CLIMATE_RISK for cold-snap', async () => {
      const captured: ClimateRiskAssessment[][] = [];
      await runDailyClimateRiskScan(
        makeDeps({
          listActiveProjects: async () => [makeProject()],
          fetchForecast: async () => [COLD_SNAP_DAY],
          persistNodes: async (assessments) => {
            captured.push(assessments);
            return { ok: true };
          },
        }),
      );
      const types = captured[0]!.map((a) => a.riskNodePayload.type);
      expect(types).toContain('CLIMATE_RISK');
      expect(types).toContain('cold-snap-window');
    });

    it('emits fog-low-visibility for reduced-visibility forecast (heavy rain)', async () => {
      const captured: ClimateRiskAssessment[][] = [];
      await runDailyClimateRiskScan(
        makeDeps({
          listActiveProjects: async () => [makeProject()],
          fetchForecast: async () => [HEAVY_RAIN_DAY],
          persistNodes: async (assessments) => {
            captured.push(assessments);
            return { ok: true };
          },
        }),
      );
      const types = captured[0]!.map((a) => a.riskNodePayload.type);
      expect(types).toContain('CLIMATE_RISK');
      expect(types).toContain('fog-low-visibility');
    });

    it('emits snowfall-event for snow forecast', async () => {
      const captured: ClimateRiskAssessment[][] = [];
      await runDailyClimateRiskScan(
        makeDeps({
          listActiveProjects: async () => [makeProject()],
          fetchForecast: async () => [SNOW_DAY],
          persistNodes: async (assessments) => {
            captured.push(assessments);
            return { ok: true };
          },
        }),
      );
      const types = captured[0]!.map((a) => a.riskNodePayload.type);
      expect(types).toContain('CLIMATE_RISK');
      expect(types).toContain('snowfall-event');
    });

    it('emits lightning-strike-proximate with critical severity for stormy forecast', async () => {
      const captured: ClimateRiskAssessment[][] = [];
      await runDailyClimateRiskScan(
        makeDeps({
          listActiveProjects: async () => [makeProject()],
          fetchForecast: async () => [STORMY_DAY],
          persistNodes: async (assessments) => {
            captured.push(assessments);
            return { ok: true };
          },
        }),
      );
      const types = captured[0]!.map((a) => a.riskNodePayload.type);
      expect(types).toContain('CLIMATE_RISK');
      expect(types).toContain('lightning-strike-proximate');
      const lightning = captured[0]!.find(
        (a) => a.riskNodePayload.type === 'lightning-strike-proximate',
      )!;
      expect(lightning.riskNodePayload.severity).toBe('critical');
    });

    it('emits only legacy CLIMATE_RISK for unmapped factors (slippery-surface, electrical-hazard, falling-objects)', async () => {
      const captured: ClimateRiskAssessment[][] = [];
      await runDailyClimateRiskScan(
        makeDeps({
          listActiveProjects: async () => [
            makeProject({ workTypes: ['altura', 'electrico'] }),
          ],
          fetchForecast: async () => [
            RAINY_DAY,
            {
              date: dayUTC(3),
              conditionCode: 'windy',
              temperatureC: 15,
              windKmh: 70,
            },
          ],
          persistNodes: async (assessments) => {
            captured.push(assessments);
            return { ok: true };
          },
        }),
      );
      const types = captured[0]!.map((a) => a.riskNodePayload.type);
      expect(types).toEqual(['CLIMATE_RISK', 'CLIMATE_RISK']);
    });

    it('is idempotent across repeated runs with identical deterministic nodeIdFor hashes', async () => {
      const runs: ClimateRiskAssessment[][] = [];
      const runOnce = async () =>
        runDailyClimateRiskScan(
          makeDeps({
            listActiveProjects: async () => [makeProject()],
            fetchForecast: async () => [EXTREME_HEAT_DAY, STORMY_DAY],
            persistNodes: async (assessments) => {
              runs.push(assessments);
              return { ok: true };
            },
          }),
        );

      await runOnce();
      await runOnce();

      expect(runs).toHaveLength(2);
      expect(runs[1]).toEqual(runs[0]);

      const toIds = async (list: ClimateRiskAssessment[]) =>
        Promise.all(
          list.map((a) => {
            const md = a.riskNodePayload.metadata;
            const proxy: RiskNodePayload = {
              type: a.riskNodePayload.type,
              title: a.riskNodePayload.title,
              description: a.riskNodePayload.description,
              severity: a.riskNodePayload.severity ?? 'medium',
              metadata: {
                conditionCode: md.conditionCode,
                temperatureC: md.temperatureC,
                windKmh: md.windKmh ?? null,
                precipMm: md.precipMm ?? null,
                forecastDateISO: md.forecastDateISO,
                riskFactors: md.riskFactors.join(','),
              },
              connections: a.riskNodePayload.connections,
              references: ['NCh 432'],
            };
            return nodeIdFor(proxy, a.projectId);
          }),
        );

      const ids1 = await toIds(runs[0]!);
      const ids2 = await toIds(runs[1]!);
      expect(ids2).toEqual(ids1);
      expect(new Set(ids1).size).toBe(ids1.length);
    });
  });
});
