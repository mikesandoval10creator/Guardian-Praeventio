import React, { useState, useEffect, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import {
  Sparkles,
  Brain,
  Play,
  CheckCircle2,
  Clock,
  ChevronRight,
  Lightbulb,
  Shield,
  Zap,
  Loader2
} from 'lucide-react';
import { useUniversalKnowledge } from '../../contexts/UniversalKnowledgeContext';
import { useFirebase } from '../../contexts/FirebaseContext';
import { useProject } from '../../contexts/ProjectContext';
import { apiAuthHeaders } from '../../lib/apiAuth';
import { generateSafetyCapsule } from '../../services/geminiService';
import type { SafetyCapsuleDto } from '../../lib/safetyCapsule';
import { logger } from '../../utils/logger';

interface SafetyCapsuleHistoryItem extends SafetyCapsuleDto {
  id: string;
  completedAt?: string;
}

function CapsulePlayback({ capsule }: { capsule: SafetyCapsuleDto }) {
  const { t, i18n } = useTranslation();
  const active = useRef<SpeechSynthesisUtterance | null>(null);
  const [playing, setPlaying] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => () => {
    if (!active.current) return;
    active.current = null;
    window.speechSynthesis.cancel();
  }, []);

  const togglePlayback = () => {
    const synth = window.speechSynthesis;
    if (active.current) {
      active.current = null;
      synth.cancel();
      setPlaying(false);
      return;
    }

    try {
      const language = (i18n.resolvedLanguage ?? i18n.language ?? 'es').toLowerCase();
      const voices = synth?.getVoices().filter((voice) => voice.localService) ?? [];
      const voice = voices.find((candidate) => candidate.lang.toLowerCase() === language)
        ?? voices.find((candidate) => candidate.lang.toLowerCase().split('-')[0] === language.split('-')[0]);
      if (!voice || typeof window.SpeechSynthesisUtterance !== 'function') {
        setUnavailable(true);
        return;
      }

      const utterance = new window.SpeechSynthesisUtterance(`${capsule.title}. ${capsule.content}`);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      const finish = (failed: boolean) => {
        if (active.current !== utterance) return;
        active.current = null;
        setPlaying(false);
        setUnavailable(failed);
      };
      utterance.onend = () => finish(false);
      utterance.onerror = () => finish(true);
      active.current = utterance;
      setUnavailable(false);
      setPlaying(true);
      synth.speak(utterance);
    } catch {
      active.current = null;
      setPlaying(false);
      setUnavailable(true);
    }
  };

  return (
    <div className="flex-1">
      <button type="button" onClick={togglePlayback} className="w-full bg-white text-black py-3 rounded-xl font-black uppercase tracking-widest text-xs flex items-center justify-center gap-2 hover:bg-amber-400 transition-all active:scale-95">
        {!playing && <Play className="w-4 h-4 fill-current" />}
        {playing ? t('safety_capsules.stop_playback', 'Detener audio') : t('safety_capsules.listen_capsule', 'Escuchar Cápsula')}
      </button>
      {unavailable && <p role="status" className="mt-2 text-xs text-zinc-400">{t('safety_capsules.local_audio_unavailable', 'No hay una voz local disponible para reproducir la cápsula. Puedes leerla en pantalla.')}</p>}
    </div>
  );
}

export function SafetyCapsules() {
  const { t } = useTranslation();
  const { nodes } = useUniversalKnowledge();
  const { user } = useFirebase();
  const { selectedProject } = useProject();
  const projectId = selectedProject?.id ?? null;
  const [generated, setGenerated] = useState<{ capsule: SafetyCapsuleDto; ownerUid: string } | null>(null);
  const capsule = generated?.ownerUid === user?.uid ? generated?.capsule : null;
  const [loading, setLoading] = useState(false);
  const [generationFailed, setGenerationFailed] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [history, setHistory] = useState<SafetyCapsuleHistoryItem[]>([]);

  const workerContext = useMemo(() => {
    if (!user) return '';
    // Get nodes connected to the user or relevant to their role/project
    return nodes
      .filter(n => n.connections?.includes(user.uid) || n.projectId)
      .slice(0, 15)
      .map(n => `- [${n.type}] ${n.title}: ${n.description}`)
      .join('\n');
  }, [nodes, user]);

  const handleGenerate = async () => {
    if (!user) return;
    setGenerationFailed(false);
    setCompleted(false);
    setCompleteError(null);
    setLoading(true);
    try {
      const result = await generateSafetyCapsule(
        user.displayName || t('safety_capsules.default_worker_name', 'Trabajador'),
        t('safety_capsules.default_role', 'Operador'), // Default role
        workerContext
      );
      setGenerated({ capsule: result, ownerUid: user.uid });
    } catch (error) {
      logger.error('Error generating capsule:', error);
      setGenerationFailed(true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (user && nodes.length > 0 && !capsule) {
      handleGenerate();
    }
  }, [user, nodes]);

  useEffect(() => {
    setCompleted(false);
    setCompleteError(null);
    setHistory([]);
    setHistoryError(null);
    setShowHistory(false);
  }, [user?.uid, projectId]);

  const loadHistory = async () => {
    if (!user || !projectId) {
      setHistoryError(t('safety_capsules.history_need_project', 'Selecciona un proyecto para ver el historial.'));
      return;
    }
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const headers = await apiAuthHeaders();
      const res = await fetch(`/api/sprint-k/${encodeURIComponent(projectId)}/safety-capsules/history`, {
        headers,
      });
      if (!res.ok) throw new Error(`http_${res.status}`);
      const body = (await res.json()) as { items?: SafetyCapsuleHistoryItem[] };
      setHistory(Array.isArray(body.items) ? body.items : []);
    } catch (err) {
      logger.warn('safety_capsule_history_failed', { err: String(err) });
      setHistoryError(t('safety_capsules.history_error', 'No se pudo cargar el historial.'));
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleToggleHistory = () => {
    const next = !showHistory;
    setShowHistory(next);
    if (next) void loadHistory();
  };

  const handleComplete = async () => {
    if (!user || !capsule || !projectId || completing || completed) return;
    setCompleting(true);
    setCompleteError(null);
    try {
      const headers = await apiAuthHeaders();
      const res = await fetch(`/api/sprint-k/${encodeURIComponent(projectId)}/safety-capsules/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(capsule),
      });
      if (!res.ok) throw new Error(`http_${res.status}`);
      const body = (await res.json()) as { capsule?: SafetyCapsuleHistoryItem };
      setCompleted(true);
      if (body.capsule) {
        setHistory((prev) => [body.capsule!, ...prev.filter((item) => item.id !== body.capsule!.id)]);
      }
    } catch (err) {
      logger.warn('safety_capsule_complete_failed', { err: String(err) });
      setCompleteError(t('safety_capsules.complete_error', 'No se pudo registrar la finalización. Reintenta.'));
    } finally {
      setCompleting(false);
    }
  };

  return (
    <section className="bg-zinc-900/50 border border-white/10 rounded-3xl p-8 space-y-6">
      <header className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/10 flex items-center justify-center text-amber-500 border border-amber-500/20">
            <Lightbulb className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-xl font-black text-white uppercase tracking-tight">{t('safety_capsules.title', 'Cápsulas de Seguridad')}</h3>
            <p className="text-xs text-zinc-500 font-medium uppercase tracking-widest">{t('safety_capsules.subtitle', 'Micro-entrenamiento Personalizado IA')}</p>
          </div>
        </div>
        <button 
          onClick={handleGenerate}
          aria-label="Generar cápsula de seguridad"
          disabled={loading}
          className="p-2 hover:bg-white/5 rounded-xl transition-colors text-zinc-500 hover:text-white"
        >
          <Zap className={`w-5 h-5 ${loading ? 'animate-pulse text-amber-500' : ''}`} />
        </button>
      </header>

      {generationFailed && <p role="alert">No se pudo generar la cápsula. Intenta nuevamente con el botón de generación.</p>}

      <AnimatePresence mode="wait">
        {loading ? (
          <motion.div
            key="loading"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="py-12 flex flex-col items-center gap-4"
          >
            <Loader2 className="w-10 h-10 text-amber-500 animate-spin" />
            <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest animate-pulse">{t('safety_capsules.distilling', 'Destilando conocimiento...')}</p>
          </motion.div>
        ) : capsule ? (
          <motion.div
            key="capsule"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="space-y-6"
          >
            <div className="p-6 bg-gradient-to-br from-amber-500/10 to-transparent rounded-2xl border border-amber-500/20">
              <div className="flex items-center justify-between mb-4">
                <span className="px-2 py-0.5 bg-amber-500 text-black text-[8px] font-black uppercase tracking-widest rounded">{t('safety_capsules.new_for_you', 'Nuevo para ti')}</span>
                <div className="flex items-center gap-1.5 text-zinc-500 text-[10px] font-bold uppercase tracking-widest">
                  <Clock className="w-3 h-3" />
                  <span>{capsule.duration}</span>
                </div>
              </div>
              <h4 className="text-2xl font-black text-white uppercase tracking-tighter mb-4 leading-tight">
                {capsule.title}
              </h4>
              <p className="text-sm text-zinc-400 leading-relaxed mb-6 italic">
                "{capsule.content}"
              </p>
              <div className="flex items-center gap-4">
                {user && !loading && <CapsulePlayback key={user.uid} capsule={capsule} />}
                <button
                  type="button"
                  onClick={() => void handleComplete()}
                  disabled={!projectId || completing || completed}
                  aria-label={completed ? t('safety_capsules.completed', 'Cápsula completada') : t('safety_capsules.complete', 'Completar cápsula')}
                  className={`w-12 h-12 rounded-xl flex items-center justify-center transition-colors ${
                    completed
                      ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                      : 'bg-zinc-800 text-zinc-400 hover:text-white disabled:opacity-50'
                  }`}
                >
                  {completing ? <Loader2 className="w-5 h-5 animate-spin" /> : <CheckCircle2 className="w-5 h-5" />}
                </button>
              </div>
              {completed && (
                <p role="status" className="mt-3 text-xs font-bold text-emerald-400">
                  {t('safety_capsules.completed_notice', 'Cápsula completada y registrada.')}
                </p>
              )}
              {completeError && (
                <div role="alert" className="mt-3 flex items-center justify-between gap-2 text-xs text-rose-400">
                  <span>{completeError}</span>
                  <button type="button" onClick={() => void handleComplete()} className="underline font-bold">
                    {t('common.retry', 'Reintentar')}
                  </button>
                </div>
              )}
            </div>

            <div className="p-4 bg-black/20 rounded-2xl border border-white/5 flex items-start gap-4">
              <div className="w-8 h-8 rounded-lg bg-emerald-500/10 flex items-center justify-center text-emerald-500 shrink-0">
                <Shield className="w-4 h-4" />
              </div>
              <div>
                <p className="text-[10px] font-black text-zinc-500 uppercase tracking-widest mb-1">{t('safety_capsules.key_tip', 'Tip Clave del Guardián')}</p>
                <p className="text-xs text-white font-medium">{capsule.keyTip}</p>
              </div>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <div className="pt-4 border-t border-white/5 space-y-3">
        <button
          type="button"
          onClick={handleToggleHistory}
          aria-expanded={showHistory}
          className="w-full flex items-center justify-between text-zinc-500 hover:text-white transition-colors group"
        >
          <span className="text-[10px] font-black uppercase tracking-widest">{t('safety_capsules.view_history', 'Ver historial de cápsulas')}</span>
          <ChevronRight className={`w-4 h-4 transition-transform ${showHistory ? 'rotate-90' : 'group-hover:translate-x-1'}`} />
        </button>

        {showHistory && (
          <div className="space-y-2 pt-2" data-testid="safety-capsules-history">
            {historyLoading ? (
              <p className="text-xs text-zinc-400">{t('safety_capsules.history_loading', 'Cargando historial…')}</p>
            ) : historyError ? (
              <div role="alert" className="flex items-center justify-between text-xs text-rose-400">
                <span>{historyError}</span>
                <button type="button" onClick={() => void loadHistory()} className="underline font-bold">
                  {t('common.retry', 'Reintentar')}
                </button>
              </div>
            ) : history.length === 0 ? (
              <p className="text-xs text-zinc-500">{t('safety_capsules.history_empty', 'Aún no hay cápsulas completadas en este proyecto.')}</p>
            ) : (
              <ul className="space-y-2">
                {history.map((item) => (
                  <li key={item.id} className="p-3 rounded-xl bg-black/20 border border-white/5 text-xs">
                    <p className="font-bold text-white">{item.title}</p>
                    <p className="text-zinc-400 mt-0.5">{item.content}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
