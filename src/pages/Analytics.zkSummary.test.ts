// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import { summarizeAnalyticsZkNodes } from './Analytics';

function makeNode(
  id: string,
  projectId: string,
  metadata: Record<string, unknown>,
): RiskNode {
  return {
    id,
    projectId,
    type: NodeType.RISK,
    title: id,
    description: '',
    tags: [],
    connections: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    metadata,
  };
}

const ALL_IDS = [
  // Predictions & forecasts (9)
  'ai-prediction-accident',
  'ai-prediction-equipment-failure',
  'ai-prediction-weather',
  'ai-prediction-fatigue',
  'ai-prediction-non-compliance',
  'forecast-accident-risk-7d',
  'forecast-fatigue-rolling-72h',
  'forecast-weather-coupled-risk',
  'forecast-seismic-aftershock',
  // Recommendations & alerts (9)
  'ai-recommendation-epp',
  'ai-recommendation-training',
  'ai-recommendation-route',
  'ai-recommendation-control',
  'ai-alert-triggered',
  'ai-alert-acknowledged',
  'ai-alert-dismissed',
  'ai-alert-escalated',
  'ai-alert-false-positive-flag',
  // Anomalies & clusters (5)
  'anomaly-detection-sensor',
  'anomaly-detection-behavior',
  'anomaly-detection-shift',
  'cluster-similar-incidents',
  'cluster-similar-near-misses',
  // Climate & geohazards (11)
  'climate-risk',
  'seismic-aftershock-window',
  'uv-extreme-window',
  'flood-watch',
  'hail-event',
  'wind-funnel-topographic',
  'glacier-retreat-marker',
  'tide-extreme',
  'dust-storm-event',
  'sandstorm-event',
  'ozone-depletion-local',
];

describe('summarizeAnalyticsZkNodes', () => {
  it('groups all 34 AI analytics and climate/geohazard nodes scoped to projectId', () => {
    const nodes: RiskNode[] = [
      ...ALL_IDS.map((kind, i) =>
        makeNode(
          `n${i}`,
          'p1',
          i === 0 ? { sourceType: kind } : i === 1 ? { canonicalKind: 'safety-learning', flowStage: kind } : { canonicalKind: kind },
        ),
      ),
      makeNode('internal-mlops', 'p1', { canonicalKind: 'model-drift-warning' }),
      makeNode('other-proj', 'p2', { canonicalKind: 'climate-risk' }),
    ];

    expect(summarizeAnalyticsZkNodes(nodes, 'p1')).toEqual({
      total: 34,
      predictionsAndForecasts: 9,
      recommendationsAndAlerts: 9,
      anomaliesAndClusters: 5,
      climateAndGeohazards: 11,
    });
  });

  it('returns zeros when empty or unrelated', () => {
    expect(summarizeAnalyticsZkNodes([], 'p1')).toEqual({
      total: 0,
      predictionsAndForecasts: 0,
      recommendationsAndAlerts: 0,
      anomaliesAndClusters: 0,
      climateAndGeohazards: 0,
    });
    expect(summarizeAnalyticsZkNodes([makeNode('x', 'p1', {})], 'p1').total).toBe(0);
  });
});
