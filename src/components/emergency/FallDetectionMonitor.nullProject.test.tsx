// @vitest-environment jsdom
// Regression test for [Hy3-audit] SOS silencioso cuando selectedProject es null.

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

const triggerEmergencyMock = vi.fn(async () => undefined);
const addNotificationMock = vi.fn();

const projectState = vi.hoisted(() => ({
  selectedProject: null as { id: string; name: string } | null,
  projects: [] as Array<{ id: string; name: string }>,
}));

vi.mock('../../contexts/EmergencyContext', () => ({
  useEmergency: () => ({
    isEmergencyActive: false,
    emergencyType: null,
    triggerEmergency: triggerEmergencyMock,
    resolveEmergency: vi.fn(),
  }),
}));

vi.mock('../../contexts/ProjectContext', () => ({
  useProject: () => ({
    selectedProject: projectState.selectedProject,
    projects: projectState.projects,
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
    addNotification: addNotificationMock,
    markAsRead: vi.fn(),
    markAllAsRead: vi.fn(),
    clearAll: vi.fn(),
  }),
}));

vi.mock('../../contexts/FirebaseContext', () => ({
  useFirebase: () => ({
    user: { uid: 'user_test_001', displayName: 'Test User' },
  }),
}));

vi.mock('../../hooks/useFallDetectionPreference', () => ({
  useFallDetectionPreference: () => ({ enabled: true, loading: false }),
}));

let capturedOnFallDetected: (() => void) | null = null;
vi.mock('../../hooks/useAccelerometer', () => ({
  useAccelerometer: (opts: { onFallDetected?: () => void }) => {
    capturedOnFallDetected = opts.onFallDetected ?? null;
    return {
      data: null,
      isSupported: true,
      isActive: false,
      permissionGranted: true,
      start: vi.fn(),
      stop: vi.fn(),
    };
  },
}));

vi.mock('../../hooks/useProximityMode', () => ({
  useProximityMode: () => ({
    modeState: { mode: 'normal', confidence: 1 },
    policy: { fallDetectionMultiplier: 1.0 },
    pushAccelSample: vi.fn(),
  }),
}));

vi.mock('../../services/analytics', () => ({
  analytics: { track: vi.fn() },
}));

vi.mock('../../services/sensorBus/publishSensorEvent', () => ({
  publishSensorEvent: vi.fn(),
}));

import { FallDetectionMonitor } from './FallDetectionMonitor';

beforeEach(() => {
  triggerEmergencyMock.mockClear();
  addNotificationMock.mockClear();
  projectState.selectedProject = null;
  projectState.projects = [];
  window.localStorage.clear();
  window.sessionStorage.clear();
  capturedOnFallDetected = null;
});

afterEach(() => {
  cleanup();
});

describe('FallDetectionMonitor null selectedProject fallback', () => {
  it('uses gp.activeProjectId from storage when selectedProject is null', async () => {
    window.localStorage.setItem('gp.activeProjectId', 'proj-from-storage');
    render(<FallDetectionMonitor />);

    act(() => {
      capturedOnFallDetected?.();
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Necesito Ayuda'));
    });

    expect(triggerEmergencyMock).toHaveBeenCalledTimes(1);
    expect(triggerEmergencyMock).toHaveBeenCalledWith('fall', 'proj-from-storage');
  });

  it('uses lastKnownProjectId if selectedProject becomes null mid-session', async () => {
    projectState.selectedProject = { id: 'proj-prior', name: 'Prior' };
    const { rerender } = render(<FallDetectionMonitor />);

    projectState.selectedProject = null;
    rerender(<FallDetectionMonitor />);

    act(() => {
      capturedOnFallDetected?.();
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Necesito Ayuda'));
    });

    expect(triggerEmergencyMock).toHaveBeenCalledTimes(1);
    expect(triggerEmergencyMock).toHaveBeenCalledWith('fall', 'proj-prior');
  });

  it('warns user and still dispatches triggerEmergency when no project exists anywhere', async () => {
    render(<FallDetectionMonitor />);

    act(() => {
      capturedOnFallDetected?.();
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Necesito Ayuda'));
    });

    expect(addNotificationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
      }),
    );
    expect(triggerEmergencyMock).toHaveBeenCalledTimes(1);
    expect(triggerEmergencyMock).toHaveBeenCalledWith('fall', undefined);
  });
});
