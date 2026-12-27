// SystemEngine — Policy: zettelkasten_health_changed → reactive alert & audit.
//
// Closes the orphan consumer side of `zettelkasten_health_changed`:
// RiskNetworkHealth already calls `emitZettelkastenHealth(...)` with the
// canonical score from `computeOfflineNetworkHealthFromGraph`, and the bus
// subscribes to the event type, but no policy reacted to it.
//
// Thresholds are defined here because `ZettelkastenHealthChangedPayload` does
// not carry a threshold field:
//   - score >= 60: healthy (matches the >= 60 benchmark in zettelkasten-healthEvent.test.ts) → no action
//   - 40 <= score < 60: degraded → warning notification + audit
//   - score < 40: critical → error notification + audit

import type { Policy } from './policy.types';

/** Health score below this value triggers a critical (error) notification. */
export const ZK_HEALTH_CRITICAL_THRESHOLD = 40;

/** Health score below this value triggers a degraded (warning) notification. */
export const ZK_HEALTH_WARNING_THRESHOLD = 60;

export const zettelkastenHealthPolicy: Policy<'zettelkasten_health_changed'> = {
  id: 'zettelkasten_health',
  description: 'Notify and audit when the Zettelkasten risk network health score drops below threshold',
  priority: 'P2',
  trigger: ['zettelkasten_health_changed'],
  evaluate: (event) => {
    const {
      projectId,
      score,
      components,
      cycles,
      hasEulerianPath,
      hasEulerianCycle,
    } = event.payload;

    if (score >= ZK_HEALTH_WARNING_THRESHOLD) return [];

    const isCritical = score < ZK_HEALTH_CRITICAL_THRESHOLD;
    const threshold = isCritical ? ZK_HEALTH_CRITICAL_THRESHOLD : ZK_HEALTH_WARNING_THRESHOLD;
    const status = isCritical ? 'critical' : 'degraded';
    const componentsDetail =
      components > 1 ? ` Hay ${components} componentes desconectados.` : '';

    return [
      {
        kind: 'notify_user',
        userId: event.actorUid ?? projectId,
        title: isCritical
          ? 'Salud crítica de la red de riesgos'
          : 'Salud degradada de la red de riesgos',
        message: isCritical
          ? `El índice de salud del grafo bajó a ${score}/100 (umbral crítico: ${threshold}).${componentsDetail}`
          : `El índice de salud del grafo bajó a ${score}/100 (umbral recomendado: ${threshold}).${componentsDetail}`,
        severity: isCritical ? 'error' : 'warning',
      },
      {
        kind: 'audit',
        action: `systemEngine.zettelkasten_health.${status}`,
        resourceId: projectId,
        metadata: {
          projectId,
          score,
          components,
          cycles,
          hasEulerianPath,
          hasEulerianCycle,
          threshold,
        },
      },
    ];
  },
};
