import { createDecisionDualClient } from './decisionWasmClient';
import { createDecisionWasmWorker } from './decisionWasmWorkerClient';

/** Release configuration only; a URL parameter cannot select an artifact. */
export function createOptInDecisionClient(digest: unknown) {
  if (typeof digest !== 'string' || digest.length !== 64 || !/^[a-f0-9]+$/.test(digest)) {
    return undefined;
  }
  const integrity = `sha256-${btoa(String.fromCharCode(...(digest.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16))))}`;
  return createDecisionDualClient({
    wasmEnabled: true,
    engineVersions: { wasm: digest },
    prepareWasmWorker: async (signal) => {
      const response = await fetch(`/assets/decision-core-${digest}.wasm`, {
        mode: 'same-origin', credentials: 'omit', redirect: 'error', integrity, signal,
      });
      if (!response.ok) throw new Error('decision_module_unavailable');
      const module = await WebAssembly.compileStreaming(response);
      return () => createDecisionWasmWorker(module);
    },
  });
}
