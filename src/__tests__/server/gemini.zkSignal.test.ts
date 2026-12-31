// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { buildEnvContextSnapshotZkSignal } from '../../server/routes/gemini.js';

describe('buildEnvContextSnapshotZkSignal (PR F9-6, zero PII)', () => {
  it('builds a zero-PII env-context-snapshot payload with source flags', () => {
    const payload = buildEnvContextSnapshotZkSignal({
      projectId: 'proj-env-1',
      hasWeather: true,
      hasSeismic: true,
    });
    expect(payload).not.toBeNull();
    expect(payload?.type).toBe('env-context-snapshot');
    expect(payload?.severity).toBe('info');
    expect(payload?.connections).toEqual(['proj-env-1']);
    expect(payload?.metadata).toEqual({
      source: 'ask-guardian',
      hasWeather: true,
      hasSeismic: true,
    });
    expect(payload?.references).toEqual(['internal']);
    expect(payload?.description).toContain('clima + sismicidad');
  });

  it('handles missing sources and returns null for blank projectId', () => {
    const none = buildEnvContextSnapshotZkSignal({
      projectId: 'proj-env-1',
      hasWeather: false,
      hasSeismic: false,
    });
    expect(none?.description).toContain('sin fuentes activas');
    expect(
      buildEnvContextSnapshotZkSignal({
        projectId: '   ',
        hasWeather: true,
        hasSeismic: false,
      }),
    ).toBeNull();
  });
});
