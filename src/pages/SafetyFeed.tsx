import React, { useState, useEffect, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { 
  MessageSquare, 
  Heart, 
  Share2, 
  Plus, 
  TrendingUp, 
  Shield, 
  Users, 
  Award, 
  Search,
  Filter,
  MoreVertical,
  Image as ImageIcon,
  Zap,
  CheckCircle2,
  AlertTriangle,
  Lightbulb,
  Loader2,
  Network,
  WifiOff
} from 'lucide-react';
import { useFirestoreCollection } from '../hooks/useFirestoreCollection';
import { useFirebase } from '../contexts/FirebaseContext';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { collection, addDoc, serverTimestamp, updateDoc, doc, arrayUnion, arrayRemove, where } from 'firebase/firestore';
import { db, storage, ref, uploadBytes, getDownloadURL } from '../services/firebase';
import { apiAuthHeaders } from '../lib/apiAuth';
import { SafetyPost, SafetySolution, NodeType, type RiskNode } from '../types';
import {
  resolveCanonicalKind,
  resolveEffectiveCanonicalKind,
} from '../services/zettelkasten/canonicalKindAlias';
import { analyzeFeedPostForRiskNetwork } from '../services/geminiService';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { SkeletonCard } from '../components/shared/Skeleton';
import { logger } from '../utils/logger';
import { useToast } from '../hooks/useToast';
import { ToastContainer } from '../components/shared/ToastContainer';

export function getSafetyFeedPrompt(
  displayName: string | null | undefined,
  isOnline: boolean,
): string {
  if (!isOnline) return 'Conexión requerida para publicar';
  const firstName = displayName?.trim().split(/\s+/)[0] || 'Guardián';
  return `¿Qué momento de seguridad quieres compartir hoy, ${firstName}?`;
}

const FEED_MECHANICAL_FALL_KINDS = new Set([
  'fall-from-height',
  'struck-by',
  'caught-in-between',
  'crush-event',
  'cut-laceration',
  'falling-objects',
]);

const FEED_THERMAL_ENERGY_KINDS = new Set([
  'explosion-event',
  'electric-arc-event',
  'burn-thermal',
  'burn-chemical',
  'burn-electrical',
  'gas-release-event',
]);

const FEED_EXPOSURE_EPP_KINDS = new Set([
  'exposure-acute',
  'exposure-chronic-flag',
  'asphyxiation-risk-event',
  'noise-overexposure-event',
  'epp-non-compliance-detected',
]);

export interface SafetyFeedZkSummary {
  total: number;
  mechanicalFall: number;
  thermalEnergy: number;
  exposureEpp: number;
}

export function summarizeSafetyFeedZkNodes(
  nodes: ReadonlyArray<RiskNode>,
  projectId?: string,
): SafetyFeedZkSummary {
  let mechanicalFall = 0;
  let thermalEnergy = 0;
  let exposureEpp = 0;

  for (const node of nodes) {
    if (projectId && node.projectId !== projectId) continue;
    const rawKind =
      resolveEffectiveCanonicalKind(
        typeof node.metadata?.canonicalKind === 'string' ? node.metadata.canonicalKind : undefined,
        typeof node.metadata?.flowStage === 'string' ? node.metadata.flowStage : undefined,
      ) ?? (typeof node.metadata?.sourceType === 'string' ? node.metadata.sourceType : undefined);
    if (!rawKind) continue;
    const kind = resolveCanonicalKind(rawKind);
    if (FEED_MECHANICAL_FALL_KINDS.has(kind)) {
      mechanicalFall += 1;
    } else if (FEED_THERMAL_ENERGY_KINDS.has(kind)) {
      thermalEnergy += 1;
    } else if (FEED_EXPOSURE_EPP_KINDS.has(kind)) {
      exposureEpp += 1;
    }
  }

  return {
    total: mechanicalFall + thermalEnergy + exposureEpp,
    mechanicalFall,
    thermalEnergy,
    exposureEpp,
  };
}

export function SafetyFeed() {
  const { t } = useTranslation();
  const { user } = useFirebase();
  const { selectedProject } = useProject();
  const { addNode, updateNode, nodes: zkNodes = [] } = useRiskEngine();
  const feedZkSummary = useMemo(
    () => summarizeSafetyFeedZkNodes(zkNodes, selectedProject?.id),
    [zkNodes, selectedProject?.id],
  );
  const [isPosting, setIsPosting] = useState(false);
  const { toasts, show: showToast, dismiss } = useToast();
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [newPost, setNewPost] = useState({ content: '', type: 'SafetyMoment' as any, imageBase64: null as string | null });
  const [activeFilter, setActiveFilter] = useState<'all' | 'SafetyMoment' | 'Tip' | 'SuccessStory' | 'Warning'>('all');
  const [activeDropdown, setActiveDropdown] = useState<string | null>(null);
  const isOnline = useOnlineStatus();

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (activeDropdown && !(e.target as Element).closest('.dropdown-container')) {
        setActiveDropdown(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [activeDropdown]);

  const { data: posts, loading } = useFirestoreCollection<SafetyPost>(
    selectedProject ? `projects/${selectedProject.id}/safety_posts` : null, 
    []
  );
  const { data: solutions } = useFirestoreCollection<SafetySolution>(
    'safety_solutions',
    [where('projectId', '==', null)],
  );

  const filteredPosts = posts.filter(p => activeFilter === 'all' || p.type === activeFilter)
    .sort((a, b) => {
      const timeA = typeof a.createdAt === 'string' ? new Date(a.createdAt).getTime() : ((a.createdAt as any)?.toMillis?.() || 0);
      const timeB = typeof b.createdAt === 'string' ? new Date(b.createdAt).getTime() : ((b.createdAt as any)?.toMillis?.() || 0);
      return timeB - timeA;
    });

  const handlePost = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !newPost.content.trim() || !selectedProject) return;

    setIsAnalyzing(true);
    try {
      // 1. Analyze post with Gemini to see if it belongs to the Risk Network
      const analysis = await analyzeFeedPostForRiskNetwork(newPost.content, newPost.imageBase64, user.displayName || 'Usuario');
      
      let riskNode: RiskNode | null = null;

      if (analysis.isRelevant) {
        // 2. Create Risk Node
        // R16/R19 doctrine — the AI signal triages (isRelevant, type, title,
        // description, tags); the deterministic IPER engine (`calculateIper()`)
        // classifies. Default `criticidad` to 'Baja' until the prevencionista
        // runs P×S; Ley 16.744 / DS 44/2024 require the legal classification to
        // come from the deterministic matrix, not from Gemini.
        riskNode = await addNode({
          type: analysis.type === 'INCIDENT' ? NodeType.INCIDENT : NodeType.RISK,
          title: analysis.title,
          description: analysis.description,
          tags: analysis.tags || ['Feed'],
          projectId: selectedProject.id,
          connections: [],
          metadata: {
            criticidad: 'Baja',
            source: 'SafetyFeed',
            author: user.displayName
          }
        });
      }

      let imageUrl: string | null = null;
      if (newPost.imageBase64) {
        // Convert base64 to blob
        const response = await fetch(newPost.imageBase64);
        const originalBlob = await response.blob();
        
        // Optimizar y comprimir imagen en cliente
        const { compressImage } = await import('../utils/imageCompression');
        const FileConstructor = window.File || window.Blob;
        const tempFile = new FileConstructor([originalBlob], "temp_image.jpg", { type: originalBlob.type }) as File;
        const compressedFile = await compressImage(tempFile, { maxSizeMB: 0.5 }); // Target: 500KB Max
        
        const fileName = `feed_${Date.now()}_${crypto.randomUUID()}.jpg`;
        const storageRef = ref(storage, `projects/${selectedProject.id}/feed/${fileName}`);
        await uploadBytes(storageRef, compressedFile);
        imageUrl = await getDownloadURL(storageRef);
      }

      // 3. Save Post via audited server endpoint (replaces direct Firestore write)
      const headers = await apiAuthHeaders();
      const postRes = await fetch(`/api/sprint-k/${selectedProject.id}/safety-posts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          content: newPost.content,
          type: newPost.type,
          imageUrl: imageUrl || undefined,
        }),
      });

      if (!postRes.ok) {
        const errData = await postRes.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${postRes.status}`);
      }

      const { postId } = await postRes.json();
      const postRef = doc(db, `projects/${selectedProject.id}/safety_posts`, postId);

      if (riskNode) {
        // Coalesce the source link into useRiskEngine's durable node queue.
        // This preserves offline behavior and flushes through the authenticated,
        // audited server batch instead of writing `nodes` from the browser.
        await updateNode(riskNode.id, {
          metadata: { ...riskNode.metadata, sourceId: postRef.id },
        });
      }
      setNewPost({ content: '', type: 'SafetyMoment', imageBase64: null });
      setIsPosting(false);
    } catch (error) {
      logger.error('Error creating post:', error);
      showToast('Hubo un error al publicar. Inténtalo de nuevo.', 'error');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleLike = async (postId: string, isLiked: boolean) => {
    if (!user || !selectedProject) return;
    const postRef = doc(db, `projects/${selectedProject.id}/safety_posts`, postId);
    await updateDoc(postRef, {
      likes: isLiked ? arrayRemove(user.uid) : arrayUnion(user.uid)
    });
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8">
      {/* Editorial Hero */}
      <header className="relative h-[250px] sm:h-[300px] rounded-[2rem] sm:rounded-[40px] overflow-hidden bg-surface border border-default-token group">
        <div className="absolute inset-0 bg-gradient-to-r from-black via-black/50 to-transparent z-10" />
        <img 
          src="/heroes/hero-construction.svg"
          alt="Safety Community"
          className="absolute inset-0 w-full h-full object-cover opacity-50 group-hover:scale-105 transition-transform duration-700"
        />
        <div className="relative z-20 h-full p-6 sm:p-12 flex flex-col justify-center max-w-2xl">
          <motion.div
            initial={{ opacity: 0, x: -20 }}
            animate={{ opacity: 1, x: 0 }}
            className="space-y-3 sm:space-y-4"
          >
            <div className="flex items-center gap-2 sm:gap-3">
              <div className="w-8 h-8 sm:w-10 sm:h-10 rounded-xl bg-emerald-500/20 flex items-center justify-center text-emerald-500 border border-emerald-500/20 shrink-0">
                <Users className="w-4 h-4 sm:w-5 sm:h-5" />
              </div>
              <span className="text-[8px] sm:text-[10px] font-black text-emerald-500 uppercase tracking-[0.2em]">{t('safetyFeed.kicker', 'Comunidad Praeventio')}</span>
            </div>
            <h1 className="text-3xl sm:text-4xl md:text-6xl font-black text-primary-token uppercase tracking-tighter leading-[0.9]">
              {t('safetyFeed.titlePrefix', 'El Muro del')} <span className="text-emerald-500">{t('safetyFeed.titleAccent', 'Guardián')}</span>
            </h1>
            <p className="text-muted-token font-medium text-sm sm:text-lg max-w-md">
              {t('safetyFeed.subtitle', 'Conecta, comparte y aprende de los mejores expertos en prevención de riesgos.')}
            </p>
          </motion.div>
        </div>
      </header>

      {feedZkSummary.total > 0 && (
        <div
          data-testid="safety-feed-zk-summary"
          className="flex flex-wrap items-center gap-2 rounded-2xl border border-default-token bg-surface px-4 py-2.5 text-xs text-primary-token"
        >
          <span className="font-semibold">
            Alertas operacionales en grafo ({feedZkSummary.total})
          </span>
          {feedZkSummary.mechanicalFall > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Mecánico/Caídas: {feedZkSummary.mechanicalFall}
            </span>
          )}
          {feedZkSummary.thermalEnergy > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Energía/Térmico/Gas: {feedZkSummary.thermalEnergy}
            </span>
          )}
          {feedZkSummary.exposureEpp > 0 && (
            <span className="rounded-full bg-elevated px-2.5 py-0.5 text-muted-token">
              Exposición/EPP: {feedZkSummary.exposureEpp}
            </span>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Main Feed */}
        <div className="lg:col-span-2 space-y-6">
          {/* Create Post */}
          <section className="bg-surface border border-default-token rounded-[32px] p-6 shadow-xl">
            <div className="flex gap-4">
              <div className="w-12 h-12 rounded-2xl bg-elevated border border-default-token overflow-hidden flex-shrink-0">
                {user?.photoURL ? (
                  <img src={user.photoURL} alt={user.displayName || ''} className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-muted-token">
                    <Users className="w-6 h-6" />
                  </div>
                )}
              </div>
              <button
                onClick={() => {
                  if (isOnline) setIsPosting(true);
                }}
                disabled={!isOnline}
                className="flex-1 bg-elevated/50 border border-default-token rounded-2xl px-6 py-3 text-left text-muted-token hover:bg-elevated transition-colors text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {getSafetyFeedPrompt(user?.displayName, isOnline)}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-4 sm:gap-6 mt-4 pt-4 border-t border-default-token">
              <button
                disabled={!isOnline}
                onClick={() => { setNewPost(p => ({ ...p, type: 'SafetyMoment' })); setIsPosting(true); }}
                className="flex items-center gap-2 text-[10px] font-black text-secondary-token uppercase tracking-widest hover:text-primary-token transition-colors disabled:opacity-40"
              >
                <ImageIcon className="w-4 h-4 text-blue-500" />
                <span>Imagen</span>
              </button>
              <button
                disabled={!isOnline}
                onClick={() => { setNewPost(p => ({ ...p, type: 'SafetyMoment' })); setIsPosting(true); }}
                className="flex items-center gap-2 text-[10px] font-black text-secondary-token uppercase tracking-widest hover:text-primary-token transition-colors disabled:opacity-40"
              >
                <Zap className="w-4 h-4 text-yellow-500" />
                <span>Momento</span>
              </button>
              <button
                disabled={!isOnline}
                onClick={() => { setNewPost(p => ({ ...p, type: 'Tip' })); setIsPosting(true); }}
                className="flex items-center gap-2 text-[10px] font-black text-secondary-token uppercase tracking-widest hover:text-primary-token transition-colors disabled:opacity-40"
              >
                <Lightbulb className="w-4 h-4 text-emerald-500" />
                <span>Tip</span>
              </button>
            </div>
          </section>

          {/* Filters */}
          <div className="flex items-center gap-3 overflow-x-auto pb-2 no-scrollbar">
            {[
              { id: 'all', label: 'Todo', icon: Filter },
              { id: 'SafetyMoment', label: 'Momentos', icon: Zap },
              { id: 'Tip', label: 'Tips', icon: Lightbulb },
              { id: 'SuccessStory', label: 'Éxitos', icon: CheckCircle2 },
              { id: 'Warning', label: 'Alertas', icon: AlertTriangle },
            ].map((f) => (
              <button
                key={f.id}
                onClick={() => setActiveFilter(f.id as any)}
                className={`flex items-center gap-2 px-6 py-2.5 rounded-xl text-[10px] font-black uppercase tracking-widest transition-all whitespace-nowrap ${
                  activeFilter === f.id
                    ? 'bg-emerald-500 text-white shadow-lg shadow-emerald-500/20'
                    : 'bg-surface border border-default-token text-muted-token hover:text-primary-token'
                }`}
              >
                <f.icon className="w-3.5 h-3.5" />
                {f.label}
              </button>
            ))}
          </div>

          {/* Posts List */}
          <div className="space-y-6">
            {loading ? (
              <div className="space-y-6">
                <SkeletonCard className="bg-surface border-default-token rounded-[32px] p-6" />
                <SkeletonCard className="bg-surface border-default-token rounded-[32px] p-6" />
                <SkeletonCard className="bg-surface border-default-token rounded-[32px] p-6" />
              </div>
            ) : filteredPosts.map((post, i) => (
              <motion.article
                key={post.id}
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.05 }}
                className="bg-surface border border-default-token rounded-[32px] overflow-hidden shadow-xl hover:border-strong-token transition-all"
              >
                <div className="p-6 space-y-4">
                  <div className="flex justify-between items-start">
                    <div className="flex items-center gap-4">
                      <div className="w-12 h-12 rounded-2xl bg-elevated border border-default-token overflow-hidden">
                        {post.userPhoto ? (
                          <img src={post.userPhoto} alt={post.userName} className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-muted-token">
                            <Users className="w-6 h-6" />
                          </div>
                        )}
                      </div>
                      <div>
                        <h3 className="font-black text-primary-token uppercase tracking-tight">{post.userName}</h3>
                        <div className="flex items-center gap-2 text-[10px] font-bold text-muted-token uppercase tracking-widest">
                          <span>{new Date(post.createdAt).toLocaleDateString()}</span>
                          <span className="w-1 h-1 rounded-full bg-zinc-700" />
                          <span className="text-emerald-500">{post.type}</span>
                          {post.riskNodeId && (
                            <>
                              <span className="w-1 h-1 rounded-full bg-zinc-700" />
                              <span className="flex items-center gap-1 text-blue-400" title="Analizado y registrado en la Red Neuronal">
                                <Network className="w-3 h-3" />
                                <span>Red Neuronal</span>
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="relative dropdown-container">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveDropdown(activeDropdown === post.id ? null : post.id);
                        }}
                        className="p-2 hover:bg-elevated rounded-xl transition-colors text-muted-token"
                      >
                        <MoreVertical className="w-5 h-5" />
                      </button>
                      <AnimatePresence>
                        {activeDropdown === post.id && (
                          <motion.div 
                            initial={{ opacity: 0, scale: 0.95, y: -10 }}
                            animate={{ opacity: 1, scale: 1, y: 0 }}
                            exit={{ opacity: 0, scale: 0.95, y: -10 }}
                            transition={{ duration: 0.15 }}
                            className="absolute right-0 mt-1 w-32 bg-elevated border border-default-token rounded-xl shadow-xl z-20 overflow-hidden"
                          >
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                // Handle edit
                                setActiveDropdown(null);
                              }}
                              className="w-full text-left px-4 py-2.5 text-xs text-secondary-token hover:text-primary-token hover:bg-elevated transition-colors"
                            >
                              Editar
                            </button>
                            <button 
                              onClick={(e) => {
                                e.stopPropagation();
                                // Handle delete
                                setActiveDropdown(null);
                              }}
                              className="w-full text-left px-4 py-2.5 text-xs text-rose-400 hover:text-rose-300 hover:bg-rose-500/10 transition-colors"
                            >
                              Eliminar
                            </button>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  </div>

                  <p className="text-secondary-token text-sm leading-relaxed font-medium">
                    {post.content}
                  </p>

                  {post.imageUrl && (
                    <div className="rounded-2xl overflow-hidden border border-default-token aspect-video">
                      <img src={post.imageUrl} alt="Post content" className="w-full h-full object-cover" referrerPolicy="no-referrer" />
                    </div>
                  )}

                  <div className="flex items-center justify-between pt-4 border-t border-default-token">
                    <div className="flex items-center gap-6">
                      <button
                        onClick={() => handleLike(post.id, post.likes.includes(user?.uid || ''))}
                        className={`flex items-center gap-2 text-[10px] font-black uppercase tracking-widest transition-colors ${
                          post.likes.includes(user?.uid || '') ? 'text-red-500' : 'text-muted-token hover:text-primary-token'
                        }`}
                      >
                        <Heart className={`w-4 h-4 ${post.likes.includes(user?.uid || '') ? 'fill-current' : ''}`} />
                        <span>{post.likes.length}</span>
                      </button>
                      <button
                        onClick={() => {
                          const el = document.getElementById(`comments-${post.id}`);
                          if (el) el.classList.toggle('hidden');
                        }}
                        className="flex items-center gap-2 text-[10px] font-black text-muted-token uppercase tracking-widest hover:text-primary-token transition-colors"
                      >
                        <MessageSquare className="w-4 h-4" />
                        <span>{post.comments.length}</span>
                      </button>
                    </div>
                    <button
                      onClick={() => {
                        if (navigator.share) {
                          navigator.share({ title: 'Praeventio Guard', text: post.content, url: window.location.href }).catch(() => {});
                        } else {
                          navigator.clipboard?.writeText(`${post.content}\n${window.location.href}`);
                        }
                      }}
                      className="flex items-center gap-2 text-[10px] font-black text-muted-token uppercase tracking-widest hover:text-primary-token transition-colors"
                    >
                      <Share2 className="w-4 h-4" />
                      <span>Compartir</span>
                    </button>
                  </div>
                  
                  {/* Comments Section */}
                  <div id={`comments-${post.id}`} className="hidden pt-4 border-t border-default-token space-y-4">
                    {post.comments.map((comment, idx) => (
                      <div key={idx} className="flex gap-3 bg-elevated p-3 rounded-xl">
                        <div className="w-8 h-8 rounded-full bg-elevated overflow-hidden shrink-0">
                          <div className="w-full h-full flex items-center justify-center text-muted-token text-xs">
                            <Users className="w-4 h-4" />
                          </div>
                        </div>
                        <div>
                          <p className="text-xs font-bold text-primary-token">{comment.userName}</p>
                          <p className="text-xs text-muted-token mt-1">{comment.text}</p>
                        </div>
                      </div>
                    ))}
                    <form 
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const input = e.currentTarget.elements.namedItem('comment') as HTMLInputElement;
                        if (!input.value.trim() || !user || !selectedProject) return;
                        
                        const postRef = doc(db, `projects/${selectedProject.id}/safety_posts`, post.id);
                        await updateDoc(postRef, {
                          comments: arrayUnion({
                            userId: user.uid,
                            userName: user.displayName || 'Usuario',
                            text: input.value,
                            createdAt: new Date().toISOString()
                          })
                        });
                        input.value = '';
                      }}
                      className="flex gap-2 mt-2"
                    >
                      <input
                        type="text"
                        name="comment"
                        placeholder="Escribe un comentario..."
                        className="flex-1 bg-surface border border-default-token rounded-xl px-4 py-2 text-xs text-primary-token placeholder:text-muted-token focus:outline-none focus:border-emerald-500/50 transition-colors"
                      />
                      <button type="submit" className="bg-[#4db6ac] hover:bg-[#3a9e95] text-white px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-colors">
                        Enviar
                      </button>
                    </form>
                  </div>
                </div>
              </motion.article>
            ))}
          </div>
        </div>

        {/* Sidebar */}
        <aside className="space-y-8">
          {/* Intelligent Recommendations */}
          <section className="bg-surface border border-default-token rounded-[32px] p-8 space-y-6">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-blue-500/20 flex items-center justify-center text-blue-500 border border-blue-500/20">
                <Zap className="w-5 h-5" />
              </div>
              <h3 className="text-xl font-black text-primary-token uppercase tracking-tighter">Soluciones IA</h3>
            </div>
            <p className="text-[10px] font-bold text-muted-token uppercase tracking-widest">Recomendaciones basadas en éxito</p>
            
            <div className="space-y-4">
              {solutions.sort((a, b) => b.successRate - a.successRate).slice(0, 3).map((sol, i) => (
                <div key={i} className="p-4 rounded-2xl bg-elevated border border-default-token hover:border-blue-500/30 transition-all group cursor-pointer">
                  <div className="flex justify-between items-start mb-2">
                    <h4 className="text-sm font-bold text-primary-token group-hover:text-blue-400 transition-colors">{sol.title}</h4>
                    <span className="text-[10px] font-black text-emerald-500">{sol.successRate}% Éxito</span>
                  </div>
                  <p className="text-xs text-muted-token line-clamp-2 mb-3 leading-relaxed">{sol.problem}</p>
                  <div className="flex items-center justify-between">
                    <div className="flex gap-1">
                      {sol.tags.slice(0, 2).map(tag => (
                        <span key={tag} className="text-[8px] font-black text-blue-500 uppercase tracking-widest bg-blue-500/10 px-2 py-0.5 rounded-md">
                          #{tag}
                        </span>
                      ))}
                    </div>
                    <span className="text-[9px] font-black text-muted-token uppercase tracking-widest">{sol.implementations} usos</span>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Leaderboard Preview */}
          <section className="bg-gradient-to-br from-emerald-600 to-teal-700 rounded-[32px] p-8 text-white relative overflow-hidden">
            <div className="absolute top-0 right-0 p-4 opacity-20">
              <Award className="w-24 h-24" />
            </div>
            <h3 className="text-xl font-black uppercase tracking-tighter mb-6 relative z-10">Top Guardianes</h3>
            <div className="space-y-4 relative z-10">
              {[
                { name: 'Carlos Ruiz', points: 2450, rank: 1 },
                { name: 'Ana Silva', points: 2100, rank: 2 },
                { name: 'Marco Polo', points: 1950, rank: 3 },
              ].map((user, i) => (
                <div key={i} className="flex items-center justify-between p-3 rounded-2xl bg-white/10 backdrop-blur-sm border border-white/10">
                  <div className="flex items-center gap-3">
                    <span className="text-lg font-black opacity-50">#{user.rank}</span>
                    <span className="text-sm font-bold">{user.name}</span>
                  </div>
                  <span className="text-xs font-black">{user.points} PTS</span>
                </div>
              ))}
            </div>
            <button className="w-full mt-6 py-3 rounded-2xl bg-white text-emerald-600 font-black text-[10px] uppercase tracking-widest hover:bg-emerald-50 transition-all">
              Ver Ranking Completo
            </button>
          </section>
        </aside>
      </div>

      {/* Post Modal */}
      <AnimatePresence>
        {isPosting && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/90 backdrop-blur-xl">
            <motion.div
              initial={{ opacity: 0, scale: 0.9, y: 40 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 40 }}
              className="bg-surface border border-default-token rounded-[40px] w-full max-w-xl overflow-hidden flex flex-col shadow-2xl"
            >
              <div className="p-8 border-b border-default-token flex justify-between items-center">
                <h2 className="text-xl font-black text-primary-token uppercase tracking-tighter">Compartir Momento</h2>
                <button
                  onClick={() => setIsPosting(false)}
                  className="p-3 hover:bg-elevated rounded-full transition-colors text-muted-token hover:text-primary-token"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>

              <form onSubmit={handlePost} className="p-8 space-y-6">
                <div>
                  <label className="block text-[10px] font-black text-muted-token uppercase tracking-widest mb-2">Tipo de Contenido</label>
                  <div className="grid grid-cols-2 gap-3">
                    {[
                      { id: 'SafetyMoment', label: 'Momento', icon: Zap, color: 'text-yellow-500' },
                      { id: 'Tip', label: 'Tip', icon: Lightbulb, color: 'text-emerald-500' },
                      { id: 'SuccessStory', label: 'Éxito', icon: CheckCircle2, color: 'text-blue-500' },
                      { id: 'Warning', label: 'Alerta', icon: AlertTriangle, color: 'text-red-500' },
                    ].map(type => (
                      <button
                        key={type.id}
                        type="button"
                        onClick={() => setNewPost({...newPost, type: type.id as any})}
                        className={`flex items-center gap-3 p-4 rounded-2xl border transition-all ${
                          newPost.type === type.id
                            ? 'bg-elevated border-strong-token shadow-lg'
                            : 'bg-surface border-default-token text-muted-token'
                        }`}
                      >
                        <type.icon className={`w-4 h-4 ${newPost.type === type.id ? type.color : ''}`} />
                        <span className="text-[10px] font-black uppercase tracking-widest">{type.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-[10px] font-black text-muted-token uppercase tracking-widest mb-2">Mensaje</label>
                  <textarea
                    required
                    value={newPost.content}
                    onChange={e => setNewPost({...newPost, content: e.target.value})}
                    className="w-full bg-surface border border-default-token rounded-2xl p-6 text-primary-token placeholder:text-muted-token focus:outline-none focus:border-emerald-500 transition-colors resize-none h-32 text-lg font-medium"
                    placeholder="Escribe aquí..."
                  />
                </div>

                <div>
                  <label className="block text-[10px] font-black text-muted-token uppercase tracking-widest mb-2">Adjuntar Imagen (Opcional)</label>
                  <div className="flex items-center gap-4">
                    <label className="flex items-center justify-center w-full h-24 border-2 border-dashed border-default-token rounded-2xl hover:border-emerald-500/50 transition-colors cursor-pointer bg-surface">
                      <div className="flex flex-col items-center gap-2 text-muted-token">
                        <ImageIcon className="w-6 h-6" />
                        <span className="text-xs font-bold">Haz clic para subir imagen</span>
                      </div>
                      <input 
                        type="file" 
                        accept="image/*" 
                        className="hidden" 
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) {
                            const reader = new FileReader();
                            reader.onloadend = () => {
                              setNewPost({...newPost, imageBase64: reader.result as string});
                            };
                            reader.readAsDataURL(file);
                          }
                        }}
                      />
                    </label>
                    {newPost.imageBase64 && (
                      <div className="relative w-24 h-24 rounded-2xl overflow-hidden border border-default-token shrink-0">
                        <img src={newPost.imageBase64} alt="Preview" className="w-full h-full object-cover" />
                        <button 
                          type="button"
                          onClick={() => setNewPost({...newPost, imageBase64: null})}
                          className="absolute top-1 right-1 p-1 bg-black/50 rounded-full text-white hover:bg-red-500 transition-colors"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div className="pt-4 flex justify-end">
                  <button 
                    type="submit"
                    disabled={isAnalyzing}
                    className="px-10 py-4 rounded-2xl bg-[#4db6ac] text-white font-black text-[10px] uppercase tracking-widest hover:bg-[#3a9e95] transition-all shadow-lg shadow-[#4db6ac]/20 disabled:opacity-50 flex items-center gap-2"
                  >
                    {isAnalyzing ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        Analizando con IA...
                      </>
                    ) : (
                      'Publicar en el Muro'
                    )}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
      <ToastContainer toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}

function X({ className }: { className?: string }) {
  return (
    <svg 
      xmlns="http://www.w3.org/2000/svg" 
      width="24" 
      height="24" 
      viewBox="0 0 24 24" 
      fill="none" 
      stroke="currentColor" 
      strokeWidth="2" 
      strokeLinecap="round" 
      strokeLinejoin="round" 
      className={className}
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}
