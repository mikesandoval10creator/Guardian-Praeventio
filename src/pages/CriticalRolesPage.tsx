// Praeventio Guard — Critical Roles page.
//
// Mounts CriticalRoleCoverageCard with real worker data from Firestore.
// Shows coverage for all critical roles in the project's industry.

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, UserCog, WifiOff } from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { useFirestoreCollection } from '../hooks/useFirestoreCollection';
import { CriticalRoleCoverageCard } from '../components/criticalRoles/CriticalRoleCoverageCard';
import {
  getRolesForIndustry,
  type WorkerProfile,
  type Industry,
} from '../services/criticalRoles/criticalRolesMap';
import { humanErrorMessage } from '../lib/humanError';
import type { Worker } from '../types';

const ACTIVE_WORKER_STATUSES = new Set(['active', 'activo', 'activa']);

/**
 * Normalize legacy Spanish/English worker status values (`active`, `activo`,
 * `activa`, case-insensitive). Missing or unknown status is treated honestly
 * as inactive.
 */
export function isWorkerStatusActive(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  return ACTIVE_WORKER_STATUSES.has(status.trim().toLowerCase());
}

/**
 * Map a Firestore `Worker` record into a `WorkerProfile` for critical-role
 * coverage. `Worker` does not carry a verified license/document registry field
 * (`requiredEPP` lists PPE gear, NOT legal licenses like `licencia_grua`), so
 * `activeDocuments` stays `[]` rather than fabricating document compliance from
 * EPP requirements.
 */
export function workerToProfile(w: Worker): WorkerProfile {
  return {
    uid: w.id,
    fullName: w.name,
    isActive: isWorkerStatusActive(w.status),
    activeTrainings: Array.isArray(w.certifications) ? w.certifications : [],
    activeDocuments: [],
    trainingsInProgress: [],
  };
}

export function CriticalRolesPage() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const isOnline = useOnlineStatus();
  const { data: workers, loading, error } = useFirestoreCollection<Worker>(
    selectedProject ? `projects/${selectedProject.id}/workers` : null,
  );

  const hasDeclaredIndustry =
    typeof selectedProject?.industry === 'string' && selectedProject.industry.trim().length > 0;
  const industry = (hasDeclaredIndustry ? selectedProject!.industry : 'construction') as Industry;
  const roles = useMemo(() => getRolesForIndustry(industry), [industry]);
  const profiles = useMemo(() => workers.map(workerToProfile), [workers]);

  if (!selectedProject) {
    return (
      <div className="flex-1 w-full p-4 sm:p-6 max-w-5xl mx-auto" data-testid="critical-roles-page-empty">
        <div className="rounded-2xl border border-default-token bg-surface p-8 text-center">
          <UserCog className="w-12 h-12 mx-auto mb-4 text-secondary-token" aria-hidden="true" />
          <h1 className="text-lg font-black text-primary-token uppercase tracking-tight">
            {t('criticalRoles.page.title', 'Roles Críticos')}
          </h1>
          <p className="mt-2 text-sm text-secondary-token">
            {t('criticalRoles.page.selectProject', 'Selecciona un proyecto para evaluar la cobertura de roles críticos.')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 w-full p-4 sm:p-6 max-w-5xl mx-auto space-y-4" data-testid="critical-roles-page">
      <header className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-xl bg-violet-500/10 text-violet-500 flex items-center justify-center border border-violet-500/20">
          <UserCog className="w-5 h-5" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-lg font-black text-primary-token uppercase tracking-tight">
            {t('criticalRoles.page.title', 'Roles Críticos')}
          </h1>
          <p className="text-xs text-secondary-token">
            {t('criticalRoles.page.subtitle', 'Cobertura de roles críticos por industria — bus factor y plan de capacitación.')}
          </p>
        </div>
        {!isOnline && (
          <span className="ml-auto flex items-center gap-1 text-[11px] font-bold uppercase tracking-widest text-amber-600 dark:text-amber-400" data-testid="critical-roles-offline-chip">
            <WifiOff className="w-3 h-3" aria-hidden="true" />
            {t('common.offline', 'Sin conexión')}
          </span>
        )}
      </header>

      {!hasDeclaredIndustry && (
        <div
          role="status"
          data-testid="critical-roles-industry-fallback"
          className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300 flex items-center gap-2"
        >
          <span className="px-2 py-0.5 rounded-md bg-amber-500/20 font-black uppercase tracking-wider text-[10px]">
            construction
          </span>
          <span>
            El proyecto no tiene industria configurada; se muestra el catálogo de construcción por defecto.
          </span>
        </div>
      )}

      {loading && (
        <div className="rounded-2xl border border-default-token bg-surface p-6 text-center text-sm text-secondary-token" data-testid="critical-roles-loading">
          {t('common.loading', 'Cargando…')}
        </div>
      )}

      {!loading && error && (
        <div
          role="alert"
          data-testid="critical-roles-error"
          className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-700 dark:text-rose-300 flex items-start gap-2.5"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{humanErrorMessage(error)}</span>
        </div>
      )}

      {!loading && !error && roles.length === 0 && (
        <div className="rounded-2xl border border-default-token bg-surface p-6 text-center text-sm text-secondary-token">
          {t('criticalRoles.page.noRoles', 'No hay roles críticos definidos para esta industria.')}
        </div>
      )}

      {!loading && !error && roles.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {roles.map((role) => (
            <CriticalRoleCoverageCard
              key={role.code}
              role={role}
              workers={profiles}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default CriticalRolesPage;
