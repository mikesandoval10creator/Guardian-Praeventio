import React, { useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { useTranslation } from "react-i18next";
import {
  Shield,
  Search,
  Plus,
  Package,
  CheckCircle2,
  AlertCircle,
  Clock,
  ArrowRight,
  X,
  UserPlus,
  ClipboardCheck,
  Sparkles,
} from "lucide-react";
import { useFirestoreCollection } from "../hooks/useFirestoreCollection";
import { useRiskEngine } from "../hooks/useRiskEngine";
import { useProject } from "../contexts/ProjectContext";
import { useFirebase } from "../contexts/FirebaseContext";
import { useTenantId } from "../hooks/useTenantId";
import { EPPItem, EPPAssignment, Worker, type RiskNode } from "../types";
import { db, serverTimestamp } from "../services/firebase";
import { collection, addDoc, where } from "firebase/firestore";
import { AssignEPPModal } from "../components/epp/AssignEPPModal";
import { EPPVerificationModal } from "../components/epp/EPPVerificationModal";
import { EppInspectionForm } from "../components/eppFlow/EppInspectionForm";
import { PendingPurchaseOrdersPanel } from "../components/eppFlow/PendingPurchaseOrdersPanel";
import { PurchaseOrderSignModal } from "../components/eppFlow/PurchaseOrderSignModal";
import type { PendingOrder } from "../hooks/useEppFlow";
import type { InventoryItem } from "../services/financialAnalytics/purchaseOrderSuggester";
import { humanErrorMessage } from "../lib/humanError";
import { logger } from "../utils/logger";
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from "../services/zettelkasten/canonicalKindAlias";

/** Elevated roles allowed to manage catalog/assignments & sign suggested OC.
 *  Mirrors the server gate `EPP_SIGN_ROLES` in src/server/routes/eppFlow.ts. */
const EPP_SIGN_ROLES = new Set(["admin", "prevencionista", "supervisor"]);

/** Page-existing replenish heuristic (mirrors the "to_replenish" stat: stock < 10). */
const REORDER_THRESHOLD = 10;

export const EPP_FLOW_ZK_STAGES = [
  { id: "epp-inspection-event", label: "Inspecciones EPP" },
  { id: "epp-item-failed", label: "Ítems con Falla" },
  { id: "inventory-adjusted", label: "Ajustes de Stock" },
  { id: "inventory-below-threshold", label: "Stock Bajo Umbral" },
  { id: "purchase-order-suggested", label: "OC Sugeridas" },
  { id: "purchase-order-signed", label: "OC Firmadas" },
  { id: "purchase-order-pdf-generated", label: "PDFs OC Generados" },
] as const;

export interface EppZkFlowSummaryItem {
  id: string;
  label: string;
  count: number;
}

export interface EppZkFlowSummary {
  items: EppZkFlowSummaryItem[];
  totalCount: number;
  activeStages: number;
}

const EPP_FLOW_STAGE_IDS = new Set<string>(EPP_FLOW_ZK_STAGES.map((s) => s.id));

export function summarizeEppZkFlowNodes(
  nodes: readonly RiskNode[],
  projectId?: string | null,
): EppZkFlowSummary {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const effective = resolveEffectiveCanonicalKind(
      node.metadata?.canonicalKind,
      node.metadata?.flowStage,
    );
    const rawKind = effective ??
      (typeof node.metadata?.sourceType === "string"
        ? node.metadata.sourceType
        : undefined);
    const resolved = rawKind ? resolveCanonicalKind(rawKind) : null;
    if (!resolved || !EPP_FLOW_STAGE_IDS.has(resolved)) {
      continue;
    }
    counts.set(resolved, (counts.get(resolved) ?? 0) + 1);
  }
  const items = EPP_FLOW_ZK_STAGES.map((stage) => ({
    id: stage.id,
    label: stage.label,
    count: counts.get(stage.id) ?? 0,
  }));
  const totalCount = items.reduce((sum, item) => sum + item.count, 0);
  const activeStages = items.filter((item) => item.count > 0).length;
  return { items, totalCount, activeStages };
}

export function EPP() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const { user, userRole, isAdmin } = useFirebase();
  const { tenantId } = useTenantId();
  const [searchTerm, setSearchTerm] = useState("");
  const [activeCategory, setActiveCategory] = useState<string>("__all__");
  const [isAdding, setIsAdding] = useState(false);
  const [isAssigning, setIsAssigning] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isInspecting, setIsInspecting] = useState(false);
  const [inspectionMsg, setInspectionMsg] = useState<string | null>(null);
  const [orderToSign, setOrderToSign] = useState<PendingOrder | null>(null);
  const [ordersRefreshKey, setOrdersRefreshKey] = useState(0);
  const [selectedItem, setSelectedItem] = useState<EPPItem | null>(null);
  const [isSubmittingItem, setIsSubmittingItem] = useState(false);
  const [addItemNotice, setAddItemNotice] = useState<string | null>(null);

  const [newItem, setNewItem] = useState({
    name: "",
    category: "",
    description: "",
    imageUrl: "",
    required: false,
    stock: 0,
  });

  useEffect(() => {
    setSelectedItem(null);
    setAddItemNotice(null);
    setInspectionMsg(null);
  }, [selectedProject?.id]);

  const { nodes: zkNodes } = useRiskEngine();

  const {
    data: eppItems,
    loading,
    error: eppItemsLoadFail,
    fromCache: eppFromCache,
    hasPendingWrites: eppHasPendingWrites,
  } = useFirestoreCollection<EPPItem>(
    selectedProject ? `projects/${selectedProject.id}/epp_items` : null,
  );

  const isWorker = userRole === "worker" && !isAdmin;

  const { data: eppAssignments, error: eppAssignmentsLoadFail } =
    useFirestoreCollection<EPPAssignment>(
      selectedProject ? `projects/${selectedProject.id}/epp_assignments` : null,
      isWorker && user ? [where("workerId", "==", user.uid)] : [],
    );

  const { data: workers, error: workersLoadFail } =
    useFirestoreCollection<Worker>(
      selectedProject ? `projects/${selectedProject.id}/workers` : null,
    );

  const loadNotice = useMemo(() => {
    const first = eppItemsLoadFail ?? eppAssignmentsLoadFail ?? workersLoadFail;
    return first ? humanErrorMessage(first) : null;
  }, [eppItemsLoadFail, eppAssignmentsLoadFail, workersLoadFail]);

  const categories = useMemo(
    () => [
      "__all__",
      ...new Set((eppItems || []).map((item) => item.category)),
    ],
    [eppItems],
  );

  const filteredEPP = useMemo(() => {
    const queryLower = String(searchTerm || "").toLowerCase();
    return (eppItems || []).filter((item) => {
      const matchesSearch =
        (item.name || "").toLowerCase().includes(queryLower) ||
        (item.description || "").toLowerCase().includes(queryLower);
      const matchesCategory =
        activeCategory === "__all__" || item.category === activeCategory;
      return matchesSearch && matchesCategory;
    });
  }, [eppItems, searchTerm, activeCategory]);

  const eppStats = useMemo(() => {
    const items = eppItems || [];
    const assignments = eppAssignments || [];
    const thresholdMs = Date.now() + 30 * 24 * 60 * 60 * 1000;
    return {
      inStock: items.reduce((acc, item) => acc + (item.stock || 0), 0),
      toReplenish: items.filter((item) => (item.stock || 0) < REORDER_THRESHOLD)
        .length,
      expirations: assignments.filter(
        (a) =>
          a.status === "active" &&
          a.expiresAt &&
          new Date(a.expiresAt).getTime() < thresholdMs,
      ).length,
      assigned: assignments.filter((a) => a.status === "active").length,
    };
  }, [eppItems, eppAssignments]);

  const zkFlowSummary = useMemo(
    () => summarizeEppZkFlowNodes(zkNodes, selectedProject?.id),
    [zkNodes, selectedProject?.id],
  );

  // ── EPP inspection wiring (Bloque 4.2) ──────────────────────────────────
  // Derive the inspection inputs from the REAL Firestore EPP catalog. Each
  // catalog row maps id→itemId, category→kind, name→label. Inventory is
  // grouped by category using the real `stock` field; the replenish threshold
  // reuses the page's existing `< 10` heuristic (no fabricated value).
  const inspectionCatalog = useMemo(
    () =>
      (eppItems || []).map((item) => ({
        itemId: item.id,
        kind: item.category || "general",
        label: item.name,
      })),
    [eppItems],
  );

  const inventoryByKind = useMemo<Record<string, InventoryItem>>(() => {
    const acc: Record<string, InventoryItem> = {};
    for (const item of eppItems || []) {
      const kind = item.category || "general";
      const prev = acc[kind];
      const stock = item.stock || 0;
      if (prev) {
        prev.currentStock += stock;
      } else {
        acc[kind] = {
          kind,
          currentStock: stock,
          reorderThreshold: REORDER_THRESHOLD,
          // No real consumption-history source → 0 (honest). Only affects the
          // optional purchase-order coverage sizing, not the inspection record.
          expectedConsumptionPerMonth: 0,
        };
      }
    }
    return acc;
  }, [eppItems]);

  // The worker being inspected is the logged-in user (worker self-report) or,
  // for an admin without a worker identity, still recorded against their uid.
  const workerUid = user?.uid ?? "";
  const canInspect =
    Boolean(selectedProject) &&
    Boolean(tenantId) &&
    Boolean(workerUid) &&
    inspectionCatalog.length > 0;

  // Only elevated roles manage catalog/assignments and sign suggested OC.
  // The server enforces this too (403 forbidden_role).
  const canManageCatalog =
    Boolean(selectedProject) && (isAdmin || EPP_SIGN_ROLES.has(userRole));
  const canSignOrders = canManageCatalog && Boolean(tenantId);

  const handleAddItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProject || !canManageCatalog || isSubmittingItem) return;

    setIsSubmittingItem(true);
    setAddItemNotice(null);
    try {
      await addDoc(collection(db, `projects/${selectedProject.id}/epp_items`), {
        ...newItem,
        projectId: selectedProject.id,
        createdAt: serverTimestamp(),
      });
      setIsAdding(false);
      setNewItem({
        name: "",
        category: "",
        description: "",
        imageUrl: "",
        required: false,
        stock: 0,
      });
    } catch (err) {
      logger.error("Error adding EPP item:", err);
      setAddItemNotice(humanErrorMessage(err));
    } finally {
      setIsSubmittingItem(false);
    }
  };

  if (!selectedProject) {
    return (
      <div
        data-testid="epp-no-project"
        className="p-6 max-w-3xl mx-auto text-center"
      >
        <div className="rounded-3xl border border-default-token bg-elevated p-8">
          <Shield className="w-12 h-12 text-emerald-500 mx-auto mb-4" aria-hidden="true" />
          <h1 className="text-xl font-black text-primary-token uppercase tracking-tight">
            {t("epp.title")}
          </h1>
          <p className="mt-2 text-sm text-secondary-token">
            Selecciona un proyecto para gestionar el catálogo y las inspecciones de EPP.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8 w-full overflow-hidden box-border">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
        <div>
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight">
            {t("epp.title")}
          </h1>
          <p className="text-[10px] sm:text-xs font-bold text-zinc-500 uppercase tracking-[0.2em] sm:tracking-[0.3em] mt-2">
            {t("epp.subtitle")}
          </p>
        </div>
        <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2 sm:gap-3">
          <div className="bg-elevated border border-zinc-200 dark:border-white/10 rounded-xl sm:rounded-2xl px-3 sm:px-4 py-2 flex items-center justify-between sm:justify-start gap-3 w-full sm:w-auto shadow-sm">
            <div className="flex items-center gap-2 sm:gap-3">
              <div className="w-6 h-6 sm:w-8 sm:h-8 rounded-md sm:rounded-lg bg-emerald-50 dark:bg-emerald-500/10 flex items-center justify-center border border-emerald-100 dark:border-emerald-500/20 shrink-0">
                <Package className="w-3 h-3 sm:w-4 sm:h-4 text-emerald-600 dark:text-emerald-500" />
              </div>
              <div>
                <p className="text-[9px] sm:text-[10px] font-black text-zinc-500 uppercase tracking-widest leading-tight">
                  {t("epp.total_items")}
                </p>
                <p className="text-xs sm:text-sm font-bold text-primary-token mt-0.5">
                  {eppItems?.length || 0}
                </p>
              </div>
            </div>
          </div>
          <button
            onClick={() => setIsInspecting((v) => !v)}
            disabled={!canInspect}
            data-testid="epp-inspect-toggle"
            aria-expanded={isInspecting}
            className="bg-teal-600 text-white px-4 py-3 sm:py-3 rounded-xl sm:rounded-2xl text-[10px] sm:text-xs font-black uppercase tracking-widest hover:bg-teal-700 transition-all shadow-xl shadow-teal-500/20 flex items-center justify-center gap-2 border border-teal-400/20 w-full sm:w-auto disabled:opacity-50"
          >
            <ClipboardCheck className="w-4 h-4" />
            <span>{t("epp.inspect")}</span>
          </button>
          <button
            onClick={() => setIsVerifying(true)}
            className="bg-gradient-to-r from-emerald-500 to-teal-500 dark:from-emerald-600 dark:to-teal-600 text-white px-4 py-3 sm:py-3 rounded-xl sm:rounded-2xl text-[10px] sm:text-xs font-black uppercase tracking-widest hover:from-emerald-600 hover:to-teal-600 dark:hover:from-emerald-500 dark:hover:to-teal-500 transition-all shadow-xl shadow-emerald-500/20 flex items-center justify-center gap-2 border border-emerald-400/20 w-full sm:w-auto"
          >
            <Sparkles className="w-4 h-4" />
            <span>{t("epp.verify_ai")}</span>
          </button>
          {canManageCatalog && (
            <div className="flex gap-2 w-full sm:w-auto">
              <button
                type="button"
                data-testid="epp-assign-btn"
                onClick={() => setIsAssigning(true)}
                className="bg-zinc-100 dark:bg-zinc-800 text-primary-token px-4 py-3 sm:py-3 rounded-xl sm:rounded-2xl text-[10px] sm:text-xs font-black uppercase tracking-widest hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-all shadow-sm flex items-center justify-center gap-2 border border-zinc-200 dark:border-white/10 flex-1 sm:flex-none"
              >
                <UserPlus className="w-4 h-4" />
                <span>{t("epp.assign_epp")}</span>
              </button>
              <button
                type="button"
                data-testid="epp-add-btn"
                onClick={() => {
                  setAddItemNotice(null);
                  setIsAdding(true);
                }}
                className="bg-zinc-900 dark:bg-white text-white dark:text-black px-4 py-3 sm:py-3 rounded-xl sm:rounded-2xl text-[10px] sm:text-xs font-black uppercase tracking-widest hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-all shadow-xl shadow-zinc-900/20 dark:shadow-white/5 flex items-center justify-center gap-2 flex-1 sm:flex-none"
              >
                <Plus className="w-4 h-4" />
                <span className="hidden sm:inline">
                  {t("epp.add_to_catalog")}
                </span>
                <span className="sm:hidden">{t("epp.add")}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {loadNotice && (
        <div
          role="alert"
          data-testid="epp-load-notice"
          className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs font-bold text-rose-700 dark:text-rose-200"
        >
          {loadNotice}
        </div>
      )}

      {eppFromCache && (
        <div
          role="status"
          data-testid="epp-cache-stale-warning"
          className="rounded-2xl border border-amber-300 bg-amber-50 p-3 text-xs font-bold text-amber-800 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-100"
        >
          Catálogo EPP posiblemente desactualizado: Firestore lo está sirviendo
          desde caché local por señal baja o sin conexión. Verifica stock/EPP
          vigente antes de tomar decisiones críticas.
        </div>
      )}

      {eppHasPendingWrites && (
        <div
          role="status"
          data-testid="epp-pending-writes-warning"
          className="rounded-2xl border border-sky-300 bg-sky-50 p-3 text-xs font-bold text-sky-800 dark:border-sky-700 dark:bg-sky-900/30 dark:text-sky-100"
        >
          Hay cambios EPP pendientes de sincronizar con Firestore.
        </div>
      )}

      {/* Stats Grid */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 sm:gap-4">
        {[
          {
            label: t("epp.in_stock"),
            value: eppStats.inStock.toString(),
            icon: CheckCircle2,
            color: "text-emerald-500",
            bg: "bg-emerald-500/10",
          },
          {
            label: t("epp.to_replenish"),
            value: eppStats.toReplenish.toString(),
            icon: AlertCircle,
            color: "text-amber-500",
            bg: "bg-amber-500/10",
          },
          {
            label: t("epp.expirations"),
            value: eppStats.expirations.toString(),
            icon: Clock,
            color: "text-red-500",
            bg: "bg-red-500/10",
          },
          {
            label: t("epp.assigned"),
            value: eppStats.assigned.toString(),
            icon: Shield,
            color: "text-blue-500",
            bg: "bg-blue-500/10",
          },
        ].map((stat, i) => (
          <motion.div
            key={i}
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: i * 0.1 }}
            className="bg-elevated border border-zinc-200 dark:border-white/5 rounded-2xl sm:rounded-3xl p-4 sm:p-6 flex items-center gap-3 sm:gap-4 group hover:border-zinc-300 dark:hover:border-white/10 transition-all shadow-sm"
          >
            <div
              className={`w-10 h-10 sm:w-12 sm:h-12 rounded-xl sm:rounded-2xl ${stat.bg} flex items-center justify-center border border-white/5 shrink-0`}
            >
              <stat.icon className={`w-5 h-5 sm:w-6 sm:h-6 ${stat.color}`} />
            </div>
            <div>
              <p className="text-[9px] sm:text-[10px] font-black text-zinc-500 uppercase tracking-widest leading-tight">
                {stat.label}
              </p>
              <p className="text-lg sm:text-xl font-black text-primary-token tracking-tight mt-0.5">
                {stat.value}
              </p>
            </div>
          </motion.div>
        ))}
      </div>

      {/* EPP Inspection (Bloque 4.2) — worker reports OK/warning/failed per item;
          persists a real ZK inspection record + inventory adjustment via the
          eppFlow router. No supplier-cost catalog exists as real data, so the
          optional purchase-order suggestion is intentionally absent (not faked). */}
      {inspectionMsg && (
        <div
          role="status"
          data-testid="epp-inspection-result"
          className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs font-bold text-emerald-800 dark:border-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-100"
        >
          {inspectionMsg}
        </div>
      )}
      <AnimatePresence>
        {isInspecting && canInspect && selectedProject && tenantId && (
          <motion.section
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            data-testid="epp-inspection-section"
            className="overflow-hidden"
          >
            <EppInspectionForm
              projectId={selectedProject.id}
              tenantId={tenantId}
              workerUid={workerUid}
              reportedByUid={workerUid}
              catalog={inspectionCatalog}
              inventoryByKind={inventoryByKind}
              supplierCatalog={[]}
              leadTimeDaysBySupplier={{}}
              onSubmitted={(result) => {
                setInspectionMsg(
                  result.suggestedOrder
                    ? t(
                        "epp.inspect_submitted_with_order",
                        "Inspección registrada. Se sugirió una orden de compra para revisión.",
                      )
                    : t(
                        "epp.inspect_submitted",
                        "Inspección registrada correctamente.",
                      ),
                );
                setIsInspecting(false);
              }}
              onError={(msg) => setInspectionMsg(msg)}
            />
          </motion.section>
        )}
      </AnimatePresence>

      {/* Pending purchase orders (Bloque 4.2) — admins/prevencionistas review +
          sign suggested OC. Real data: the server reads the persisted ZK
          `purchase-order-suggested` nodes (cross-process), honest empty-state
          when there are none. NOT tier-gated (procurement is management, but
          the panel is read+sign for elevated roles only). */}
      {canSignOrders && selectedProject && tenantId && (
        <PendingPurchaseOrdersPanel
          key={`${selectedProject.id}:${ordersRefreshKey}`}
          projectId={selectedProject.id}
          onReviewOrder={(order) => setOrderToSign(order)}
        />
      )}

      {/* Trazabilidad ZK — Flujo EPP (7 etapas canónicas) */}
      <section
        data-testid="epp-zk-flow-summary"
        className="rounded-2xl border border-default-token bg-elevated p-4 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] font-black uppercase tracking-widest text-zinc-500">
            Trazabilidad ZK · Flujo EPP
          </p>
          <span className="text-xs font-bold text-secondary-token">
            {zkFlowSummary.activeStages}/7 etapas activas · {zkFlowSummary.totalCount} nodos
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          {zkFlowSummary.items.map((stage) => (
            <span
              key={stage.id}
              data-testid={`epp-zk-stage-${stage.id}`}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider ${
                stage.count > 0
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-default-token bg-zinc-50/50 dark:bg-black/20 text-zinc-400"
              }`}
            >
              <span>{stage.label}</span>
              <span className="font-mono">{stage.count}</span>
            </span>
          ))}
        </div>
      </section>

      {/* Filters */}
      <div className="flex flex-col md:flex-row gap-3 sm:gap-4">
        <div className="flex-1 relative">
          <Search className="absolute left-3 sm:left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
          <input
            type="text"
            placeholder={t("epp.search_placeholder")}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full bg-elevated border border-zinc-200 dark:border-white/10 rounded-xl sm:rounded-2xl py-3 sm:py-4 pl-10 sm:pl-12 pr-4 text-xs sm:text-sm text-primary-token focus:outline-none focus:ring-2 focus:ring-emerald-500/50 transition-all shadow-sm"
          />
        </div>
        <div className="flex gap-2 overflow-x-auto no-scrollbar pb-2 md:pb-0">
          {categories.map((cat) => (
            <button
              key={cat}
              onClick={() => setActiveCategory(cat)}
              className={`px-4 sm:px-6 py-3 sm:py-4 rounded-xl sm:rounded-2xl text-[10px] sm:text-xs font-black uppercase tracking-widest transition-all whitespace-nowrap border ${
                activeCategory === cat
                  ? "bg-emerald-500 text-white border-emerald-500 shadow-lg shadow-emerald-500/20"
                  : "bg-elevated text-zinc-500 border-zinc-200 dark:border-white/5 hover:border-zinc-300 dark:hover:border-white/10 hover:text-zinc-900 dark:hover:text-white shadow-sm"
              }`}
            >
              {cat === "__all__" ? t("epp.all") : cat}
            </button>
          ))}
        </div>
      </div>

      {/* Catalog Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-6">
        {filteredEPP.map((item, index) => (
          <motion.div
            key={item.id}
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ delay: index * 0.05 }}
            className="bg-elevated border border-zinc-200 dark:border-white/5 rounded-3xl sm:rounded-[2.5rem] p-4 sm:p-6 group hover:border-emerald-500/30 transition-all relative overflow-hidden flex flex-col shadow-sm"
          >
            <div className="absolute top-0 right-0 p-4 sm:p-6">
              <div
                className={`w-2 h-2 rounded-full ${item.required ? "bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.5)]" : "bg-zinc-300 dark:bg-zinc-700"}`}
              />
            </div>

            <div className="aspect-square rounded-2xl sm:rounded-3xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200 dark:border-white/5 mb-4 sm:mb-6 flex items-center justify-center overflow-hidden group-hover:scale-105 transition-transform duration-500">
              <img
                src={item.imageUrl || undefined}
                alt={item.name}
                className="w-3/4 h-3/4 object-contain opacity-80 group-hover:opacity-100 transition-opacity"
                referrerPolicy="no-referrer"
              />
            </div>

            <div className="space-y-2 sm:space-y-3 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[9px] sm:text-[10px] font-black text-emerald-600 dark:text-emerald-500 uppercase tracking-widest bg-emerald-50 dark:bg-emerald-500/10 px-2 py-1 rounded-md border border-emerald-100 dark:border-emerald-500/20">
                  {item.category}
                </span>
                {eppFromCache && (
                  <span
                    data-testid={`epp-cache-stale-item:${item.id}`}
                    className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[9px] font-black uppercase tracking-widest text-amber-700 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200"
                  >
                    <AlertCircle className="h-3 w-3" aria-hidden="true" />
                    Posiblemente desactualizado
                  </span>
                )}
              </div>
              <h3 className="text-base sm:text-lg font-black text-primary-token uppercase tracking-tight leading-tight">
                {item.name}
              </h3>
              <p className="text-xs sm:text-sm text-zinc-500 line-clamp-2 leading-relaxed">
                {item.description}
              </p>
            </div>

            <div className="mt-4 sm:mt-6 pt-4 sm:pt-6 border-t border-zinc-200 dark:border-white/5 flex items-center justify-between">
              <div className="flex flex-col">
                <span className="text-[9px] sm:text-[10px] font-black text-zinc-500 dark:text-zinc-600 uppercase tracking-widest">
                  {t("epp.stock_available")}
                </span>
                <span className="text-xs sm:text-sm font-bold text-primary-token mt-0.5">
                  {item.stock || 0} {t("epp.units_short")}
                </span>
              </div>
              <button
                type="button"
                data-testid={`epp-card-detail-${item.id}`}
                aria-label={`Ver detalle de ${item.name}`}
                onClick={() => setSelectedItem(item)}
                className="w-8 h-8 sm:w-10 sm:h-10 rounded-lg sm:rounded-xl bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center text-zinc-400 hover:text-white hover:bg-emerald-500 transition-all group/btn"
              >
                <ArrowRight className="w-4 h-4 sm:w-5 sm:h-5 group-hover/btn:translate-x-1 transition-transform" />
              </button>
            </div>
          </motion.div>
        ))}
      </div>

      {filteredEPP.length === 0 && !loading && (
        <div className="text-center py-12 sm:py-20 bg-zinc-50 dark:bg-zinc-900/20 rounded-3xl sm:rounded-[3rem] border border-dashed border-zinc-200 dark:border-white/5 px-4">
          <Shield className="w-12 h-12 sm:w-16 sm:h-16 text-zinc-300 dark:text-zinc-800 mx-auto mb-4 sm:mb-6" />
          <h3 className="text-lg sm:text-xl font-black text-primary-token uppercase tracking-tight">
            {t("epp.empty_title")}
          </h3>
          <p className="text-zinc-500 text-xs sm:text-sm mt-2 uppercase tracking-widest font-bold">
            {t("epp.empty_subtitle")}
          </p>
        </div>
      )}

      {/* Add EPP Modal */}
      <AnimatePresence>
        {isAdding && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-surface border border-zinc-200 dark:border-white/10 rounded-3xl p-6 w-full max-w-md relative max-h-[90vh] overflow-y-auto custom-scrollbar shadow-2xl"
            >
              <button
                onClick={() => setIsAdding(false)}
                className="absolute top-4 right-4 text-muted-token hover:text-zinc-900 dark:hover:text-white transition-colors"
              >
                <X className="w-6 h-6" />
              </button>

              <h2 className="text-2xl font-black text-primary-token uppercase tracking-tight mb-6">
                {t("epp.add_modal_title")}
              </h2>

              <form onSubmit={handleAddItem} className="space-y-4">
                {addItemNotice && (
                  <div
                    role="alert"
                    data-testid="epp-add-notice"
                    className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs font-bold text-rose-700 dark:text-rose-200"
                  >
                    {addItemNotice}
                  </div>
                )}
                <div>
                  <label className="block text-xs font-bold text-muted-token uppercase tracking-widest mb-2">
                    {t("epp.field_name")}
                  </label>
                  <input
                    type="text"
                    required
                    value={newItem.name}
                    onChange={(e) =>
                      setNewItem({ ...newItem, name: e.target.value })
                    }
                    className="w-full bg-zinc-50 dark:bg-zinc-800 border border-zinc-200 dark:border-white/5 rounded-xl px-4 py-3 text-primary-token focus:outline-none focus:ring-2 focus:ring-emerald-500/50 shadow-sm"
                    placeholder={t("epp.placeholder_name")}
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-muted-token uppercase tracking-widest mb-2">
                    {t("epp.field_category")}
                  </label>
                  <input
                    type="text"
                    required
                    value={newItem.category}
                    onChange={(e) =>
                      setNewItem({ ...newItem, category: e.target.value })
                    }
                    className="w-full bg-zinc-50 dark:bg-zinc-800 border border-zinc-200 dark:border-white/5 rounded-xl px-4 py-3 text-primary-token focus:outline-none focus:ring-2 focus:ring-emerald-500/50 shadow-sm"
                    placeholder={t("epp.placeholder_category")}
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-muted-token uppercase tracking-widest mb-2">
                    {t("epp.field_description")}
                  </label>
                  <textarea
                    required
                    value={newItem.description}
                    onChange={(e) =>
                      setNewItem({ ...newItem, description: e.target.value })
                    }
                    className="w-full bg-zinc-50 dark:bg-zinc-800 border border-zinc-200 dark:border-white/5 rounded-xl px-4 py-3 text-primary-token focus:outline-none focus:ring-2 focus:ring-emerald-500/50 resize-none h-24 shadow-sm"
                    placeholder={t("epp.placeholder_description")}
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-muted-token uppercase tracking-widest mb-2">
                      {t("epp.field_initial_stock")}
                    </label>
                    <input
                      type="number"
                      required
                      min="0"
                      value={newItem.stock}
                      onChange={(e) =>
                        setNewItem({
                          ...newItem,
                          stock: parseInt(e.target.value) || 0,
                        })
                      }
                      className="w-full bg-zinc-50 dark:bg-zinc-800 border border-zinc-200 dark:border-white/5 rounded-xl px-4 py-3 text-primary-token focus:outline-none focus:ring-2 focus:ring-emerald-500/50 shadow-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-muted-token uppercase tracking-widest mb-2">
                      {t("epp.field_image_url")}
                    </label>
                    <input
                      type="url"
                      value={newItem.imageUrl}
                      onChange={(e) =>
                        setNewItem({ ...newItem, imageUrl: e.target.value })
                      }
                      className="w-full bg-zinc-50 dark:bg-zinc-800 border border-zinc-200 dark:border-white/5 rounded-xl px-4 py-3 text-primary-token focus:outline-none focus:ring-2 focus:ring-emerald-500/50 shadow-sm"
                      placeholder="https://..."
                    />
                  </div>
                </div>

                <div className="flex items-center gap-3 pt-2">
                  <input
                    type="checkbox"
                    id="required"
                    checked={newItem.required}
                    onChange={(e) =>
                      setNewItem({ ...newItem, required: e.target.checked })
                    }
                    className="w-5 h-5 rounded border-zinc-300 dark:border-white/10 bg-zinc-50 dark:bg-zinc-800 text-emerald-500 focus:ring-emerald-500/50 focus:ring-offset-white dark:focus:ring-offset-zinc-900"
                  />
                  <label
                    htmlFor="required"
                    className="text-sm font-bold text-primary-token"
                  >
                    {t("epp.required")}
                  </label>
                </div>

                <button
                  type="submit"
                  disabled={isSubmittingItem}
                  data-testid="epp-add-submit"
                  className="w-full bg-emerald-500 text-white font-black uppercase tracking-widest py-4 rounded-xl hover:bg-emerald-600 transition-colors mt-6 shadow-lg shadow-emerald-500/20 disabled:opacity-60"
                >
                  {isSubmittingItem ? "Guardando…" : t("epp.save_item")}
                </button>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* EPP Detail Modal */}
      <AnimatePresence>
        {selectedItem && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              data-testid="epp-detail-modal"
              className="bg-surface border border-zinc-200 dark:border-white/10 rounded-3xl p-6 w-full max-w-md relative shadow-2xl space-y-4"
            >
              <button
                type="button"
                aria-label="Cerrar detalle de EPP"
                onClick={() => setSelectedItem(null)}
                className="absolute top-4 right-4 text-muted-token hover:text-zinc-900 dark:hover:text-white transition-colors"
              >
                <X className="w-6 h-6" />
              </button>

              <div className="space-y-1 pr-8">
                <span className="text-[10px] font-black text-emerald-600 dark:text-emerald-500 uppercase tracking-widest">
                  {selectedItem.category}
                </span>
                <h2 className="text-xl font-black text-primary-token uppercase tracking-tight">
                  {selectedItem.name}
                </h2>
                {selectedItem.required && (
                  <span className="inline-block text-[10px] font-bold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                    Obligatorio
                  </span>
                )}
              </div>

              <p className="text-sm text-secondary-token leading-relaxed">
                {selectedItem.description || "Sin descripción registrada."}
              </p>

              <div className="grid grid-cols-2 gap-3 pt-2">
                <div className="rounded-xl border border-default-token bg-elevated p-3">
                  <p className="text-[10px] font-black uppercase tracking-widest text-zinc-500">
                    {t("epp.stock_available")}
                  </p>
                  <p className="text-lg font-black text-primary-token mt-0.5">
                    {selectedItem.stock || 0} {t("epp.units_short")}
                  </p>
                  {(selectedItem.stock || 0) < REORDER_THRESHOLD && (
                    <p className="text-[10px] font-bold text-amber-600 dark:text-amber-400 mt-1">
                      Stock bajo umbral
                    </p>
                  )}
                </div>
                <div className="rounded-xl border border-default-token bg-elevated p-3">
                  <p className="text-[10px] font-black uppercase tracking-widest text-zinc-500">
                    {t("epp.assigned")}
                  </p>
                  <p className="text-lg font-black text-primary-token mt-0.5">
                    {(eppAssignments || []).filter(
                      (a) =>
                        a.status === "active" && a.eppItemId === selectedItem.id,
                    ).length}
                  </p>
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                {canInspect && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedItem(null);
                      setIsInspecting(true);
                    }}
                    className="flex-1 bg-teal-600 text-white py-2.5 rounded-xl text-xs font-black uppercase tracking-widest hover:bg-teal-700 transition-colors"
                  >
                    {t("epp.inspect")}
                  </button>
                )}
                {canManageCatalog && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedItem(null);
                      setIsAssigning(true);
                    }}
                    className="flex-1 bg-zinc-900 dark:bg-white text-white dark:text-black py-2.5 rounded-xl text-xs font-black uppercase tracking-widest hover:bg-zinc-800 dark:hover:bg-zinc-200 transition-colors"
                  >
                    {t("epp.assign_epp")}
                  </button>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <AssignEPPModal
        isOpen={isAssigning}
        onClose={() => setIsAssigning(false)}
        projectId={selectedProject?.id}
        eppItems={eppItems || []}
        workers={workers || []}
      />
      <EPPVerificationModal
        isOpen={isVerifying}
        onClose={() => setIsVerifying(false)}
        workers={workers || []}
        eppItems={eppItems || []}
      />

      {/* Purchase-order sign modal (Bloque 4.2) — biometric WebAuthn signature,
          never auto-pushes to the supplier (Ley 19.799). */}
      {orderToSign && selectedProject && tenantId && workerUid && (
        <PurchaseOrderSignModal
          open={Boolean(orderToSign)}
          projectId={selectedProject.id}
          tenantId={tenantId}
          order={orderToSign}
          adminUid={workerUid}
          adminName={user?.displayName ?? undefined}
          onClose={() => setOrderToSign(null)}
          onSigned={() => {
            setOrderToSign(null);
            // Force the panel to re-fetch so the signed order drops off the list.
            setOrdersRefreshKey((k) => k + 1);
          }}
          onError={(msg) => setInspectionMsg(msg)}
        />
      )}
    </div>
  );
}
