// @vitest-environment jsdom
/**
 * [P1][VIDA] Fall-detection false positives — production opt-in wiring.
 *
 * Background (ticket 3bfaa66d-73fe-818f-ba20-def75043b278): `useAccelerometer`
 * used to fire `onFallDetected` on ANY reading > 25 m/s² — a phone in a pocket
 * during hard running produced 50+ prompts a minute and workers learned to
 * dismiss them. The state machine (impact → silence → sustained immobility)
 * fixes that, but ONLY when the consumer opts in (`useFallStateMachine: true`);
 * the hook default stays `false` so no other consumer changes behaviour.
 *
 * This suite locks the production wiring: `FallDetectionMonitor` passes the
 * opt-in. The behavioural proof (pocket bump does NOT fire, real fall DOES)
 * lives in `src/hooks/useAccelerometer.fallKernel.test.ts`, which drives the
 * hook with an injectable clock — here the hook itself is mocked so we can
 * read the options the component passes.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

const capturedUseAccelerometerOpts: Array<Record<string, unknown>> = [];

vi.mock('../../contexts/EmergencyContext', () => ({
  useEmergency: () => ({
    isEmergencyActive: false,
    emergencyType: null,
    triggerEmergency: vi.fn(async () => undefined),
    resolveEmergency: vi.fn(),
  }),
}));

vi.mock('../../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: { id: 'proj_test_001', name: 'Test Project' },
    projects: [],
    setSelectedProject: vi.fn(),
    createProject: vi.fn(),
    loading: false,
    error: null,
  }),
}));

vi.mock('../../contexts/NotificationContext', () => ({
  useNotifications: () => ({
    notifications: [],
    unreadCount: 0,
    addNotification: vi.fn(),
    markAsRead: vi.fn(),
    markAllAsRead: vi.fn(),
    clearAll: vi.fn(),
  }),
}));

vi.mock('../../contexts/FirebaseContext', () => ({
  useFirebase: () => ({ user: { uid: 'user_test_001', displayName: 'Test User' } }),
}));

vi.mock('../../hooks/useFallDetectionPreference', () => ({
  useFallDetectionPreference: () => ({ enabled: true, loading: false }),
}));

vi.mock('../../hooks/useProximityMode', () => ({
  useProximityMode: () => ({
    modeState: { currentMode: 'normal' },
    policy: {
      fallDetectionMultiplier: 1,
      suppressAccidentalTaps: false,
      enableVoiceMode: false,
      acceleratedHeartbeat: false,
      promptManualCheckin: false,
    },
    pushAccelSample: vi.fn(),
  }),
}));

vi.mock('../../hooks/useAccelerometer', () => ({
  useAccelerometer: (opts: Record<string, unknown>) => {
    capturedUseAccelerometerOpts.push(opts);
    return {
      data: null,
      isSupported: true,
      isActive: false,
      permissionGranted: true,
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      requestPermission: vi.fn(async () => true),
    };
  },
}));

vi.mock('../../services/analytics', () => ({
  analytics: { track: vi.fn(async () => undefined) },
}));

vi.mock('framer-motion', () => ({
  motion: new Proxy(
    {},
    {
      get:
        () =>
        ({ children, ...rest }: any) =>
          React.createElement('div', rest, children),
    },
  ),
  AnimatePresence: ({ children }: any) => React.createElement(React.Fragment, null, children),
}));

import { FallDetectionMonitor } from './FallDetectionMonitor';

beforeEach(() => {
  capturedUseAccelerometerOpts.length = 0;
});

afterEach(() => {
  cleanup();
});

describe('FallDetectionMonitor — fall state machine opt-in wired', () => {
  it('passes useFallStateMachine: true to useAccelerometer (no single-threshold firing)', () => {
    render(<FallDetectionMonitor />);

    expect(capturedUseAccelerometerOpts.length).toBeGreaterThan(0);
    const opts = capturedUseAccelerometerOpts[capturedUseAccelerometerOpts.length - 1];
    expect(opts.useFallStateMachine).toBe(true);
  });

  it('keeps the carry-mode policy threshold (25 m/s² / fallDetectionMultiplier)', () => {
    render(<FallDetectionMonitor />);

    const opts = capturedUseAccelerometerOpts[capturedUseAccelerometerOpts.length - 1];
    // inert 'normal' policy in this suite → multiplier 1 → exactly 25 m/s²
    expect(opts.threshold).toBe(25);
    expect(typeof opts.onFallDetected).toBe('function');
  });
});
