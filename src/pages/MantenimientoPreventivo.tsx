// Praeventio Guard — Mantenimiento Preventivo (horómetro) page.
//
// Monta el componente huérfano MaintenanceTaskList sobre su backend REAL:
// el usuario elige un equipo del proyecto (useEquipment → GET
// /api/sprint-k/:projectId/equipment) y la lista trae sus tareas de
// mantención preventiva (listMaintenanceTasks → GET
// /horometro/equipment/:eqId/maintenance-tasks). Las tareas las genera el
// flujo ZK del horómetro server-side cuando una lectura cruza un umbral de
// horas — datos reales, sin Math.random ni fabricación.
//
// DIRECTIVA: vista informativa, NO bloqueante — muestra qué mantención toca;
// la decisión es del equipo. El registro de lectura del horómetro
// (<HorometroEntryForm />) también vive acá: al seleccionar un equipo el
// usuario puede abrir el formulario y reportar las horas actuales, lo que
// dispara el flujo ZK server-side (lectura → umbral → tarea preventiva) que
// alimenta esta misma lista. (El mismo formulario se usa tras escanear el QR
// del equipo en el flujo móvil full-screen.)

import { useEffect, useMemo, useState } from 'react';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { useTranslation } from 'react-i18next';
import { Wrench, WifiOff, Gauge } from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import type { RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { useEquipment } from '../hooks/useEquipment';
import { MaintenanceTaskList } from '../components/horometro/MaintenanceTaskList';
import { HorometroEntryForm } from '../components/horometro/HorometroEntryForm';
import { HorometerStatusCard } from '../components/maintenance/HorometerStatusCard';
import {
  getHorometerStatus,
  type HorometerStatusResponse,
} from '../hooks/useHorometro';
import { humanErrorMessage } from '../lib/humanError';


// Carga el estado REAL del horómetro del equipo (horas acumuladas vs. ciclo
// de mantención) desde GET /horometro/equipment/:eqId/status y lo renderiza
// con <HorometerStatusCard />. `reloadKey` cambia tras una nueva lectura para
// reflejar el progreso actualizado. `load` es inyectable para tests.
function HorometerStatusSection({
  projectId,
  equipmentId,
  reloadKey,
  load = getHorometerStatus,
}: {
  projectId: string;
  equipmentId: string;
  reloadKey: number;
  load?: typeof getHorometerStatus;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'loaded'; data: HorometerStatusResponse }
    | { kind: 'error'; message: string }
  >({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'loading' });
    load(projectId, equipmentId)
      .then((data) => {
        if (!cancelled) setState({ kind: 'loaded', data });
      })
      .catch((err: Error) => {
        if (!cancelled) setState({ kind: 'error', message: humanErrorMessage(err.message ?? 'load_failed') });
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, equipmentId, reloadKey, load]);

  if (state.kind === 'loading') {
    return (
      <p
        className="text-xs text-secondary-token px-1"
        data-testid="horometer-status-loading"
      >
        {t('horometer.statusLoading', 'Cargando estado del horómetro…')}
      </p>
    );
  }
  if (state.kind === 'error') {
    return (
      <p
        className="text-xs text-secondary-token px-1"
        data-testid="horometer-status-error"
      >
        {t(
          'horometer.statusError',
          'No pudimos cargar el estado del horómetro. Registra una lectura para verlo.',
        )}
      </p>
    );
  }
  return <HorometerStatusCard horometer={state.data.horometer} policy={state.data.policy} />;
}

export interface MantenimientoZkSummary {
  total: number;
  liftingScaffolding: number;
  fireHazmatUtilities: number;
  fleetTools: number;
}

const MAINT_LIFTING_SCAFFOLD_KINDS = new Set([
  'asset-grua-torre',
  'asset-grua-movil',
  'asset-grua-pluma',
  'asset-grua-puente',
  'asset-andamio-tubular',
  'asset-andamio-colgante',
  'asset-andamio-multidireccional',
  'asset-plataforma-elevadora',
  'asset-tijera',
  'asset-brazo-articulado',
]);

const MAINT_FIRE_HAZMAT_POWER_KINDS = new Set([
  'asset-hidrante',
  'asset-bie',
  'asset-rociador',
  'asset-extintor',
  'asset-tanque-hazmat',
  'asset-tanque-combustible',
  'asset-tanque-glp',
  'asset-cilindro-gas',
  'asset-bombona-soldadura',
  'asset-tuberia-proceso',
  'asset-tuberia-incendio',
  'asset-ducto-ventilacion',
  'asset-bomba-centrifuga',
  'asset-compresor-aire',
  'asset-generador',
  'asset-tablero-electrico-bt',
  'asset-tablero-electrico-mt',
  'asset-tablero-electrico-at',
  'asset-transformador',
  'asset-ups',
  'asset-banco-baterias',
]);

const MAINT_FLEET_TOOLS_KINDS = new Set([
  'asset-camion-tolva',
  'asset-camion-cisterna',
  'asset-camion-pluma',
  'asset-cargador-frontal',
  'asset-bulldozer',
  'asset-excavadora',
  'asset-perforadora',
  'asset-jumbo',
  'asset-lhd',
  'asset-soldadora-arc',
  'asset-soldadora-mig',
  'asset-soldadora-tig',
  'asset-radial',
  'asset-taladro-percutor',
  'asset-sierra-circular',
]);

export function summarizeMantenimientoZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): MantenimientoZkSummary {
  let liftingScaffolding = 0;
  let fireHazmatUtilities = 0;
  let fleetTools = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (MAINT_LIFTING_SCAFFOLD_KINDS.has(kind)) {
      liftingScaffolding += 1;
    } else if (MAINT_FIRE_HAZMAT_POWER_KINDS.has(kind)) {
      fireHazmatUtilities += 1;
    } else if (MAINT_FLEET_TOOLS_KINDS.has(kind)) {
      fleetTools += 1;
    }
  }

  return {
    total: liftingScaffolding + fireHazmatUtilities + fleetTools,
    liftingScaffolding,
    fireHazmatUtilities,
    fleetTools,
  };
}

export function MantenimientoPreventivo() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const isOnline = useOnlineStatus();
  const projectId = selectedProject?.id ?? null;
  const { nodes: zkNodes = [] } = useRiskEngine();
  const maintZkSummary = useMemo(
    () => summarizeMantenimientoZkNodes(zkNodes, projectId ?? undefined),
    [zkNodes, projectId],
  );

  const { data: equipmentData, refetch } = useEquipment(projectId, { status: 'all' });
  const equipment = equipmentData?.equipment ?? [];
  const [selectedEquipmentId, setSelectedEquipmentId] = useState<string>('');
  const [reading, setReading] = useState(false);
  const [statusReloadKey, setStatusReloadKey] = useState(0);

  const selectedEquipment = equipment.find((eq) => eq.id === selectedEquipmentId) ?? null;

  if (!selectedProject || !projectId) {
    return (
      <div
        className="flex-1 w-full p-4 sm:p-6 max-w-5xl mx-auto"
        data-testid="mantenimiento-preventivo-page-empty"
      >
        <div className="rounded-2xl border border-default-token bg-surface p-8 text-center">
          <Wrench className="w-12 h-12 mx-auto mb-4 text-secondary-token" aria-hidden="true" />
          <h1 className="text-lg font-black text-primary-token uppercase tracking-tight">
            {t('maintenance.page.title', 'Mantenimiento Preventivo')}
          </h1>
          <p className="mt-2 text-sm text-secondary-token">
            {t(
              'maintenance.page.selectProject',
              'Selecciona un proyecto para ver el mantenimiento de sus equipos.',
            )}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex-1 w-full p-4 sm:p-6 max-w-5xl mx-auto space-y-4"
      data-testid="mantenimiento-preventivo-page"
    >
      <header className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-teal-500/10 text-teal-500 flex items-center justify-center border border-teal-500/20">
          <Wrench className="w-5 h-5" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-lg font-black text-primary-token uppercase tracking-tight">
            {t('maintenance.page.title', 'Mantenimiento Preventivo')}
          </h1>
          <p className="text-xs text-secondary-token">
            {t(
              'maintenance.page.subtitle',
              'Tareas de mantención por equipo, gatilladas por umbrales de horómetro. Es una guía — la decisión es del equipo.',
            )}
          </p>
        </div>
        {!isOnline && (
          <span
            className="ml-auto flex items-center gap-1 text-[11px] font-bold uppercase tracking-widest text-amber-600 dark:text-amber-400"
            data-testid="maintenance-offline-chip"
          >
            <WifiOff className="w-3 h-3" aria-hidden="true" />
            {t('common.offline', 'Sin conexión')}
          </span>
        )}
      </header>

      {maintZkSummary.total > 0 && (
        <div
          data-testid="mantenimiento-zk-summary"
          className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
        >
          <span className="font-semibold">
            Contexto ZK Activos ({maintZkSummary.total})
          </span>
          {maintZkSummary.liftingScaffolding > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Izaje/Andamios: {maintZkSummary.liftingScaffolding}
            </span>
          )}
          {maintZkSummary.fireHazmatUtilities > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              PCI/Hazmat/Energía: {maintZkSummary.fireHazmatUtilities}
            </span>
          )}
          {maintZkSummary.fleetTools > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Flota/Herramientas: {maintZkSummary.fleetTools}
            </span>
          )}
        </div>
      )}

      <section className="rounded-2xl border border-default-token bg-surface p-4">
        <label
          htmlFor="maintenance-equipment"
          className="text-[10px] font-bold uppercase tracking-widest text-secondary-token"
        >
          {t('maintenance.page.equipmentLabel', 'Equipo')}
        </label>
        <select
          id="maintenance-equipment"
          value={selectedEquipmentId}
          onChange={(e) => {
            setSelectedEquipmentId(e.target.value);
            setReading(false);
          }}
          data-testid="maintenance-equipment-select"
          className="mt-1 w-full bg-surface border border-default-token rounded-xl px-3 py-2 text-sm text-primary-token outline-none focus:border-teal-500"
        >
          <option value="">
            {t('maintenance.page.selectEquipment', '— Selecciona un equipo —')}
          </option>
          {equipment.map((eq) => (
            <option key={eq.id} value={eq.id}>
              {eq.code} · {eq.type}
            </option>
          ))}
        </select>
        {equipment.length === 0 && (
          <p className="mt-2 text-xs text-secondary-token" data-testid="maintenance-no-equipment">
            {t('maintenance.page.noEquipment', 'No hay equipos registrados en este proyecto.')}
          </p>
        )}
      </section>

      {selectedEquipment ? (
        <>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setReading(true)}
              data-testid="maintenance-open-reading"
              className="flex items-center gap-2 px-4 py-2 rounded-xl bg-teal-500 text-zinc-950 text-xs font-bold uppercase tracking-widest hover:bg-teal-400 transition-colors"
            >
              <Gauge className="w-4 h-4" aria-hidden="true" />
              {t('maintenance.page.registerReading', 'Registrar lectura de horómetro')}
            </button>
          </div>
          <HorometerStatusSection
            projectId={projectId}
            equipmentId={selectedEquipment.id}
            reloadKey={statusReloadKey}
          />
          <MaintenanceTaskList projectId={projectId} equipmentId={selectedEquipment.id} />
        </>
      ) : (
        <div
          className="rounded-2xl border border-default-token bg-surface p-8 text-center text-sm text-secondary-token"
          data-testid="maintenance-select-prompt"
        >
          {t('maintenance.page.selectPrompt', 'Selecciona un equipo para ver sus tareas de mantención.')}
        </div>
      )}

      {reading && selectedEquipment && (
        <Dialog
          open={reading}
          onClose={() => setReading(false)}
          className="fixed inset-0 z-50"
          data-testid="maintenance-reading-overlay"
        >
          <DialogPanel className="h-full overflow-y-auto bg-zinc-950">
            <DialogTitle className="sr-only">
              {t('maintenance.page.registerReading', 'Registrar lectura de horómetro')}
            </DialogTitle>
            <HorometroEntryForm
              projectId={projectId}
              equipment={selectedEquipment}
              onSubmitted={() => {
                // Refresh equipment and status after a confirmed reading.
                refetch();
                setStatusReloadKey((k) => k + 1);
              }}
              onCancel={() => setReading(false)}
            />
          </DialogPanel>
        </Dialog>
      )}
    </div>
  );
}

export default MantenimientoPreventivo;
