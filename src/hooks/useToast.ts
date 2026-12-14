import { useState, useCallback, useRef, useEffect } from 'react';

export type ToastType = 'success' | 'error' | 'info' | 'warning';

export interface Toast {
  id: string;
  message: string;
  type: ToastType;
}

export function useToast(durationMs = 3000) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  // Al desmontar se cancelan los timers de auto-cierre pendientes. Sin
  // esto, cada toast mostrado deja un `setTimeout` vivo despues del unmount
  // (el detector de leaks del repo lo reporta: `detectAsyncLeaks: true` en
  // vitest.config.ts) y ademas el callback intentaria setear estado sobre
  // un componente ya desmontado.
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const id of Object.keys(pending)) {
        clearTimeout(pending[id]);
        delete pending[id];
      }
    };
  }, []);

  const show = useCallback((message: string, type: ToastType = 'success') => {
    const id = globalThis.crypto.randomUUID();
    setToasts(prev => [...prev, { id, message, type }]);
    timers.current[id] = setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
      delete timers.current[id];
    }, durationMs);
    return id;
  }, [durationMs]);

  const dismiss = useCallback((id: string) => {
    clearTimeout(timers.current[id]);
    delete timers.current[id];
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  return { toasts, show, dismiss };
}

type GlobalToastListener = (toasts: Toast[]) => void;

let globalToasts: Toast[] = [];
const globalTimers = new Map<string, ReturnType<typeof setTimeout>>();
const globalListeners = new Set<GlobalToastListener>();

function emitGlobalToasts(): void {
  const snapshot = globalToasts;
  for (const listener of globalListeners) {
    listener(snapshot);
  }
}

export function dismissGlobalToast(id: string): void {
  const timer = globalTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    globalTimers.delete(id);
  }
  const next = globalToasts.filter(t => t.id !== id);
  if (next.length !== globalToasts.length) {
    globalToasts = next;
    emitGlobalToasts();
  }
}

export function clearGlobalToasts(): void {
  for (const timer of globalTimers.values()) {
    clearTimeout(timer);
  }
  globalTimers.clear();
  if (globalToasts.length > 0) {
    globalToasts = [];
    emitGlobalToasts();
  }
}

/**
 * Show a toast in the app-shell global container so it survives route
 * navigation when the triggering page unmounts (e.g. Inbox -> detail route).
 */
export function showGlobalToast(
  message: string,
  type: ToastType = 'success',
  durationMs = 5000,
): string {
  const id = globalThis.crypto.randomUUID();
  globalToasts = [...globalToasts, { id, message, type }];
  if (durationMs > 0) {
    globalTimers.set(
      id,
      setTimeout(() => {
        dismissGlobalToast(id);
      }, durationMs),
    );
  }
  emitGlobalToasts();
  return id;
}

export function useGlobalToasts(): { toasts: Toast[]; dismiss: (id: string) => void } {
  const [toasts, setToasts] = useState<Toast[]>(() => globalToasts);

  useEffect(() => {
    globalListeners.add(setToasts);
    setToasts(globalToasts);
    return () => {
      globalListeners.delete(setToasts);
      if (globalListeners.size === 0) {
        clearGlobalToasts();
      }
    };
  }, []);

  return { toasts, dismiss: dismissGlobalToast };
}
