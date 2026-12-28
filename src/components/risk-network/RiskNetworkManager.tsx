import React, { useState, useMemo, useEffect } from 'react';
import { useUniversalKnowledge } from '../../contexts/UniversalKnowledgeContext';
import { useRiskEngine } from '../../hooks/useRiskEngine';
import { useProject } from '../../contexts/ProjectContext';
import { useNotifications } from '../../contexts/NotificationContext';
import { NodeType, RiskNode } from '../../types';
import { List } from 'react-window';
import {
  Plus,
  Link as LinkIcon,
  Search,
  X,
  Check,
  AlertCircle,
  Database,
  Network,
  ArrowRight,
  Tag,
  FileText,
  Loader2,
  CheckCircle2,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { humanErrorMessage } from '../../lib/humanError';
import { apiAuthHeaders } from '../../lib/apiAuth';
import {
  type EdgeType,
  type InverseEdgeType,
} from '../../services/zettelkasten/edges';

export const EDGE_TYPE_LABELS: Record<EdgeType, string> = {
  requires: 'Requiere',
  mitigates: 'Mitiga',
  references: 'Referencia',
  causes: 'Causa',
  assigned_to: 'Asignado a',
  expires_into: 'Vence en',
  generated_by: 'Generado por',
  documented_by: 'Documentado por',
  regulates: 'Regula',
  derived_from: 'Derivado de',
  // Reconciliados con ZETTELKASTEN_V2_SPEC §3 (2026-12-23).
  instance_of: 'Instancia de',
  precedes: 'Precede',
  physical_proximity: 'Cercanía física',
  // PR F5-7 — inventario página × tipo de nodo §3.3.
  inspects: 'Inspecciona',
  located_in: 'Ubicado en',
  supersedes: 'Reemplaza a',
  maintains: 'Mantiene',
  monitors: 'Monitorea',
};

const EDGE_TYPE_OPTIONS: ReadonlyArray<{ type: EdgeType; label: string }> = [
  { type: 'requires', label: EDGE_TYPE_LABELS.requires },
  { type: 'mitigates', label: EDGE_TYPE_LABELS.mitigates },
  { type: 'references', label: EDGE_TYPE_LABELS.references },
  { type: 'causes', label: EDGE_TYPE_LABELS.causes },
  { type: 'assigned_to', label: EDGE_TYPE_LABELS.assigned_to },
  { type: 'expires_into', label: EDGE_TYPE_LABELS.expires_into },
  { type: 'generated_by', label: EDGE_TYPE_LABELS.generated_by },
  { type: 'documented_by', label: EDGE_TYPE_LABELS.documented_by },
  { type: 'regulates', label: EDGE_TYPE_LABELS.regulates },
  { type: 'derived_from', label: EDGE_TYPE_LABELS.derived_from },
  { type: 'instance_of', label: EDGE_TYPE_LABELS.instance_of },
  { type: 'precedes', label: EDGE_TYPE_LABELS.precedes },
  { type: 'physical_proximity', label: EDGE_TYPE_LABELS.physical_proximity },
  { type: 'inspects', label: EDGE_TYPE_LABELS.inspects },
  { type: 'located_in', label: EDGE_TYPE_LABELS.located_in },
  { type: 'supersedes', label: EDGE_TYPE_LABELS.supersedes },
  { type: 'maintains', label: EDGE_TYPE_LABELS.maintains },
  { type: 'monitors', label: EDGE_TYPE_LABELS.monitors },
];

const EDGE_VIA_LABELS: Record<EdgeType | InverseEdgeType, string> = {
  ...EDGE_TYPE_LABELS,
  required_by: 'Requerido por',
  mitigated_by: 'Mitigado por',
  referenced_by: 'Referenciado por',
  caused_by: 'Causado por',
  assignee_of: 'Responsable de',
  derived_from_expiry_of: 'Derivado de vencimiento',
  generates: 'Genera',
  documents: 'Documenta',
  regulated_by: 'Regulado por',
  leads_to: 'Conduce a',
  has_instance: 'Tiene instancia',
  succeeds: 'Sucede a',
  physical_proximity_of: 'Cercano a',
  inspected_by: 'Inspeccionado por',
  contains: 'Contiene',
  superseded_by: 'Reemplazado por',
  maintained_by: 'Mantenido por',
  monitored_by: 'Monitoreado por',
};

interface BacklinksResponse {
  nodeId: string;
  summary: {
    totalRelated: number;
    totalIncoming: number;
    totalOutgoing: number;
    uniqueNodeCount: number;
    edgeTypeBreakdown: Record<string, number>;
  };
  topReferencing: Array<{ nodeId: string; count: number }>;
  related: Array<{
    nodeId: string;
    via: string;
    direction: 'incoming' | 'outgoing';
  }>;
}


// Allowed types in the inline node-creation form. We restrict this to the
// concepts that make sense to author manually from the Manager tab; richer
// types (Trabajador, Activo, etc.) flow in via dedicated wizards elsewhere.
const CREATABLE_NODE_TYPES: ReadonlyArray<{ value: NodeType; label: string }> = [
  { value: NodeType.RISK, label: 'Riesgo' },
  { value: NodeType.CONTROL, label: 'Control' },
  { value: NodeType.NORMATIVE, label: 'Normativa' },
  { value: NodeType.FINDING, label: 'Hallazgo' },
  { value: NodeType.WORKER, label: 'Trabajador' },
  { value: NodeType.EPP, label: 'EPP' },
];

const TITLE_MAX = 120;
const DESCRIPTION_MAX = 500;
const TAG_MAX_LENGTH = 30;
const TAG_MAX_COUNT = 10;

interface NodeFormState {
  title: string;
  description: string;
  type: NodeType;
  tagsRaw: string;
}

const EMPTY_FORM: NodeFormState = {
  title: '',
  description: '',
  type: NodeType.RISK,
  tagsRaw: '',
};

interface NodeFormErrors {
  title?: string;
  description?: string;
  tagsRaw?: string;
  project?: string;
}

function parseTags(raw: string): string[] {
  return raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

function validateForm(form: NodeFormState, hasProject: boolean): NodeFormErrors {
  const errors: NodeFormErrors = {};
  const title = form.title.trim();
  if (!title) {
    errors.title = 'El título es obligatorio.';
  } else if (title.length > TITLE_MAX) {
    errors.title = `El título no puede superar ${TITLE_MAX} caracteres.`;
  }

  if (form.description.length > DESCRIPTION_MAX) {
    errors.description = `La descripción no puede superar ${DESCRIPTION_MAX} caracteres.`;
  }

  const tags = parseTags(form.tagsRaw);
  if (tags.length > TAG_MAX_COUNT) {
    errors.tagsRaw = `Máximo ${TAG_MAX_COUNT} etiquetas (separadas por coma).`;
  } else {
    const offending = tags.find((t) => t.length > TAG_MAX_LENGTH);
    if (offending) {
      errors.tagsRaw = `Cada etiqueta debe tener máximo ${TAG_MAX_LENGTH} caracteres ("${offending.slice(0, TAG_MAX_LENGTH)}…").`;
    }
  }

  if (!hasProject) {
    errors.project = 'Selecciona un proyecto activo antes de crear un nodo.';
  }

  return errors;
}

export function RiskNetworkManager() {
  const { nodes, loading } = useUniversalKnowledge();
  const { addConnection, addNode } = useRiskEngine();
  const { selectedProject } = useProject();
  const { addNotification } = useNotifications();

  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [targetNodeId, setTargetNodeId] = useState<string | null>(null);
  const [edgeType, setEdgeType] = useState<EdgeType>('references');
  const [isLinking, setIsLinking] = useState(false);

  // Typed backlinks state for the currently selected node
  const [backlinks, setBacklinks] = useState<BacklinksResponse | null>(null);
  const [backlinksLoading, setBacklinksLoading] = useState(false);
  const [backlinksFailed, setBacklinksFailed] = useState(false);
  const [backlinksRefreshKey, setBacklinksRefreshKey] = useState(0);

  // Node-creation form state
  const [form, setForm] = useState<NodeFormState>(EMPTY_FORM);
  const [errors, setErrors] = useState<NodeFormErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);

  // Debounce search term to avoid excessive filtering
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchTerm);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  const filteredNodes = useMemo(() => {
    return nodes.filter(n =>
      n.title.toLowerCase().includes(debouncedSearch.toLowerCase()) ||
      n.type.toLowerCase().includes(debouncedSearch.toLowerCase())
    );
  }, [nodes, debouncedSearch]);

  const selectedNode = nodes.find(n => n.id === selectedNodeId);
  const targetNode = nodes.find(n => n.id === targetNodeId);
  const nodeTitleById = useMemo(
    () => new Map(nodes.map((n) => [n.id, n.title])),
    [nodes],
  );

  useEffect(() => {
    if (!selectedNodeId || !selectedProject?.id) {
      setBacklinks(null);
      setBacklinksFailed(false);
      setBacklinksLoading(false);
      return undefined;
    }

    const controller = new AbortController();
    let cancelled = false;

    const loadBacklinks = async () => {
      setBacklinksLoading(true);
      setBacklinksFailed(false);
      try {
        const headers = await apiAuthHeaders();
        const res = await fetch('/api/zettelkasten/backlinks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({
            projectId: selectedProject.id,
            nodeId: selectedNodeId,
            topK: 5,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const payload = (await res.json()) as BacklinksResponse;
        if (!cancelled) {
          setBacklinks(payload);
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return;
        }
        if (!cancelled) {
          setBacklinks(null);
          setBacklinksFailed(true);
        }
      } finally {
        if (!cancelled) {
          setBacklinksLoading(false);
        }
      }
    };

    void loadBacklinks();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [selectedNodeId, selectedProject?.id, backlinksRefreshKey]);

  const handleLink = async () => {
    if (selectedNodeId && targetNodeId && selectedNodeId !== targetNodeId) {
      await addConnection(selectedNodeId, targetNodeId, edgeType);
      setIsLinking(false);
      setTargetNodeId(null);
      setBacklinksRefreshKey((prev) => prev + 1);
    }
  };

  const handleCreateNode = async (e: React.FormEvent) => {
    e.preventDefault();
    const validationErrors = validateForm(form, Boolean(selectedProject));
    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      return;
    }
    if (!selectedProject) return; // narrowing for TS
    setErrors({});
    setIsSubmitting(true);
    try {
      const created = await addNode({
        title: form.title.trim(),
        description: form.description.trim(),
        type: form.type,
        tags: parseTags(form.tagsRaw),
        connections: [],
        metadata: {},
        projectId: selectedProject.id,
      } as Omit<RiskNode, 'id' | 'createdAt' | 'updatedAt'>);

      if (created) {
        setForm(EMPTY_FORM);
        setShowSuccess(true);
        addNotification({
          title: 'Nodo creado',
          message: `Se agregó "${created.title}" a la red de conocimiento.`,
          type: 'success',
        });
        setTimeout(() => setShowSuccess(false), 2500);
      } else {
        setErrors({ title: 'No se pudo crear el nodo. Verifica tu sesión y conexión.' });
      }
    } catch (err) {
      setErrors({ title: humanErrorMessage(err instanceof Error ? err.message : 'Error desconocido al crear el nodo.') });
    } finally {
      setIsSubmitting(false);
    }
  };

  const Row = ({ index, style }: any) => {
    const node = filteredNodes[index];
    return (
      <div style={style} className="pr-2 pb-2">
        <button
          onClick={() => setSelectedNodeId(node.id)}
          className={`w-full flex items-center justify-between p-4 rounded-2xl border transition-all h-full ${
            selectedNodeId === node.id
              ? 'bg-indigo-500/10 border-indigo-500/50'
              : 'bg-zinc-50 dark:bg-white/5 border-zinc-200 dark:border-white/5 hover:bg-zinc-100 dark:hover:bg-white/10'
          }`}
        >
          <div className="flex items-center gap-3">
            <div className={`w-2 h-2 rounded-full ${
              node.type === NodeType.RISK ? 'bg-red-500' :
              node.type === NodeType.INCIDENT ? 'bg-rose-500' :
              'bg-blue-500'
            }`} />
            <div className="text-left">
              <p className="text-[10px] font-black text-zinc-900 dark:text-white uppercase tracking-tight truncate max-w-[180px]">{node.title}</p>
              <p className="text-[8px] font-bold text-zinc-500 uppercase">{node.type}</p>
            </div>
          </div>
          {selectedNodeId === node.id && <Check className="w-4 h-4 text-indigo-500" />}
        </button>
      </div>
    );
  };

  return (
    <div className="bg-white dark:bg-zinc-900/50 border border-zinc-200 dark:border-white/10 rounded-[2.5rem] p-8 space-y-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3 sm:gap-4">
          <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl sm:rounded-2xl bg-indigo-500/10 flex items-center justify-center text-indigo-500 border border-indigo-500/20 shrink-0">
            <Network className="w-5 h-5 sm:w-6 h-6" />
          </div>
          <div>
            <h2 className="text-lg sm:text-xl font-black text-zinc-900 dark:text-white uppercase tracking-tighter">Gestor de Sinapsis</h2>
            <p className="text-[9px] sm:text-[10px] font-bold text-zinc-500 uppercase tracking-widest mt-0.5">Conecta el Conocimiento de Seguridad</p>
          </div>
        </div>

        <div className="relative w-full sm:w-auto">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar nodos..."
            className="bg-zinc-50 dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl pl-10 pr-4 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 w-full sm:w-64"
          />
        </div>
      </div>

      {/* Crear nota: inline node-creation form. Surfaces the existing
          useRiskEngine().addNode() flow as a UI affordance on the Manager
          tab so prevencionistas don't have to switch tabs to author nodes. */}
      <form
        onSubmit={handleCreateNode}
        aria-label="Formulario de creación de nodo"
        className="bg-zinc-50 dark:bg-zinc-950/50 rounded-3xl border border-zinc-200 dark:border-white/5 p-6 space-y-5"
      >
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-emerald-500/10 flex items-center justify-center text-emerald-500 border border-emerald-500/20 shrink-0">
            <Plus className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-black text-zinc-900 dark:text-white uppercase tracking-tight">Crear Nota</h3>
            <p className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest mt-0.5">Agrega un nodo al proyecto activo</p>
          </div>
        </div>

        {errors.project && (
          <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[10px] font-bold text-amber-700 dark:text-amber-400 uppercase tracking-wider flex items-center gap-2">
            <AlertCircle className="w-3.5 h-3.5" />
            {errors.project}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label htmlFor="rnm-node-title" className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
              Título <span className="text-red-500">*</span>
            </label>
            <input
              id="rnm-node-title"
              type="text"
              value={form.title}
              maxLength={TITLE_MAX + 5}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              placeholder="Ej. Caída desde altura en andamio nivel 3"
              aria-invalid={Boolean(errors.title)}
              aria-describedby={errors.title ? 'rnm-node-title-error' : undefined}
              className="w-full bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl px-3 py-2.5 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
            />
            <div className="flex items-center justify-between">
              <p id="rnm-node-title-error" className="text-[9px] font-bold text-red-500 uppercase tracking-widest">
                {errors.title || ' '}
              </p>
              <span className="text-[9px] font-bold text-zinc-500 tabular-nums">{form.title.length}/{TITLE_MAX}</span>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="rnm-node-type" className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
              Tipo
            </label>
            <select
              id="rnm-node-type"
              value={form.type}
              onChange={(e) => setForm((f) => ({ ...f, type: e.target.value as NodeType }))}
              className="w-full bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl px-3 py-2.5 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
            >
              {CREATABLE_NODE_TYPES.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <p className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest">
              <FileText className="w-2.5 h-2.5 inline mr-1" />
              Selecciona la categoría del nodo
            </p>
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="rnm-node-description" className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
            Descripción
          </label>
          <textarea
            id="rnm-node-description"
            value={form.description}
            maxLength={DESCRIPTION_MAX + 25}
            rows={3}
            onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
            placeholder="Detalle breve del nodo (opcional). Si lo dejas en blanco, la IA puede sugerir contenido."
            aria-invalid={Boolean(errors.description)}
            aria-describedby={errors.description ? 'rnm-node-description-error' : undefined}
            className="w-full bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl px-3 py-2.5 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20 resize-none"
          />
          <div className="flex items-center justify-between">
            <p id="rnm-node-description-error" className="text-[9px] font-bold text-red-500 uppercase tracking-widest">
              {errors.description || ' '}
            </p>
            <span className="text-[9px] font-bold text-zinc-500 tabular-nums">{form.description.length}/{DESCRIPTION_MAX}</span>
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="rnm-node-tags" className="text-[9px] font-black text-zinc-500 uppercase tracking-widest">
            Etiquetas
          </label>
          <input
            id="rnm-node-tags"
            type="text"
            value={form.tagsRaw}
            onChange={(e) => setForm((f) => ({ ...f, tagsRaw: e.target.value }))}
            placeholder="Ej. altura, andamio, ds-594  (separadas por coma)"
            aria-invalid={Boolean(errors.tagsRaw)}
            aria-describedby={errors.tagsRaw ? 'rnm-node-tags-error' : undefined}
            className="w-full bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl px-3 py-2.5 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
          />
          <div className="flex items-center justify-between">
            <p id="rnm-node-tags-error" className="text-[9px] font-bold text-red-500 uppercase tracking-widest">
              {errors.tagsRaw || ' '}
            </p>
            <span className="text-[9px] font-bold text-zinc-500 uppercase tracking-widest flex items-center gap-1">
              <Tag className="w-2.5 h-2.5" />
              Máx. {TAG_MAX_COUNT} etiquetas, {TAG_MAX_LENGTH} caracteres c/u
            </span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 pt-2">
          <AnimatePresence>
            {showSuccess && (
              <motion.div
                initial={{ opacity: 0, x: -8 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -8 }}
                className="flex items-center gap-2 text-[10px] font-black text-emerald-600 dark:text-emerald-400 uppercase tracking-widest"
                role="status"
              >
                <CheckCircle2 className="w-4 h-4" />
                Nodo creado
              </motion.div>
            )}
          </AnimatePresence>
          <div className="ml-auto flex items-center gap-3">
            <button
              type="button"
              onClick={() => { setForm(EMPTY_FORM); setErrors({}); }}
              disabled={isSubmitting}
              className="px-4 py-2.5 rounded-xl text-[10px] font-black uppercase tracking-widest text-zinc-500 hover:text-zinc-900 dark:hover:text-white transition-colors disabled:opacity-50"
            >
              Limpiar
            </button>
            <button
              type="submit"
              disabled={isSubmitting || !selectedProject}
              className="px-6 py-2.5 rounded-xl bg-indigo-600 disabled:bg-zinc-300 dark:disabled:bg-zinc-800 disabled:text-zinc-500 text-white text-[10px] font-black uppercase tracking-widest hover:bg-indigo-700 transition-colors flex items-center gap-2"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Guardando...
                </>
              ) : (
                <>
                  <Plus className="w-3.5 h-3.5" />
                  Crear nodo
                </>
              )}
            </button>
          </div>
        </div>
      </form>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
        {/* Node List */}
        <div className="space-y-4">
          <h3 className="text-[10px] font-black text-zinc-500 uppercase tracking-widest flex items-center gap-2">
            <Database className="w-3 h-3" /> Nodos Disponibles
          </h3>
          <div className="h-[400px]">
            <List
              style={{ height: 400, width: '100%' }}
              rowCount={filteredNodes.length}
              rowHeight={80}
              className="custom-scrollbar"
              rowComponent={Row}
              rowProps={{}}
            />
          </div>
        </div>

        {/* Connection Panel */}
        <div className="bg-zinc-50 dark:bg-zinc-950/50 rounded-3xl border border-zinc-200 dark:border-white/5 p-6 flex flex-col justify-center items-center text-center space-y-6">
          {!selectedNode ? (
            <div className="space-y-4">
              <div className="w-16 h-16 rounded-full bg-zinc-200 dark:bg-white/5 flex items-center justify-center mx-auto">
                <AlertCircle className="w-8 h-8 text-zinc-400 dark:text-zinc-700" />
              </div>
              <div>
                <p className="text-sm font-bold text-zinc-500 dark:text-zinc-400 uppercase tracking-tight">Selecciona un nodo</p>
                <p className="text-[10px] text-zinc-400 dark:text-zinc-600 uppercase tracking-widest mt-1">Para comenzar a crear conexiones</p>
              </div>
            </div>
          ) : (
            <div className="w-full space-y-8">
              <div className="flex items-center justify-center gap-6">
                <div className="p-4 bg-indigo-500/10 border border-indigo-500/20 rounded-2xl w-32">
                  <p className="text-[8px] font-black text-indigo-500 uppercase mb-1">Origen</p>
                  <p className="text-[10px] font-bold text-zinc-900 dark:text-white uppercase truncate">{selectedNode.title}</p>
                </div>
                <div className="w-12 h-px bg-zinc-300 dark:bg-zinc-800 relative">
                  <ArrowRight className="absolute -right-2 -top-1.5 w-3 h-3 text-zinc-300 dark:text-zinc-800" />
                </div>
                {targetNode ? (
                  <div className="p-4 bg-emerald-500/10 border border-emerald-500/20 rounded-2xl w-32 relative group">
                    <button
                      onClick={() => setTargetNodeId(null)}
                      className="absolute -top-2 -right-2 w-5 h-5 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-white/10 rounded-full flex items-center justify-center text-zinc-500 hover:text-zinc-900 dark:hover:text-white"
                    >
                      <X className="w-3 h-3" />
                    </button>
                    <p className="text-[8px] font-black text-emerald-500 uppercase mb-1">Destino</p>
                    <p className="text-[10px] font-bold text-zinc-900 dark:text-white uppercase truncate">{targetNode.title}</p>
                  </div>
                ) : (
                  <button
                    onClick={() => setIsLinking(true)}
                    className="p-4 bg-zinc-100 dark:bg-white/5 border border-zinc-200 dark:border-white/10 border-dashed rounded-2xl w-32 hover:bg-zinc-200 dark:hover:bg-white/10 transition-all"
                  >
                    <Plus className="w-4 h-4 text-zinc-400 dark:text-zinc-600 mx-auto mb-1" />
                    <p className="text-[8px] font-black text-zinc-400 dark:text-zinc-600 uppercase">Conectar</p>
                  </button>
                )}
              </div>

              {isLinking && (
                <div className="space-y-4">
                  <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">Selecciona el nodo destino</p>
                  <div className="grid grid-cols-2 gap-2 max-h-[200px] overflow-y-auto pr-2 custom-scrollbar">
                    {nodes.filter(n => n.id !== selectedNodeId).map(node => (
                      <button
                        key={node.id}
                        onClick={() => setTargetNodeId(node.id)}
                        className="p-3 bg-zinc-100 dark:bg-white/5 border border-zinc-200 dark:border-white/5 rounded-xl hover:border-emerald-500/30 text-left transition-all"
                      >
                        <p className="text-[9px] font-bold text-zinc-900 dark:text-white uppercase truncate">{node.title}</p>
                        <p className="text-[7px] text-zinc-500 uppercase">{node.type}</p>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="w-full space-y-1.5 text-left">
                <label htmlFor="rnm-edge-type" className="text-[9px] font-black text-zinc-500 uppercase tracking-widest block">
                  Tipo de relación
                </label>
                <select
                  id="rnm-edge-type"
                  aria-label="Tipo de relación"
                  value={edgeType}
                  onChange={(e) => setEdgeType(e.target.value as EdgeType)}
                  className="w-full bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl px-3 py-2.5 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                >
                  {EDGE_TYPE_OPTIONS.map(({ type, label }) => (
                    <option key={type} value={type}>
                      {label} ({type})
                    </option>
                  ))}
                </select>
              </div>

              <button
                disabled={!selectedNodeId || !targetNodeId}
                onClick={handleLink}
                className="w-full bg-indigo-600 disabled:bg-zinc-200 dark:disabled:bg-zinc-800 disabled:text-zinc-400 dark:disabled:text-zinc-600 text-white py-4 rounded-2xl text-xs font-black uppercase tracking-widest hover:bg-indigo-700 transition-all flex items-center justify-center gap-3"
              >
                <LinkIcon className="w-4 h-4" />
                Establecer Sinapsis
              </button>

              <div className="pt-6 border-t border-zinc-200 dark:border-white/5">
                <h4 className="text-[10px] font-black text-zinc-500 uppercase tracking-widest mb-4 text-left">Conexiones Existentes</h4>
                <div className="flex flex-wrap gap-2">
                  {selectedNode.connections.length === 0 ? (
                    <p className="text-[10px] text-zinc-400 dark:text-zinc-700 italic">Sin conexiones activas</p>
                  ) : (
                    nodes.filter(n => selectedNode.connections.includes(n.id)).map(conn => (
                      <div key={conn.id} className="px-3 py-1.5 bg-zinc-100 dark:bg-white/5 border border-zinc-200 dark:border-white/5 rounded-lg flex items-center gap-2">
                        <div className="w-1 h-1 rounded-full bg-indigo-500" />
                        <span className="text-[9px] font-bold text-zinc-500 dark:text-zinc-400 uppercase">{conn.title}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="pt-6 border-t border-zinc-200 dark:border-white/5 text-left space-y-3" data-testid="rnm-backlinks-section">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-[10px] font-black text-zinc-500 uppercase tracking-widest">
                    Referencias Tipadas (Backlinks)
                  </h4>
                  {backlinks && (
                    <div className="flex items-center gap-1.5 text-[9px] font-bold text-zinc-500">
                      <span className="px-2 py-0.5 rounded bg-zinc-100 dark:bg-white/5">
                        Entrantes: {backlinks.summary.totalIncoming}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-zinc-100 dark:bg-white/5">
                        Salientes: {backlinks.summary.totalOutgoing}
                      </span>
                    </div>
                  )}
                </div>

                {backlinksLoading ? (
                  <p className="text-[10px] text-zinc-500 flex items-center gap-1.5">
                    <Loader2 className="w-3 h-3 animate-spin" />
                    Cargando referencias...
                  </p>
                ) : backlinksFailed ? (
                  <p className="text-[10px] text-amber-600 dark:text-amber-400 italic">
                    No se pudieron cargar las referencias tipadas.
                  </p>
                ) : !backlinks || backlinks.related.length === 0 ? (
                  <p className="text-[10px] text-zinc-400 dark:text-zinc-600 italic">
                    Sin relaciones tipadas registradas.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {backlinks.topReferencing.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[9px] font-black text-zinc-400 uppercase tracking-wider">
                          Principales referentes
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {backlinks.topReferencing.map((ref) => {
                            const refTitle = nodeTitleById.get(ref.nodeId) ?? ref.nodeId;
                            const canSelect = nodeTitleById.has(ref.nodeId);
                            return (
                              <button
                                key={ref.nodeId}
                                type="button"
                                disabled={!canSelect}
                                onClick={() => canSelect && setSelectedNodeId(ref.nodeId)}
                                className="px-2.5 py-1 rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 text-[9px] font-bold flex items-center gap-1 disabled:opacity-60"
                              >
                                <span className="truncate max-w-[140px]">{refTitle}</span>
                                <span className="opacity-75">({ref.count})</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <ul className="space-y-1.5 max-h-40 overflow-y-auto pr-1 custom-scrollbar">
                      {backlinks.related.map((rel, idx) => {
                        const relatedTitle = nodeTitleById.get(rel.nodeId) ?? rel.nodeId;
                        const canSelect = nodeTitleById.has(rel.nodeId);
                        const viaLabel = EDGE_VIA_LABELS[rel.via as EdgeType | InverseEdgeType] ?? rel.via;
                        return (
                          <li key={`${rel.direction}-${rel.via}-${rel.nodeId}-${idx}`}>
                            <button
                              type="button"
                              disabled={!canSelect}
                              onClick={() => canSelect && setSelectedNodeId(rel.nodeId)}
                              className="w-full px-2.5 py-1.5 rounded-lg bg-zinc-100 dark:bg-white/5 hover:bg-zinc-200 dark:hover:bg-white/10 text-left flex items-center justify-between gap-2 disabled:opacity-70 transition-colors"
                            >
                              <span className="text-[9px] font-bold text-zinc-700 dark:text-zinc-300 truncate">
                                {rel.direction === 'incoming' ? '←' : '→'} {viaLabel}: {relatedTitle}
                              </span>
                              <span className="text-[8px] font-black uppercase text-zinc-400 shrink-0">
                                {rel.direction === 'incoming' ? 'Entrante' : 'Saliente'}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
