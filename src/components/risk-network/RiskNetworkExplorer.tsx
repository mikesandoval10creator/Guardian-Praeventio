import React, { useState, useMemo, useRef, useEffect } from 'react';
import ForceGraph2D from 'react-force-graph-2d';
import { useUniversalKnowledge } from '../../contexts/UniversalKnowledgeContext';
import { NodeType, RiskNode } from '../../types';
import { getNodeColor } from '../../utils/nodeTypeUtils';
import { 
  Search, 
  Filter, 
  Maximize2, 
  Minimize2, 
  Info, 
  Link as LinkIcon,
  Clock,
  Tag,
  ChevronRight,
  X,
  Brain
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useProject } from '../../contexts/ProjectContext';
import { apiAuthHeaders } from '../../lib/apiAuth';
import { resolveEffectiveCanonicalKind } from '../../services/zettelkasten/canonicalKindAlias';

// Alpha41 ZK-5 — the TYPED edges the Zettelkasten flows persist
// (causes / mitigates / requires …) were invisible here: the graph only drew
// `node.connections`, an untyped `string[]` with no type and no direction.
// `/api/zettelkasten/edges` returns them already translated to the node ids
// this explorer holds (an edge references the raw zkNodeId while the client
// keys its nodes by the Firestore doc id — that mismatch is why they never
// showed up).
interface TypedEdge {
  source: string;
  target: string;
  type: string;
}

const EDGE_STYLE: Record<string, { color: string; label: string }> = {
  causes: { color: '#f43f5e', label: 'Causa' },
  mitigates: { color: '#10b981', label: 'Mitiga' },
  requires: { color: '#3b82f6', label: 'Requiere' },
};
const OTHER_EDGE_COLOR = '#a1a1aa';
const UNTYPED_LINK_COLOR = 'rgba(255, 255, 255, 0.1)';

export function RiskNetworkExplorer() {
  const { nodes, stats, loading } = useUniversalKnowledge();
  const { selectedProject } = useProject();
  const [typedEdges, setTypedEdges] = useState<TypedEdge[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState('');
  const [selectedNode, setSelectedNode] = useState<RiskNode | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [filterType, setFilterType] = useState<NodeType | 'All'>('All');
  const [canonicalKindFilter, setCanonicalKindFilter] = useState<string>('All');
  const fgRef = useRef<any>(null);

  // Debounce search term to prevent excessive graph re-renders
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchTerm(searchTerm);
    }, 500);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  // ZK-5 — pull this project's TYPED edges. Non-fatal on failure: the graph
  // still renders the untyped `connections`, so a flaky call never blanks it.
  useEffect(() => {
    const projectId = selectedProject?.id;
    if (!projectId) {
      setTypedEdges([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const headers = await apiAuthHeaders();
        const res = await fetch('/api/zettelkasten/edges', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ projectId }),
        });
        if (!res.ok) return;
        const data = (await res.json()) as { edges?: TypedEdge[] };
        if (!cancelled) setTypedEdges(Array.isArray(data.edges) ? data.edges : []);
      } catch {
        // Silent: untyped connections remain the fallback.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedProject?.id]);

  const availableCanonicalKinds = useMemo(() => {
    const kinds = new Set<string>();
    for (const n of nodes) {
      const effective = resolveEffectiveCanonicalKind(
        n.metadata?.canonicalKind,
        n.metadata?.flowStage,
      );
      if (effective) kinds.add(effective);
    }
    return [...kinds].sort();
  }, [nodes]);

  const graphData = useMemo(() => {
    const filteredNodes = nodes.filter(n => {
      const matchesSearch = n.title.toLowerCase().includes(debouncedSearchTerm.toLowerCase()) ||
                          (n.description || '').toLowerCase().includes(debouncedSearchTerm.toLowerCase());
      const matchesType = filterType === 'All' || n.type === filterType;
      const matchesCanonicalKind =
        canonicalKindFilter === 'All' ||
        resolveEffectiveCanonicalKind(
          n.metadata?.canonicalKind,
          n.metadata?.flowStage,
        ) === canonicalKindFilter;
      return matchesSearch && matchesType && matchesCanonicalKind;
    });

    const links: { source: string; target: string; type?: string }[] = [];
    const nodeIds = new Set(filteredNodes.map(n => n.id));

    // Typed, DIRECTED edges first — they carry the semantics (causes /
    // mitigates / requires) that `connections` cannot express.
    const typedPairs = new Set<string>();
    typedEdges.forEach(e => {
      if (!nodeIds.has(e.source) || !nodeIds.has(e.target)) return;
      links.push({ source: e.source, target: e.target, type: e.type });
      // `connections` is stored on BOTH endpoints, so suppress the mirror pair
      // as well — otherwise each typed edge would be drawn twice.
      typedPairs.add(`${e.source}|${e.target}`);
      typedPairs.add(`${e.target}|${e.source}`);
    });

    // Untyped `connections` fill in whatever the typed graph doesn't cover.
    filteredNodes.forEach(node => {
      node.connections.forEach(targetId => {
        if (!nodeIds.has(targetId)) return;
        if (typedPairs.has(`${node.id}|${targetId}`)) return;
        links.push({ source: node.id, target: targetId });
      });
    });

    return {
      nodes: filteredNodes.map(n => ({
        ...n,
        id: n.id,
        name: n.title,
        color: getNodeColor(n.type),
        val: 1 + (n.connections.length * 0.5)
      })),
      links
    };
  }, [nodes, debouncedSearchTerm, filterType, canonicalKindFilter, typedEdges]);

  // Stop simulation after 3 seconds to save battery
  useEffect(() => {
    const timer = setTimeout(() => {
      if (fgRef.current) {
        fgRef.current.d3Force('charge').strength(0);
        fgRef.current.d3Force('link').strength(0);
      }
    }, 3000);
    return () => clearTimeout(timer);
  }, [graphData]);

  const handleNodeClick = (node: any) => {
    setSelectedNode(node);
    if (fgRef.current) {
      fgRef.current.centerAt(node.x, node.y, 1000);
      fgRef.current.zoom(2, 1000);
    }
  };

  return (
    <div className={`bg-white dark:bg-zinc-950 rounded-[2.5rem] border border-zinc-200 dark:border-white/5 overflow-hidden flex flex-col transition-all duration-500 ${
      isFullscreen ? 'fixed inset-4 z-50' : 'h-[600px]'
    }`}>
      {/* Header */}
      <div className="p-6 border-b border-zinc-200 dark:border-white/5 flex flex-col md:flex-row md:items-center justify-between gap-4 bg-zinc-50 dark:bg-zinc-900/50 backdrop-blur-xl">
        <div className="flex items-center gap-4">
          <div className="w-10 h-10 rounded-xl bg-blue-500/10 flex items-center justify-center text-blue-500 border border-blue-500/20">
            <Brain className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-black text-zinc-900 dark:text-white uppercase tracking-tighter">Explorador de Conocimiento</h2>
            <p className="text-[10px] font-bold text-zinc-500 uppercase tracking-widest">Visualización de la Red Neuronal</p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-500" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar en la red..."
              className="bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl pl-9 pr-4 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 w-48 transition-all"
            />
          </div>
          <select
            value={filterType}
            onChange={(e) => setFilterType(e.target.value as any)}
            className="bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 outline-none"
          >
            <option value="All">Todos los Tipos</option>
            {Object.values(NodeType).map(type => (
              <option key={type} value={type}>{type}</option>
            ))}
          </select>
          {availableCanonicalKinds.length > 0 && (
            <select
              aria-label="Filtrar por tipo canónico"
              data-testid="rne-canonical-kind-filter"
              value={canonicalKindFilter}
              onChange={(e) => setCanonicalKindFilter(e.target.value)}
              className="bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 outline-none"
            >
              <option value="All">Todos los tipos ZK</option>
              {availableCanonicalKinds.map((kind) => (
                <option key={kind} value={kind}>{kind}</option>
              ))}
            </select>
          )}
          <button
            onClick={() => setIsFullscreen(!isFullscreen)}
            className="p-2 bg-white dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-xl text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white transition-colors"
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* Main Graph Area */}
      <div className="flex-1 relative bg-zinc-100 dark:bg-[#050505]">
        <ForceGraph2D
          ref={fgRef}
          graphData={graphData}
          nodeLabel="name"
          nodeColor="color"
          nodeRelSize={6}
          // ZK-5 — typed edges render with their semantic colour, a thicker
          // stroke and a directional arrow (from → to). Untyped `connections`
          // keep the old faint, arrow-less style so the two never look alike.
          linkWidth={(l: any) => (l.type ? 2 : 1)}
          linkColor={(l: any) =>
            l.type
              ? (EDGE_STYLE[l.type]?.color ?? OTHER_EDGE_COLOR)
              : UNTYPED_LINK_COLOR
          }
          linkDirectionalArrowLength={(l: any) => (l.type ? 4 : 0)}
          linkDirectionalArrowRelPos={1}
          linkLabel={(l: any) =>
            l.type ? (EDGE_STYLE[l.type]?.label ?? l.type) : ''
          }
          nodeCanvasObject={(node: any, ctx, globalScale) => {
            const label = node.name;
            const fontSize = 12 / globalScale;
            ctx.font = `${fontSize}px Inter`;
            const textWidth = ctx.measureText(label).width;
            const bckgDimensions = [textWidth, fontSize].map(n => n + fontSize * 0.2);

            ctx.fillStyle = 'rgba(0, 0, 0, 0.8)';
            ctx.fillRect(node.x - bckgDimensions[0] / 2, node.y - bckgDimensions[1] / 2, bckgDimensions[0], bckgDimensions[1]);

            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = node.color;
            ctx.fillText(label, node.x, node.y);

            node.__bckgDimensions = bckgDimensions;
          }}
          onNodeClick={handleNodeClick}
          backgroundColor="transparent"
        />

        {/* Legend Overlay */}
        <div className="absolute bottom-6 left-6 p-4 bg-white/80 dark:bg-zinc-900/80 backdrop-blur-md rounded-2xl border border-zinc-200 dark:border-white/10 space-y-2 pointer-events-none">
          <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-2">Leyenda de Nodos</p>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1">
            {[
              { label: 'Trabajador', color: '#10B981' },
              { label: 'Riesgo', color: '#EF4444' },
              { label: 'Máquina', color: '#3B82F6' },
              { label: 'Normativa', color: '#F59E0B' },
              { label: 'Inspección', color: '#8B5CF6' },
              { label: 'Incidente', color: '#F43F5E' },
            ].map(item => (
              <div key={item.label} className="flex items-center gap-2">
                <div className="w-2 h-2 rounded-full" style={{ backgroundColor: item.color }} />
                <span className="text-[8px] font-bold text-zinc-600 dark:text-zinc-400 uppercase">{item.label}</span>
              </div>
            ))}
          </div>

          {/* ZK-5 — typed-edge legend. Only rendered once the project actually
              has typed edges, so projects without them see no dead UI. */}
          {typedEdges.length > 0 && (
            <div className="pt-2 mt-1 border-t border-zinc-200 dark:border-white/10">
              <p className="text-[8px] font-black text-zinc-500 uppercase tracking-widest mb-2">Relaciones</p>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                {Object.entries(EDGE_STYLE).map(([type, style]) => (
                  <div key={type} className="flex items-center gap-2">
                    <div className="w-4 h-0.5 rounded" style={{ backgroundColor: style.color }} />
                    <span className="text-[8px] font-bold text-zinc-600 dark:text-zinc-400 uppercase">{style.label}</span>
                  </div>
                ))}
              </div>
              <p className="text-[8px] font-bold text-zinc-400 dark:text-zinc-500 mt-1.5">La flecha indica el sentido</p>
            </div>
          )}
        </div>

        {/* Node Detail Sidebar */}
        <AnimatePresence>
          {selectedNode && (
            <motion.div
              initial={{ x: '100%' }}
              animate={{ x: 0 }}
              exit={{ x: '100%' }}
              className="absolute top-0 right-0 h-full w-full sm:w-80 bg-white/95 dark:bg-zinc-900/95 backdrop-blur-xl border-l border-zinc-200 dark:border-white/10 p-6 overflow-y-auto shadow-2xl z-50"
            >
              <div className="flex items-center justify-between mb-6">
                <div className="flex items-center gap-2 flex-wrap">
                  <div className={`px-3 py-1 rounded-lg text-[8px] font-black uppercase tracking-widest`} style={{ backgroundColor: `${getNodeColor(selectedNode.type)}20`, color: getNodeColor(selectedNode.type) }}>
                    {selectedNode.type}
                  </div>
                  {(() => {
                    const effectiveKind = resolveEffectiveCanonicalKind(
                      selectedNode.metadata?.canonicalKind,
                      selectedNode.metadata?.flowStage,
                    );
                    return effectiveKind ? (
                      <span className="px-2 py-0.5 rounded-lg text-[9px] font-bold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                        ZK: {effectiveKind}
                      </span>
                    ) : null;
                  })()}
                </div>
                <button onClick={() => setSelectedNode(null)} className="text-zinc-500 hover:text-zinc-900 dark:hover:text-white">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <h3 className="text-xl font-black text-zinc-900 dark:text-white uppercase tracking-tight mb-2">{selectedNode.title}</h3>
              <p className="text-sm text-zinc-600 dark:text-zinc-400 leading-relaxed mb-6">{selectedNode.description}</p>

              <div className="space-y-6">
                <div>
                  <h4 className="text-[10px] font-black text-zinc-500 uppercase tracking-widest mb-3 flex items-center gap-2">
                    <Tag className="w-3 h-3" /> Etiquetas
                  </h4>
                  <div className="flex flex-wrap gap-2">
                    {selectedNode.tags.map(tag => (
                      <span key={tag} className="px-2 py-1 bg-zinc-100 dark:bg-white/5 border border-zinc-200 dark:border-white/10 rounded-md text-[9px] font-bold text-zinc-700 dark:text-zinc-300 uppercase">
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>

                <div>
                  <h4 className="text-[10px] font-black text-zinc-500 uppercase tracking-widest mb-3 flex items-center gap-2">
                    <LinkIcon className="w-3 h-3" /> Conexiones ({selectedNode.connections.length})
                  </h4>
                  <div className="space-y-2">
                    {nodes.filter(n => selectedNode.connections.includes(n.id)).map(conn => (
                      <button
                        key={conn.id}
                        onClick={() => handleNodeClick(conn)}
                        className="w-full flex items-center justify-between p-3 bg-zinc-50 dark:bg-white/5 border border-zinc-200 dark:border-white/5 rounded-xl hover:bg-zinc-100 dark:hover:bg-white/10 transition-all group"
                      >
                        <div className="flex items-center gap-3">
                          <div className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: getNodeColor(conn.type) }} />
                          <span className="text-[10px] font-bold text-zinc-700 dark:text-zinc-300 uppercase truncate max-w-[140px]">{conn.title}</span>
                        </div>
                        <ChevronRight className="w-3 h-3 text-zinc-400 dark:text-zinc-600 group-hover:text-zinc-900 dark:group-hover:text-white transition-colors" />
                      </button>
                    ))}
                  </div>
                </div>

                <div className="pt-6 border-t border-zinc-200 dark:border-white/5">
                  <div className="flex items-center gap-2 text-[9px] text-zinc-500 font-bold uppercase">
                    <Clock className="w-3 h-3" />
                    Actualizado: {new Date(selectedNode.updatedAt).toLocaleDateString()}
                  </div>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
