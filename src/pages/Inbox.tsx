// Praeventio Guard — Fase F.8 page wrapper.
//
// Bandeja del Prevencionista: vista única de pendientes hoy. Consume
// el endpoint `/api/sprint-k/:projectId/inbox` (servidor agrega de
// corrective_actions + sif_precursors_pending + más feeds que se
// suman en sub-PRs siguientes) y renderiza
// `InboxPrevencionistaPanel`.
//
// El componente del panel ya implementa empty/loading/dismiss UI; este
// wrapper solo orquesta proyecto + hook + estados de borde (offline,
// no project, error).

import { humanErrorMessage } from '../lib/humanError';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Inbox as InboxIcon, WifiOff } from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { useInbox } from '../hooks/useInbox';
import { useDataQuality } from '../hooks/useDataQuality';
import { InboxPrevencionistaPanel } from '../components/inbox/InboxPrevencionistaPanel';
import { useToast } from '../hooks/useToast';
import { ToastContainer } from '../components/shared/ToastContainer';
import { DataQualityCard } from '../components/dataQuality/DataQualityCard';
import { type InboxItem } from '../services/inbox/inboxAggregator';
import { logger } from '../utils/logger';

/**
 * Resolve an inbox item's source ref to a SPA route path. Lets the
 * "Ver detalle" / "Ir a investigación" / "Marcar realizada" actions
 * deep-link the user to the actual record instead of being silent
 * no-ops (Codex P2 PR #309).
 */
function routeForItem(item: InboxItem): string {
  // SIF precursors have a dedicated review page (OLA 1): /sif renders the
  // pending-executive-review list with the review + notify-mandante CTAs.
  if (item.kind === 'sif_precursor_pending') {
    return '/sif';
  }
  if (item.kind === 'corrective_action_open') {
    return '/corrective-actions';
  }
  if (item.kind === 'incident_pending_review') {
    return '/hub/risks';
  }
  if (item.kind === 'document_pending_approval') {
    return '/hub/compliance';
  }
  if (item.kind === 'epp_pending_validation') {
    return '/hub/operations';
  }
  if (item.kind === 'worker_pending_onboarding') {
    return '/cuadrillas';
  }
  // Fallback: the operations hub catches the unmapped kinds so the
  // user lands somewhere coherent instead of staying on the inbox.
  return '/hub/operations';
}

export function Inbox() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { selectedProject } = useProject();
  const isOnline = useOnlineStatus();
  const projectId = selectedProject?.id ?? null;

  const { data, loading, error } = useInbox(projectId);
  const { toasts, show: showToast, dismiss } = useToast();
  // Sprint 40 Fase F.9: data quality scanner attached to the inbox per
  // plan ("tarjeta en F.8 Inbox: Mejora calidad de datos"). Runs in
  // parallel — own loading/error independent of the inbox feed.
  const { data: dataQuality } = useDataQuality(projectId);

  // SIN DESCARTE LOCAL (2026-11-30, ticket
  // 428aa66d-73fe-8109-b353-f30fa0802d37).
  //
  // Antes (Codex P2 PR #309) la pagina mantenia un `Set` de ids
  // "descartados" en memoria y lo aplicaba como `dismissedAt` para que
  // el panel (`!i.dismissedAt`) ocultara el item al instante. Eso NO
  // registraba ninguna gestion: la accion de gestion (aprobar, rechazar,
  // marcar cumplida, posponer) no tiene endpoint propio todavia, y el
  // click solo escribia en la consola del navegador. El item desaparecia
  // y el prevencionista creia que la obligacion habia sido gestionada.
  //
  // Invariante que este PR establece: **una obligacion de seguridad no
  // puede desaparecer de la bandeja si no se registro su gestion.** Por
  // eso no hay descarte local: el item sigue visible hasta que la
  // gestion se haga de verdad, en la pantalla que la corresponde.
  //
  // El agregado ya soporta descartes PERSISTENTES
  // (`inboxAggregator.ts`: el caller pasa `feeds.dismissals = { [itemId]:
  // dismissedAtIso }`), pero hoy ninguna ruta los puebla y no existe la
  // coleccion que los guarde. Ese es el follow-up: endpoint de accion +
  // coleccion de descartes + la ruta que los pase al agregado.

  // El resumen es el del servidor: ya no hay items ocultos localmente,
  // asi que recomputarlo seria mentir sobre lo que se ve en pantalla.

  const handleAction = (
    item: { id: string; kind: string },
    actionKind: string,
  ): void => {
    // Acciones de gestion (aprobar / rechazar / marcar cumplida /
    // posponer): la mutacion real vive en la pantalla a la que el item
    // corresponde (la ruta ya la resuelve `routeForItem`). Todavia no
    // hay endpoint de accion propio, asi que el click NO puede dar por
    // gestionada la obligacion.
    //
    // Antes, el click ocultaba el item en memoria: el item desaparecia y
    // el prevencionista creia que la gestion habia quedado registrada.
    // Ahora el click NO oculta nada — navega a donde la gestion SI se
    // registra y avisa que el Inbox no la guarda. La obligacion sigue
    // visible en la bandeja hasta que se gestione de verdad.
    const manageActions = new Set([
      'approve',
      'reject',
      'mark_done',
      'postpone',
    ]);
    // Codex P2 round 2 (PR #309): `open_detail` and `assign` are also
    // exposed as quick actions by the panel (e.g. "Revisión ejecutiva",
    // "Ir a investigación", "Escalar gerencia"). The user expects them
    // to navigate to the underlying record, NOT just log silently.
    const navigateActions = new Set(['open_detail', 'assign']);

    if (manageActions.has(actionKind)) {
      const path = routeForItem(item as InboxItem);
      showToast(
        t(
          'inbox.page.action_not_recorded',
          'El Inbox no registra esta acción. Te llevamos a la pantalla donde sí se registra; la obligación sigue pendiente hasta que la completes allí.',
        ),
        'info',
      );
      navigate(path);
      logger.info('inbox.action', {
        itemId: item.id,
        itemKind: item.kind,
        actionKind,
        localDismiss: false,
        navigateTo: path,
      });
      return;
    }
    if (navigateActions.has(actionKind)) {
      const path = routeForItem(item as InboxItem);
      navigate(path);
    }
    logger.info('inbox.action', {
      itemId: item.id,
      itemKind: item.kind,
      actionKind,
      localDismiss: false,
      navigateTo: navigateActions.has(actionKind) ? routeForItem(item as InboxItem) : undefined,
    });
  };

  // Codex P2 (PR #309): the panel always shows a "Ver detalle" button.
  // Without onOpenDetail wired the button was silent. Now navigate to
  // the closest SPA route for the item's kind (mapping above).
  const handleOpenDetail = (item: InboxItem): void => {
    const path = routeForItem(item);
    logger.info('inbox.openDetail', { itemId: item.id, itemKind: item.kind, path });
    navigate(path);
  };

  if (!selectedProject) {
    return (
      <div
        className="flex-1 w-full p-4 sm:p-6 max-w-5xl mx-auto"
        data-testid="inbox-page-empty"
      >
        <div className="rounded-2xl border border-default-token bg-surface p-8 text-center">
          <InboxIcon
            className="w-12 h-12 mx-auto mb-4 text-secondary-token"
            aria-hidden="true"
          />
          <h1 className="text-lg font-black text-primary-token uppercase tracking-tight">
            {t('inbox.page.title', 'Bandeja del Prevencionista')}
          </h1>
          <p className="mt-2 text-sm text-secondary-token">
            {t(
              'inbox.page.selectProject',
              'Selecciona un proyecto para ver tus pendientes de hoy.',
            )}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex-1 w-full p-4 sm:p-6 max-w-5xl mx-auto space-y-4"
      data-testid="inbox-page"
    >
      <header className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-teal-500/10 text-teal-500 flex items-center justify-center border border-teal-500/20">
          <InboxIcon className="w-5 h-5" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-lg font-black text-primary-token uppercase tracking-tight">
            {t('inbox.page.title', 'Bandeja del Prevencionista')}
          </h1>
          <p className="text-xs text-secondary-token">
            {t(
              'inbox.page.subtitle',
              'Pendientes ordenados por urgencia · {{count}} ítems · {{overdue}} vencidos',
              {
                count: data?.summary?.total ?? 0,
                overdue: data?.summary?.overdueCount ?? 0,
              },
            )}
          </p>
        </div>
        {!isOnline && (
          <span
            className="ml-auto flex items-center gap-1 text-[11px] font-bold uppercase tracking-widest text-amber-600 dark:text-amber-400"
            data-testid="inbox-offline-chip"
          >
            <WifiOff className="w-3 h-3" aria-hidden="true" />
            {t('common.offline', 'Sin conexión')}
          </span>
        )}
      </header>

      {loading && (
        <div
          className="rounded-2xl border border-default-token bg-surface p-6 text-center text-sm text-secondary-token"
          data-testid="inbox-loading"
        >
          {t('common.loading', 'Cargando…')}
        </div>
      )}

      {error && (
        <div
          className="rounded-2xl border border-rose-500/20 bg-rose-500/5 p-4 text-sm text-rose-600 dark:text-rose-400"
          data-testid="inbox-error"
          role="alert"
        >
          {t('inbox.page.error', 'No se pudo cargar la bandeja: {{msg}}', {
            msg: humanErrorMessage(error),
          })}
        </div>
      )}

      {!loading && !error && data && (
        <InboxPrevencionistaPanel
          items={data.items}
          summary={data.summary}
          onAction={handleAction}
          onOpenDetail={handleOpenDetail}
        />
      )}

      <ToastContainer toasts={toasts} onDismiss={dismiss} />

      {/* Data Quality card (F.9). Independent of inbox load — render
          when the data-quality endpoint returns its own result. */}
      {dataQuality && (
        <DataQualityCard
          report={dataQuality.report}
          topGaps={dataQuality.topGaps}
        />
      )}
    </div>
  );
}

export default Inbox;
