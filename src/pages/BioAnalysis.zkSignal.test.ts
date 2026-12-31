// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from 'vitest';

vi.mock('../services/zettelkasten/persistence/writeNode', () => ({
  writeNodesDebounced: vi.fn(),
}));
vi.mock('@mediapipe/tasks-vision', () => ({
  FaceLandmarker: {
    createFromOptions: vi.fn(),
    FACE_LANDMARKS_TESSELATION: [],
    FACE_LANDMARKS_RIGHT_EYE: [],
    FACE_LANDMARKS_LEFT_EYE: [],
    FACE_LANDMARKS_FACE_OVAL: [],
  },
  PoseLandmarker: { createFromOptions: vi.fn(), POSE_CONNECTIONS: [] },
  ObjectDetector: { createFromOptions: vi.fn() },
  FilesetResolver: { forVisionTasks: vi.fn(async () => ({})) },
  DrawingUtils: class {},
}));
vi.mock('../services/firebase', () => ({ db: {} }));
vi.mock('../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: { uid: 'u1' } }),
}));
vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ selectedProject: { id: 'proj-1' } }),
}));
vi.mock('../hooks/useRiskEngine', () => ({
  useRiskEngine: () => ({ nodes: [], addNode: vi.fn() }),
}));
vi.mock('../hooks/useToast', () => ({
  useToast: () => ({ toasts: [], show: vi.fn(), dismiss: vi.fn() }),
}));
vi.mock('../components/shared/PremiumFeatureGuard', () => ({
  PremiumFeatureGuard: ({ children }: { children: unknown }) => children,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k }),
}));

import {
  BIO_OCCUPATIONAL_ZK_NODE_META,
  buildBioOccupationalZkSignal,
} from './BioAnalysis';

describe('buildBioOccupationalZkSignal (PR F9-6, zero PII)', () => {
  it('builds valid zero-PII payloads for all 10 occupational clearance/exam IDs', () => {
    const allKinds = Object.keys(BIO_OCCUPATIONAL_ZK_NODE_META) as Array<
      keyof typeof BIO_OCCUPATIONAL_ZK_NODE_META
    >;
    expect(allKinds).toHaveLength(10);

    for (const kind of allKinds) {
      const payload = buildBioOccupationalZkSignal({
        projectId: 'proj-bio-1',
        kind,
        status: 'apto',
        metricCode: 'DS594-OK',
      });
      expect(payload, kind).not.toBeNull();
      expect(payload?.type).toBe(kind);
      expect(payload?.connections).toEqual(['proj-bio-1']);
      expect(payload?.metadata).toEqual({
        source: 'bio-analysis',
        status: 'apto',
        metricCode: 'DS594-OK',
      });
      expect(payload?.references).toEqual([BIO_OCCUPATIONAL_ZK_NODE_META[kind].reference]);
    }
  });

  it('defaults status to pendiente and returns null for blank projectId', () => {
    const payload = buildBioOccupationalZkSignal({
      projectId: 'proj-bio-1',
      kind: 'biometric-anomaly',
    });
    expect(payload?.metadata.status).toBe('pendiente');
    expect(payload?.severity).toBe('high');
    expect(buildBioOccupationalZkSignal({ projectId: '  ', kind: 'exam-audiometria' })).toBeNull();
  });
});
