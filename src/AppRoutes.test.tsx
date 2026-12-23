// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn<() => boolean>(() => false),
  addListener: vi.fn(),
  exitApp: vi.fn(async () => undefined),
  remove: vi.fn(async () => undefined),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mocks.isNativePlatform(),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: (...args: unknown[]) => mocks.addListener(...args),
    exitApp: () => mocks.exitApp(),
  },
}));

// Stub eager siblings of AppRoutes.tsx so importing AndroidBackButtonHandler
// does not initialize Firebase or side-effect bridges in jsdom.
vi.mock('./components/layout/RootLayout', () => ({ RootLayout: () => null }));
vi.mock('./contexts/FirebaseContext', () => ({
  FirebaseProvider: ({ children }: { children: React.ReactNode }) => children,
  useFirebase: () => ({ user: null, loading: false }),
}));
vi.mock('./contexts/LanguageProvider', () => ({
  LanguageProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./providers/AppProviders', () => ({
  AppProviders: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./components/normativa/NormativaSwitch', () => ({
  NormativaProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./components/shared/ConsciousnessLoader', () => ({ ConsciousnessLoader: () => null }));
vi.mock('./components/shared/ErrorBoundary', () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('./hooks/useAutoLogout', () => ({ useAutoLogout: () => undefined }));
vi.mock('./components/OfflineIndicator', () => ({ OfflineIndicator: () => null }));
vi.mock('./components/shared/EmergencyOverlay', () => ({ EmergencyOverlay: () => null }));
vi.mock('./components/GeolocationTracker', () => ({ GeolocationTracker: () => null }));
vi.mock('./components/location/LocationPermissionGate', () => ({ LocationPermissionGate: () => null }));
vi.mock('./components/emergency/GeofenceAlert', () => ({ GeofenceAlert: () => null }));
vi.mock('./components/emergency/SosDeadLetterBanner', () => ({ SosDeadLetterBanner: () => null }));
vi.mock('./components/emergency/NativeManDownBridge', () => ({ NativeManDownBridge: () => null }));
vi.mock('./components/emergency/NativeLoneWorkerBridge', () => ({ NativeLoneWorkerBridge: () => null }));
vi.mock('./routes/EmergencyRoutes', () => ({ EmergencyRoutes: null }));
vi.mock('./routes/TrainingRoutes', () => ({ TrainingRoutes: null }));
vi.mock('./routes/OperationsRoutes', () => ({ OperationsRoutes: null }));
vi.mock('./routes/RiskRoutes', () => ({ RiskRoutes: null }));
vi.mock('./routes/HealthRoutes', () => ({ HealthRoutes: null }));
vi.mock('./routes/ComplianceRoutes', () => ({ ComplianceRoutes: null }));
vi.mock('./routes/AIRoutes', () => ({ AIRoutes: null }));
vi.mock('./components/onboarding/useOnboardingStatus', () => ({ useOnboardingStatus: () => true }));

import { AndroidBackButtonHandler } from './AppRoutes';

function LocationProbe() {
  const { pathname } = useLocation();
  return <div data-testid="current-pathname">{pathname}</div>;
}

describe('AndroidBackButtonHandler', () => {
  beforeEach(() => {
    mocks.isNativePlatform.mockReset().mockReturnValue(true);
    mocks.exitApp.mockReset().mockResolvedValue(undefined);
    mocks.remove.mockReset().mockResolvedValue(undefined);
    mocks.addListener.mockReset().mockImplementation(async () => ({
      remove: mocks.remove,
    }));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('no registra el listener backButton en web (isNativePlatform === false)', () => {
    mocks.isNativePlatform.mockReturnValue(false);
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <AndroidBackButtonHandler />
      </MemoryRouter>,
    );
    expect(mocks.addListener).not.toHaveBeenCalled();
  });

  it('en ruta interna con canGoBack=true llama window.history.back() y no cierra la app', () => {
    let backCallback: ((ev: { canGoBack: boolean }) => void) | undefined;
    mocks.addListener.mockImplementation(
      async (event: string, cb: (ev: { canGoBack: boolean }) => void) => {
        if (event === 'backButton') backCallback = cb;
        return { remove: mocks.remove };
      },
    );
    const historyBackSpy = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);

    render(
      <MemoryRouter initialEntries={['/settings']}>
        <AndroidBackButtonHandler />
      </MemoryRouter>,
    );

    expect(mocks.addListener).toHaveBeenCalledWith('backButton', expect.any(Function));
    expect(backCallback).toBeDefined();

    act(() => {
      backCallback!({ canGoBack: true });
    });

    expect(historyBackSpy).toHaveBeenCalledTimes(1);
    expect(mocks.exitApp).not.toHaveBeenCalled();
  });

  it('en la raíz (/) con canGoBack=false cierra la app con CapacitorApp.exitApp()', () => {
    let backCallback: ((ev: { canGoBack: boolean }) => void) | undefined;
    mocks.addListener.mockImplementation(
      async (event: string, cb: (ev: { canGoBack: boolean }) => void) => {
        if (event === 'backButton') backCallback = cb;
        return { remove: mocks.remove };
      },
    );
    const historyBackSpy = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);

    render(
      <MemoryRouter initialEntries={['/']}>
        <AndroidBackButtonHandler />
      </MemoryRouter>,
    );

    act(() => {
      backCallback!({ canGoBack: false });
    });

    expect(mocks.exitApp).toHaveBeenCalledTimes(1);
    expect(historyBackSpy).not.toHaveBeenCalled();
  });

  it('en ruta interna con canGoBack=false (ej. deep link en frío) navega a / en vez de cerrar la app', () => {
    let backCallback: ((ev: { canGoBack: boolean }) => void) | undefined;
    mocks.addListener.mockImplementation(
      async (event: string, cb: (ev: { canGoBack: boolean }) => void) => {
        if (event === 'backButton') backCallback = cb;
        return { remove: mocks.remove };
      },
    );

    const { getByTestId } = render(
      <MemoryRouter initialEntries={['/incident-flow']}>
        <AndroidBackButtonHandler />
        <LocationProbe />
      </MemoryRouter>,
    );

    expect(getByTestId('current-pathname').textContent).toBe('/incident-flow');

    act(() => {
      backCallback!({ canGoBack: false });
    });

    expect(getByTestId('current-pathname').textContent).toBe('/');
    expect(mocks.exitApp).not.toHaveBeenCalled();
  });

  it('remueve el listener al desmontar para evitar leaks', async () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={['/settings']}>
        <AndroidBackButtonHandler />
      </MemoryRouter>,
    );

    unmount();
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });
});
