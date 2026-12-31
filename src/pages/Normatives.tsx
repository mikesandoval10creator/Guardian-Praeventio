import React, { useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { logger } from '../utils/logger';
import { Iso45001Catalog } from '../components/regulatory/Iso45001Catalog';
import { motion } from 'framer-motion';
import { 
  Book, 
  Search, 
  ExternalLink, 
  FileText, 
  ShieldCheck, 
  AlertTriangle,
  Download,
  Filter,
  Bookmark,
  WifiOff
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useFirestoreCollection } from '../hooks/useFirestoreCollection';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import type { RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { suggestNormativesWithAI, downloadSpecificNormative } from '../services/geminiService';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { useToast } from '../hooks/useToast';
import { ToastContainer } from '../components/shared/ToastContainer';
import { apiAuthHeader } from '../lib/apiAuth';
import { NativeNormativeSearch } from '../components/normativa/NativeNormativeSearch';
import { McpProjectPanel } from '../components/mcp/McpProjectPanel';

interface Normative {
  id: string;
  title: string;
  code: string;
  category: string;
  description: string;
  url?: string;
  status: 'active' | 'deprecated' | 'updated';
  lastReview: string;
}

import { get, set } from 'idb-keyval';

const NORMATIVES_MINING_GEOTECH_KINDS = new Set([
  'norma-DS-248',
  'norma-DS-248-Art-12',
  'norma-DS-248-Art-31',
  'norma-resolucion-1500-SERNAGEOMIN',
  'norma-resolucion-1500-Art-5',
  'norma-DS-132-Art-32',
  'norma-DS-132-Art-201',
  'norma-DS-132-Art-220',
  'norma-Eurocodigo-7',
  'norma-Eurocodigo-7-Sec-2',
  'norma-IEC-61400-2',
  'norma-IEC-61400-2-Cap-7',
]);

const NORMATIVES_FIRE_HAZMAT_ELEC_KINDS = new Set([
  'norma-NCh-432',
  'norma-NCh-432-Cap-5',
  'norma-NCh-1646',
  'norma-NCh-1646-Cap-3',
  'norma-NFPA-14',
  'norma-NFPA-14-Cap-7',
  'norma-NFPA-30',
  'norma-NFPA-30-Cap-9',
  'norma-DS-43-Art-22',
  'norma-DS-43-Art-46',
  'norma-DS-66-Art-43',
  'norma-DS-594-Art-23',
  'norma-DS-594-Art-41',
  'norma-NCh-Elec-4-Sec-9',
  'norma-NCh-Elec-4-Sec-13',
]);

const NORMATIVES_GOVERNANCE_HEIGHT_KINDS = new Set([
  'norma-DS-594-Art-78',
  'norma-OSHA-1926-451-b',
  'norma-OSHA-1910-146-c',
  'norma-DS-40-Art-14',
  'norma-DS-40-Art-21',
  'norma-DS-54-Art-1',
  'norma-DS-54-Art-24',
  'norma-DS-76-Art-3',
  'norma-DS-76-Art-7',
  'norma-Ley-16744-Art-66',
  'norma-Ley-16744-Art-68',
  'norma-ISO-45001-Cap-6',
  'norma-ISO-45001-Cap-8',
  'norma-ISO-45001-Cap-10',
]);

export interface NormativesZkSummary {
  total: number;
  miningGeotech: number;
  fireHazmatElec: number;
  governanceHeight: number;
}

export function summarizeNormativesZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): NormativesZkSummary {
  let miningGeotech = 0;
  let fireHazmatElec = 0;
  let governanceHeight = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (NORMATIVES_MINING_GEOTECH_KINDS.has(kind)) {
      miningGeotech += 1;
    } else if (NORMATIVES_FIRE_HAZMAT_ELEC_KINDS.has(kind)) {
      fireHazmatElec += 1;
    } else if (NORMATIVES_GOVERNANCE_HEIGHT_KINDS.has(kind)) {
      governanceHeight += 1;
    }
  }

  return {
    total: miningGeotech + fireHazmatElec + governanceHeight,
    miningGeotech,
    fireHazmatElec,
    governanceHeight,
  };
}

export function Normatives() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchTerm, setSearchTerm] = useState('');
  const [isSeeding, setIsSeeding] = useState(false);
  const { toasts, show: showToast, dismiss } = useToast();
  const [showSavedOnly, setShowSavedOnly] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [showCategoryPanel, setShowCategoryPanel] = useState(false);
  const [savedIds, setSavedIds] = useState<string[]>([]);
  
  useEffect(() => {
    const loadSaved = async () => {
      const saved = await get('savedNormatives');
      if (saved) setSavedIds(saved as string[]);
    };
    loadSaved();
  }, []);

  const { data: normatives, loading } = useFirestoreCollection<Normative>('normatives');
  const { selectedProject } = useProject();
  const { nodes: zkNodes } = useRiskEngine();
  const normativeZkSummary = useMemo(
    () => summarizeNormativesZkNodes(zkNodes, selectedProject?.id),
    [zkNodes, selectedProject?.id],
  );
  const [industryProtocols, setIndustryProtocols] = useState<any[]>([]);
  const [loadingProtocols, setLoadingProtocols] = useState(false);
  const isOnline = useOnlineStatus();
  const protocolRequest = React.useRef(0);
  const activeProjectId = selectedProject?.id;

  useEffect(() => {
    protocolRequest.current++;
    setIndustryProtocols([]);
    setLoadingProtocols(false);
    return () => { protocolRequest.current++; };
  }, [activeProjectId, selectedProject?.industry]);

  const loadIndustryProtocols = async () => {
    if (!selectedProject?.industry || !isOnline) return;
    const request = ++protocolRequest.current;
    setLoadingProtocols(true);
    try {
      // Legacy generation is explicit opt-in, never invoked on page mount/search.
      const suggestions = await suggestNormativesWithAI(selectedProject.industry);
      if (request === protocolRequest.current) setIndustryProtocols(suggestions);
    } catch (error) {
      logger.error('Error loading industry protocols', { error });
    } finally {
      if (request === protocolRequest.current) setLoadingProtocols(false);
    }
  };

  const seedNormatives = async () => {
    setIsSeeding(true);
    try {
      // 1. Trigger backend synchronization for critical laws
      const criticalLaws = [
        { id: "28650", name: "Ley 16.744" },
        { id: "14305", name: "DS 594" },
        { id: "25510", name: "DS 44/2024" }
      ];

      for (const law of criticalLaws) {
        logger.info('Syncing normative', { name: law.name });
        await downloadSpecificNormative(law.id);
      }

      // 2. Also seed UI metadata server-side so the write is audited.
      const authHeader = await apiAuthHeader();
      if (!authHeader) {
        throw new Error('Debes iniciar sesión para sincronizar la biblioteca normativa.');
      }

      const response = await fetch('/api/normatives/seed', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authHeader,
        },
      });

      if (!response.ok) {
        throw new Error(`Error sincronizando biblioteca normativa: ${response.status}`);
      }

      showToast('Biblioteca sincronizada con éxito (Vectores + Metadata auditada)', 'success');
    } catch (error) {
      logger.error('Error seeding normatives', { error });
    } finally {
      setIsSeeding(false);
    }
  };

  const toggleSave = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const newSaved = savedIds.includes(id) ? savedIds.filter(savedId => savedId !== id) : [...savedIds, id];
    setSavedIds(newSaved);
    await set('savedNormatives', newSaved);
  };

  const categories = [...new Set(normatives.map(n => n.category).filter(Boolean))];

  const filteredNormatives = normatives.filter(norm => {
    const matchesSearch = (norm.title || '').toLowerCase().includes(String(searchTerm || '').toLowerCase()) ||
                          (norm.code || '').toLowerCase().includes(String(searchTerm || '').toLowerCase()) ||
                          (norm.category || '').toLowerCase().includes(String(searchTerm || '').toLowerCase());
    const matchesSaved = showSavedOnly ? savedIds.includes(norm.id) : true;
    const matchesCategory = categoryFilter === 'all' || norm.category === categoryFilter;
    return matchesSearch && matchesSaved && matchesCategory;
  });

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8">
        <div>
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight">{t('normatives.title', 'Normativas')}</h1>
          <p className="text-[10px] sm:text-xs font-bold text-zinc-500 uppercase tracking-widest mt-1">{t('normatives.subtitle', 'Biblioteca de leyes, decretos y estándares de seguridad')}</p>
        </div>
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
          <button 
            onClick={seedNormatives}
            disabled={isSeeding || !isOnline}
            className="flex items-center justify-center gap-2 bg-elevated border border-zinc-200 dark:border-white/10 text-muted-token hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-800 px-4 py-3 sm:py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all disabled:opacity-50 w-full sm:w-auto disabled:bg-zinc-100 dark:disabled:bg-zinc-800 disabled:text-zinc-400 dark:disabled:text-zinc-500 disabled:shadow-none shadow-sm"
          >
            {!isOnline ? <WifiOff className="w-4 h-4" /> : isSeeding ? <div className="w-4 h-4 border-2 border-zinc-400 border-t-transparent rounded-full animate-spin" /> : <Download className="w-4 h-4" />}
            <span>{!isOnline ? 'Requiere Conexión' : 'Sincronizar Biblioteca'}</span>
          </button>
          <button 
            onClick={() => setShowSavedOnly(!showSavedOnly)}
            className={`flex items-center justify-center gap-2 px-4 py-3 sm:py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all shadow-sm active:scale-95 w-full sm:w-auto ${
              showSavedOnly 
                ? 'bg-emerald-500 text-white shadow-emerald-500/20' 
                : 'bg-surface text-muted-token hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-700 border border-zinc-200 dark:border-white/10'
            }`}
          >
            <Bookmark className={`w-4 h-4 ${showSavedOnly ? 'fill-current' : ''}`} />
            <span>{t('normatives.savedTab', 'Mis Guardados')}</span>
          </button>
        </div>
      </div>

      {normativeZkSummary.total > 0 && (
        <div
          data-testid="normatives-zk-summary"
          className="mb-6 flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
        >
          <span className="font-semibold">
            Anclas normativas en grafo ({normativeZkSummary.total})
          </span>
          {normativeZkSummary.miningGeotech > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Minería/Geotecnia: {normativeZkSummary.miningGeotech}
            </span>
          )}
          {normativeZkSummary.fireHazmatElec > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Incendio/Eléctrico/Sustancias: {normativeZkSummary.fireHazmatElec}
            </span>
          )}
          {normativeZkSummary.governanceHeight > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Gobernanza DS 44/ISO 45001: {normativeZkSummary.governanceHeight}
            </span>
          )}
        </div>
      )}

      {/* ISO 45001:2018 — catálogo de controles baseline. Reubicado del
          dashboard (2026-06-28): pertenece a la biblioteca de estándares de
          seguridad, no a la primera pantalla del usuario (no debe expulsar
          ni saturar la 1ra impresión). */}
      <div className="mb-8">
        <Iso45001Catalog />
      </div>

      <NativeNormativeSearch key={activeProjectId ?? 'no-project'} projectId={activeProjectId} online={isOnline} />
      <McpProjectPanel projectId={activeProjectId} online={isOnline} />

      {/* Search & Filters */}
      <div className="flex flex-col md:flex-row gap-3 mb-8">
        <div className="flex-1 relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
          <input
            type="text"
            placeholder="Buscar por título, código o categoría..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full bg-elevated border border-zinc-200 dark:border-white/10 rounded-xl py-3 sm:py-2.5 pl-10 pr-4 text-[10px] sm:text-xs text-primary-token placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition-all font-medium shadow-sm"
          />
        </div>
        <button
          onClick={() => setShowCategoryPanel(p => !p)}
          className={`flex items-center justify-center gap-2 border rounded-xl py-3 sm:py-2.5 px-6 transition-all w-full md:w-auto text-[10px] font-black uppercase tracking-widest shadow-sm ${
            showCategoryPanel || categoryFilter !== 'all'
              ? 'bg-emerald-500 border-emerald-500 text-white'
              : 'bg-elevated border-zinc-200 dark:border-white/10 text-muted-token hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-800'
          }`}
        >
          <Filter className="w-4 h-4" />
          <span>Filtrar{categoryFilter !== 'all' ? ' •' : ''}</span>
        </button>
      </div>

      {showCategoryPanel && (
        <div className="flex flex-wrap gap-2 p-4 bg-zinc-50 dark:bg-zinc-900/30 border border-zinc-200 dark:border-white/10 rounded-2xl mb-2">
          {['all', ...categories].map(cat => (
            <button
              key={cat}
              onClick={() => setCategoryFilter(cat)}
              className={`px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-widest transition-colors ${
                cat === categoryFilter ? 'bg-emerald-500 text-white' : 'bg-zinc-200 dark:bg-zinc-800 text-secondary-token hover:bg-zinc-300 dark:hover:bg-zinc-700'
              }`}
            >{cat === 'all' ? 'Todas' : cat}</button>
          ))}
        </div>
      )}

      {/* Dynamic Industry Protocols Section */}
      {selectedProject?.industry && (
        <div className="mb-8">
          <div className="flex items-center gap-3 mb-4">
            <div className="w-8 h-8 rounded-lg bg-blue-500/20 flex items-center justify-center border border-blue-500/30">
              <ShieldCheck className="w-4 h-4 text-blue-400" />
            </div>
            <div>
              <h2 className="text-lg font-bold text-primary-token">Sugerencias IA heredada: {selectedProject.industry}</h2>
              <p className="text-xs text-secondary-token">Opcional. Puede usar Gemini según la configuración del servidor; no forma parte de la búsqueda interna ni de MCP. Requiere revisión profesional.</p>
              <button type="button" onClick={loadIndustryProtocols} disabled={!isOnline || loadingProtocols} className="mt-2 rounded border px-4 py-2 disabled:opacity-50">Solicitar sugerencias IA heredada</button>
            </div>
          </div>
          
          {!isOnline ? (
            <div className="bg-zinc-50 dark:bg-zinc-900/50 border border-dashed border-zinc-300 dark:border-white/10 rounded-2xl p-8 flex flex-col items-center justify-center text-center">
              <WifiOff className="w-8 h-8 text-zinc-400 dark:text-zinc-600 mb-3" />
              <p className="text-sm font-bold text-secondary-token">Conexión requerida</p>
              <p className="text-xs text-zinc-500 mt-1">Los protocolos dinámicos por IA no están disponibles sin conexión.</p>
            </div>
          ) : loadingProtocols ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {[1, 2, 3].map(i => (
                <div key={i} className="h-32 bg-zinc-100 dark:bg-zinc-900/50 rounded-2xl border border-zinc-200 dark:border-white/5 animate-pulse" />
              ))}
            </div>
          ) : industryProtocols.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {industryProtocols.map((protocol, idx) => (
                <motion.div
                  key={idx}
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: idx * 0.1 }}
                  className="bg-gradient-to-br from-blue-50 dark:from-blue-900/20 to-white dark:to-zinc-900/50 border border-blue-200 dark:border-blue-500/20 rounded-2xl p-5 hover:border-blue-300 dark:hover:border-blue-500/40 transition-colors shadow-sm"
                >
                  <div className="flex items-start justify-between mb-3">
                    <span className="px-2 py-1 rounded-md bg-blue-100 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 text-[10px] font-black uppercase tracking-widest border border-blue-200 dark:border-blue-500/20">
                      Específico
                    </span>
                    <AlertTriangle className="w-4 h-4 text-blue-500 dark:text-blue-400" />
                  </div>
                  <h3 className="text-sm font-bold text-primary-token mb-2 line-clamp-2">{protocol.title || 'Protocolo Específico'}</h3>
                  <p className="text-xs text-secondary-token line-clamp-3">{protocol.description}</p>
                </motion.div>
              ))}
            </div>
          ) : null}
        </div>
      )}

      {/* Normatives List */}
      {loading ? (
        <div className="flex items-center justify-center py-20">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-emerald-500"></div>
        </div>
      ) : filteredNormatives.length > 0 ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {filteredNormatives.map((norm, index) => (
            <motion.div
              key={norm.id}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: index * 0.05 }}
              onClick={() => navigate(`/normatives/${norm.id}`)}
              className="bg-elevated border border-zinc-200 dark:border-white/10 rounded-2xl p-6 hover:border-emerald-500/30 dark:hover:border-emerald-500/30 transition-all group relative overflow-hidden cursor-pointer shadow-sm"
            >
              <div className="absolute top-0 right-0 p-4 flex items-center gap-2">
                <button 
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleSave(norm.id, e);
                  }}
                  className="p-2 rounded-lg hover:bg-zinc-100 dark:hover:bg-white/5 transition-colors group/bookmark"
                >
                  <Bookmark className={`w-5 h-5 ${savedIds.includes(norm.id) ? 'text-emerald-500 fill-emerald-500' : 'text-muted-token group-hover/bookmark:text-emerald-500 dark:group-hover/bookmark:text-emerald-400'}`} />
                </button>
                <span className={`px-2 py-0.5 rounded text-[8px] font-black uppercase tracking-widest ${
                  norm.status === 'active' ? 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-500' : 'bg-amber-50 dark:bg-amber-500/10 text-amber-600 dark:text-amber-500'
                }`}>
                  {norm.status === 'active' ? 'Vigente' : 'Actualizada'}
                </span>
              </div>

              <div className="flex items-start gap-4 mb-4">
                <div className="w-12 h-12 rounded-xl bg-zinc-50 dark:bg-zinc-800 flex items-center justify-center text-emerald-500 border border-zinc-200 dark:border-white/5">
                  <FileText className="w-6 h-6" />
                </div>
                <div>
                  <h3 className="font-bold text-primary-token text-lg leading-tight group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">
                    {norm.title}
                  </h3>
                  <p className="text-zinc-500 text-sm font-medium mt-1">{norm.code} · {norm.category}</p>
                </div>
              </div>

              <p className="text-secondary-token text-sm mb-6 line-clamp-3">
                {norm.description}
              </p>

              <div className="flex items-center justify-between pt-4 border-t border-zinc-200 dark:border-white/5">
                <div className="flex items-center gap-4">
                  <div className="flex items-center gap-1.5 text-zinc-500 text-[10px] font-bold uppercase tracking-wider">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                    <span>Cumplimiento</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-zinc-500 text-[10px] font-bold uppercase tracking-wider">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                    <span>Riesgos</span>
                  </div>
                </div>
                {norm.url && (
                  <a 
                    href={norm.url} 
                    target="_blank" 
                    rel="noopener noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-500 hover:text-emerald-700 dark:hover:text-emerald-400 text-sm font-bold transition-colors"
                  >
                    <span>{t('normatives.viewDocument', 'Ver Documento')}</span>
                    <ExternalLink className="w-4 h-4" />
                  </a>
                )}
              </div>
            </motion.div>
          ))}
        </div>
      ) : (
        <div className="bg-zinc-50 dark:bg-zinc-900/50 border border-dashed border-zinc-300 dark:border-white/10 rounded-3xl p-20 text-center">
          <div className="w-20 h-20 bg-surface rounded-3xl flex items-center justify-center mx-auto mb-6 shadow-sm">
            <Book className="w-10 h-10 text-zinc-400 dark:text-zinc-600" />
          </div>
          <h3 className="text-xl font-bold text-primary-token mb-2">{t('normatives.notFound', 'No se encontraron normativas')}</h3>
          <p className="text-zinc-500 max-w-md mx-auto">
            Intenta con otros términos de búsqueda o revisa la biblioteca completa de estándares de seguridad.
          </p>
        </div>
      )}
      <ToastContainer toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}
