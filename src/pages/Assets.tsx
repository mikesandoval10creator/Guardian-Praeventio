import React, { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Truck, Boxes, ScanLine
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import type { RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { MaquinariaManager } from '../components/projects/MaquinariaManager';
import { EquipmentAdminPanel } from '../components/equipment/EquipmentAdminPanel';
import { EquipmentQRScannerEntry } from '../components/equipment/EquipmentQRScannerEntry';
import { EquipmentStatusCard } from '../components/equipment/EquipmentStatusCard';
import { useEquipment } from '../hooks/useEquipment';

// Phase 5 "make real" — Assets previously mounted ONLY MaquinariaManager, so the
// fully-built EquipmentAdminPanel (QR-registered equipment admin backed by
// listEquipmentBySite / registerEquipmentQr) was orphaned (no import → users
// could never reach it). Surface it via a tab. The worker-facing pre-use
// inspection flow (EquipmentQRScannerEntry → scan QR → checklist → audited
// record, recommend-not-operate but never blocks) was also orphaned — the
// backend (equipmentQrRouter at /api/sprint-k) was live but no page mounted the
// scan loop. Surfaced here as the "Inspección QR" tab (life-safety, FREE).
type AssetTab = 'maquinaria' | 'equipos' | 'inspeccion';

export interface AssetZkSummary {
  assets: number;
  beacons: number;
  preUseChecks: number;
  total: number;
}

export function summarizeAssetZkNodes(
  nodes: readonly RiskNode[],
  projectId?: string | null,
): AssetZkSummary {
  if (!projectId) {
    return { assets: 0, beacons: 0, preUseChecks: 0, total: 0 };
  }
  let assets = 0;
  let beacons = 0;
  let preUseChecks = 0;
  for (const node of nodes) {
    if (node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        node.metadata?.canonicalKind,
        node.metadata?.flowStage,
      ) ??
      (typeof node.metadata?.sourceType === 'string'
        ? node.metadata.sourceType
        : undefined);
    const resolved = rawKind ? resolveCanonicalKind(rawKind) : null;
    if (!resolved) continue;
    if (resolved === 'check-list-pre-uso') preUseChecks += 1;
    else if (resolved.startsWith('asset-')) assets += 1;
    else if (resolved.startsWith('beacon-ble-')) beacons += 1;
  }
  return {
    assets,
    beacons,
    preUseChecks,
    total: assets + beacons + preUseChecks,
  };
}

export function Assets() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const { nodes } = useRiskEngine();
  const [tab, setTab] = useState<AssetTab>('maquinaria');
  const { data: equipmentData } = useEquipment(selectedProject?.id ?? null);
  const firstEquipment = equipmentData?.equipment?.[0];
  const zkSummary = useMemo(
    () => summarizeAssetZkNodes(nodes, selectedProject?.id ?? null),
    [nodes, selectedProject?.id],
  );

  const tabs = [
    { id: 'maquinaria' as const, label: t('assets.tabs.maquinaria', 'Maquinaria'), icon: Truck },
    { id: 'equipos' as const, label: t('assets.tabs.equipos', 'Equipos'), icon: Boxes },
    { id: 'inspeccion' as const, label: t('assets.tabs.inspeccion', 'Inspección QR'), icon: ScanLine },
  ];

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6 sm:space-y-8">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
        <div>
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight">{t('assets.header.title', 'Gestión de Activos')}</h1>
          <p className="text-[9px] sm:text-[10px] font-bold text-muted-token uppercase tracking-[0.2em] sm:tracking-[0.3em] mt-2">
            {selectedProject
              ? `${t('assets.header.forProject', 'Maquinaria y Equipos para')}: ${selectedProject.name}`
              : t('assets.header.subtitle', 'Base de Datos Centralizada de Activos Industriales')}
          </p>
        </div>
      </div>

      {selectedProject ? (
        <>
          {zkSummary.total > 0 && (
            <div
              data-testid="assets-zk-summary"
              className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border border-default-token bg-white dark:bg-zinc-900/60 px-4 py-2.5 text-xs text-secondary-token"
            >
              <span className="font-black uppercase tracking-wider text-primary-token">
                Grafo ZK de activos:
              </span>
              <span>Activos: {zkSummary.assets}</span>
              <span>Beacons BLE: {zkSummary.beacons}</span>
              <span>Checklists pre-uso: {zkSummary.preUseChecks}</span>
            </div>
          )}

          {/* Tabs */}
          <div className="flex flex-wrap gap-2">
            {tabs.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                onClick={() => setTab(id)}
                aria-pressed={tab === id}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-black uppercase tracking-wider transition-colors border ${
                  tab === id
                    ? 'bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 border-transparent'
                    : 'bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-400 border-zinc-200 dark:border-white/10 hover:text-zinc-900 dark:hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4" aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>

          <motion.div
            key={tab}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18 }}
          >
            {tab === 'maquinaria' && <MaquinariaManager projectId={selectedProject.id} />}
            {tab === 'equipos' && (
              <div className="space-y-4">
                {firstEquipment && <EquipmentStatusCard equipment={firstEquipment} />}
                <EquipmentAdminPanel projectId={selectedProject.id} />
              </div>
            )}
            {tab === 'inspeccion' && (
              <EquipmentQRScannerEntry
                projectId={selectedProject.id}
                onClose={() => setTab('equipos')}
              />
            )}
          </motion.div>
        </>
      ) : (
        <div className="bg-white/50 dark:bg-zinc-900/50 border border-dashed border-default-token rounded-[3rem] p-20 text-center">
          <div className="w-20 h-20 bg-elevated rounded-3xl flex items-center justify-center mx-auto mb-6">
            <Truck className="w-10 h-10 text-muted-token" />
          </div>
          <h3 className="text-xl font-black text-primary-token uppercase tracking-tight">{t('assets.empty.title', 'Selecciona un Proyecto')}</h3>
          <p className="text-muted-token text-sm mt-2 uppercase tracking-widest font-bold max-w-md mx-auto">
            {t('assets.empty.message', 'Para gestionar la maquinaria y activos, primero debes seleccionar un proyecto activo desde el selector lateral.')}
          </p>
        </div>
      )}
    </div>
  );
}
