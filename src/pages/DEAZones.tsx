import { randomId } from '../utils/randomId';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import {
  HeartPulse,
  MapPin,
  Battery,
  AlertTriangle,
  CheckCircle2,
  Plus,
  Calendar,
  ShieldAlert,
  Activity,
  FileText,
  CloudOff,
} from 'lucide-react';
import { doc, setDoc, writeBatch, serverTimestamp } from 'firebase/firestore';
import { db } from '../services/firebase';
import { useFirestoreCollection } from '../hooks/useFirestoreCollection';
import { useFirebase } from '../contexts/FirebaseContext';
import { useProject } from '../contexts/ProjectContext';
import { Card, Button } from '../components/shared/Card';
import { NearestDeaFinder } from '../components/emergency/NearestDeaFinder';
import {
  computeDeaStatus,
  isChecklistComplete,
  type Dea,
  type DeaInspection,
  type DeaStatus,
} from '../services/dea/deaService';
import { logger } from '../utils/logger';
import { humanErrorMessage } from '../lib/humanError';


// 2026-05-15 (Sprint C): wire real a Firestore.
// P132-03: atomic writeBatch (history + master) with stable retry id.
// P132-05: sync public `dea_locations/{id}` mirror in inspection writeBatch
// (no PII), surface mirror failures visibly (never close modal as success),
// and expose location completion action for DEAs missing coordinates.

interface ChecklistState {
  statusLightGreen: boolean;
  batteryConnectedValid: boolean;
  padsSealedValid: boolean;
  responseKitComplete: boolean;
  cabinetIntactAlarmOperative: boolean;
}

const EMPTY_CHECKLIST: ChecklistState = {
  statusLightGreen: false,
  batteryConnectedValid: false,
  padsSealedValid: false,
  responseKitComplete: false,
  cabinetIntactAlarmOperative: false,
};

interface RegisterForm {
  location: string;
  description: string;
  batteryExpiry: string;
  padsExpiry: string;
  assignedToName: string;
  coordinates?: { lat: number; lng: number };
}

const EMPTY_REGISTER: RegisterForm = {
  location: '',
  description: '',
  batteryExpiry: '',
  padsExpiry: '',
  assignedToName: '',
};

export function guardDeaProjectMatch(
  originProjectId: string | null,
  activeProjectId: string | null,
): string | null {
  if (!originProjectId || !activeProjectId || originProjectId !== activeProjectId) {
    return 'El proyecto activo cambió. Vuelve a abrir el DEA en el proyecto actual antes de guardar.';
  }
  return null;
}

export function DEAZones() {
  const { t } = useTranslation();
  const { selectedProject } = useProject();
  const { user } = useFirebase();
  const activeProjectId = selectedProject?.id ?? null;

  const deasPath = activeProjectId ? `projects/${activeProjectId}/deas` : null;
  const {
    data: deas,
    loading,
    error: loadError,
    fromCache,
    hasPendingWrites,
  } = useFirestoreCollection<Dea>(deasPath);

  const [selectedDEA, setSelectedDEA] = useState<Dea | null>(null);
  const [selectedDeaProjectId, setSelectedDeaProjectId] = useState<string | null>(null);
  const [isChecklistOpen, setIsChecklistOpen] = useState(false);
  const [checklist, setChecklist] = useState<ChecklistState>(EMPTY_CHECKLIST);
  const [submitting, setSubmitting] = useState(false);
  const [isRegisterOpen, setIsRegisterOpen] = useState(false);
  const [registerProjectId, setRegisterProjectId] = useState<string | null>(null);
  const [registerForm, setRegisterForm] = useState<RegisterForm>(EMPTY_REGISTER);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pageNotice, setPageNotice] = useState<string | null>(null);

  // P132-05: complete/update coordinates + publish to public `dea_locations` mirror.
  const [locationDea, setLocationDea] = useState<Dea | null>(null);
  const [locationProjectId, setLocationProjectId] = useState<string | null>(null);
  const [latInput, setLatInput] = useState('');
  const [lngInput, setLngInput] = useState('');
  const [locationError, setLocationError] = useState<string | null>(null);

  const pendingInspectionIdRef = useRef<string | null>(null);

  const prevProjectIdRef = useRef<string | null>(activeProjectId);
  useEffect(() => {
    if (prevProjectIdRef.current === activeProjectId) return;
    prevProjectIdRef.current = activeProjectId;
    pendingInspectionIdRef.current = null;
    setSelectedDEA(null);
    setSelectedDeaProjectId(null);
    setIsChecklistOpen(false);
    setChecklist(EMPTY_CHECKLIST);
    setIsRegisterOpen(false);
    setRegisterProjectId(null);
    setRegisterForm(EMPTY_REGISTER);
    setLocationDea(null);
    setLocationProjectId(null);
    setLatInput('');
    setLngInput('');
    setLocationError(null);
    setErrorMessage(null);
    setPageNotice(null);
  }, [activeProjectId]);

  const safeDeas = useMemo(() => {
    if (loading || loadError) return [];
    return deas ?? [];
  }, [deas, loading, loadError]);

  const enrichedDeas = useMemo(() => {
    return safeDeas.map((dea) => ({
      ...dea,
      status: computeDeaStatus(dea) as DeaStatus,
    }));
  }, [safeDeas]);

  const missingCoordsCount = useMemo(
    () => safeDeas.filter((d) => !d.coordinates).length,
    [safeDeas],
  );

  const getStatusColor = (status: DeaStatus) => {
    switch (status) {
      case 'operational':
        return 'text-emerald-500 bg-emerald-500/10 border-emerald-500/20';
      case 'warning':
        return 'text-amber-500 bg-amber-500/10 border-amber-500/20';
      case 'critical':
        return 'text-rose-500 bg-rose-500/10 border-rose-500/20';
    }
  };

  const getStatusIcon = (status: DeaStatus) => {
    switch (status) {
      case 'operational':
        return <CheckCircle2 className="w-5 h-5" />;
      case 'warning':
        return <AlertTriangle className="w-5 h-5" />;
      case 'critical':
        return <ShieldAlert className="w-5 h-5" />;
    }
  };

  const handlePerformCheck = (dea: Dea) => {
    pendingInspectionIdRef.current = null;
    setSelectedDEA(dea);
    setSelectedDeaProjectId(selectedProject?.id ?? null);
    setChecklist(EMPTY_CHECKLIST);
    setIsChecklistOpen(true);
    setErrorMessage(null);
  };

  const handleRegisterNew = () => {
    setRegisterProjectId(selectedProject?.id ?? null);
    setRegisterForm(EMPTY_REGISTER);
    setIsRegisterOpen(true);
    setErrorMessage(null);
  };

  const handleOpenLocationModal = (dea: Dea) => {
    setLocationDea(dea);
    setLocationProjectId(selectedProject?.id ?? null);
    setLatInput(dea.coordinates ? String(dea.coordinates.lat) : '');
    setLngInput(dea.coordinates ? String(dea.coordinates.lng) : '');
    setLocationError(null);
  };

  const submitLocation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!locationDea || !selectedProject || !user) return;
    if (submitting) return;

    const projectMismatchNotice = guardDeaProjectMatch(
      locationProjectId,
      selectedProject.id,
    );
    if (projectMismatchNotice) {
      setLocationError(projectMismatchNotice);
      return;
    }

    const lat = Number(latInput);
    const lng = Number(lngInput);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      setLocationError('Ingresa coordenadas válidas (latitud -90 a 90, longitud -180 a 180).');
      return;
    }

    const targetProjectId = locationProjectId!;
    const coords = { lat, lng };
    const status = computeDeaStatus(locationDea);
    const nowIso = new Date().toISOString();

    setSubmitting(true);
    setLocationError(null);
    try {
      const batch = writeBatch(db);
      batch.set(
        doc(db, `projects/${targetProjectId}/deas/${locationDea.id}`),
        { coordinates: coords },
        { merge: true },
      );
      batch.set(
        doc(db, `dea_locations/${locationDea.id}`),
        {
          location: locationDea.location,
          coordinates: coords,
          status,
          projectId: targetProjectId,
          updatedAt: nowIso,
        },
        { merge: true },
      );
      await batch.commit();
      setLocationDea(null);
      setLocationProjectId(null);
      setLatInput('');
      setLngInput('');
      setPageNotice(null);
    } catch (err) {
      logger.error('Error actualizando ubicación pública DEA:', err);
      setLocationError(
        'No pudimos guardar la ubicación ni actualizar el mapa público. Reintenta en unos segundos.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const submitChecklist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDEA || !selectedProject || !user) return;
    if (submitting) return;

    const projectMismatchNotice = guardDeaProjectMatch(
      selectedDeaProjectId,
      selectedProject.id,
    );
    if (projectMismatchNotice) {
      setErrorMessage(projectMismatchNotice);
      return;
    }

    const targetProjectId = selectedDeaProjectId!;
    const completedOk = isChecklistComplete(checklist);
    const performedAt = new Date().toISOString().split('T')[0];

    if (!pendingInspectionIdRef.current) {
      pendingInspectionIdRef.current = `ins-${randomId()}`;
    }
    const inspection: DeaInspection = {
      id: pendingInspectionIdRef.current,
      deaId: selectedDEA.id,
      performedAt,
      performedByUid: user.uid,
      performedByName: user.displayName ?? user.email ?? user.uid,
      checklist,
    };

    // P132-05: compute derived post-inspection status for the public mirror.
    const nextPublicStatus = computeDeaStatus({
      batteryExpiry: selectedDEA.batteryExpiry,
      padsExpiry: selectedDEA.padsExpiry,
      lastCheck: performedAt,
      criticalOverride: !completedOk,
    });

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const basePath = `projects/${targetProjectId}/deas`;
      // P132-03 + P132-05: atomic batch write — inspection history + master +
      // public `dea_locations` mirror (sanitized, zero PII).
      const batch = writeBatch(db);
      batch.set(
        doc(db, `${basePath}/${selectedDEA.id}/inspections/${inspection.id}`),
        { ...inspection, createdAt: serverTimestamp() },
      );
      batch.set(
        doc(db, `${basePath}/${selectedDEA.id}`),
        {
          lastCheck: performedAt,
          criticalOverride: !completedOk,
        },
        { merge: true },
      );
      batch.set(
        doc(db, `dea_locations/${selectedDEA.id}`),
        {
          location: selectedDEA.location,
          status: nextPublicStatus,
          projectId: targetProjectId,
          updatedAt: new Date().toISOString(),
          ...(selectedDEA.coordinates ? { coordinates: selectedDEA.coordinates } : {}),
        },
        { merge: true },
      );
      await batch.commit();

      pendingInspectionIdRef.current = null;
      setIsChecklistOpen(false);
      setSelectedDEA(null);
      setSelectedDeaProjectId(null);
      setChecklist(EMPTY_CHECKLIST);
    } catch (err) {
      logger.error('Error registrando inspección DEA:', err);
      setErrorMessage(
        t(
          'deaZones.errorInspection',
          'No pudimos guardar la inspección. Reintenta en unos segundos.',
        ) as string,
      );
    } finally {
      setSubmitting(false);
    }
  };

  const submitRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProject || !user) return;
    if (submitting) return;

    const projectMismatchNotice = guardDeaProjectMatch(
      registerProjectId,
      selectedProject.id,
    );
    if (projectMismatchNotice) {
      setErrorMessage(projectMismatchNotice);
      return;
    }

    if (
      !registerForm.location.trim() ||
      !registerForm.batteryExpiry ||
      !registerForm.padsExpiry ||
      !registerForm.assignedToName.trim()
    ) {
      setErrorMessage(
        t('deaZones.formIncomplete', 'Completa ubicación, fechas y responsable.') as string,
      );
      return;
    }

    const targetProjectId = registerProjectId!;
    const id = `dea-${Date.now()}-${randomId()}`;
    const newDea: Dea = {
      id,
      location: registerForm.location.trim(),
      description: registerForm.description.trim(),
      batteryExpiry: registerForm.batteryExpiry,
      padsExpiry: registerForm.padsExpiry,
      lastCheck: '',
      assignedToUid: user.uid,
      assignedToName: registerForm.assignedToName.trim(),
      createdAt: new Date().toISOString(),
      createdBy: user.uid,
      ...(registerForm.coordinates ? { coordinates: registerForm.coordinates } : {}),
    };

    setSubmitting(true);
    setErrorMessage(null);
    try {
      await setDoc(
        doc(db, `projects/${targetProjectId}/deas/${id}`),
        newDea,
      );
      // P132-05: if coordinates exist, publish sanitized public mirror and
      // surface any failure visibly (do NOT close modal as success on failure).
      if (newDea.coordinates) {
        try {
          await setDoc(doc(db, `dea_locations/${id}`), {
            location: newDea.location,
            coordinates: newDea.coordinates,
            status: computeDeaStatus(newDea),
            projectId: targetProjectId,
            updatedAt: newDea.createdAt,
          });
        } catch (mirrorErr) {
          logger.warn('No se pudo publicar el DEA al mapa público', { error: mirrorErr });
          setErrorMessage(
            'El alta quedó guardada en el proyecto, pero el mapa público no se actualizó. Completa o reintenta la ubicación desde la tarjeta del DEA.',
          );
          return;
        }
      } else {
        setPageNotice(
          'DEA registrado sin coordenadas geográficas: no aparecerá en el mapa público hasta completar su ubicación.',
        );
      }
      setIsRegisterOpen(false);
      setRegisterProjectId(null);
      setRegisterForm(EMPTY_REGISTER);
    } catch (err) {
      logger.error('Error registrando nuevo DEA:', err);
      setErrorMessage(
        t(
          'deaZones.errorRegister',
          'No pudimos registrar el DEA. Verifica tu permiso en este proyecto.',
        ) as string,
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (!selectedProject) {
    return (
      <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto">
        <Card className="p-6 border-amber-500/20 bg-amber-500/5">
          <p className="text-amber-200">
            {t(
              'deaZones.noProject',
              'Selecciona un proyecto para gestionar sus DEAs.',
            )}
          </p>
        </Card>
      </div>
    );
  }

  const operationalCount = enrichedDeas.filter((d) => d.status === 'operational').length;
  const warningCount = enrichedDeas.filter((d) => d.status === 'warning').length;
  const criticalCount = enrichedDeas.filter((d) => d.status === 'critical').length;

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
        <div>
          <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-primary-token uppercase tracking-tighter leading-tight flex items-center gap-3">
            <HeartPulse className="w-8 h-8 text-rose-500" />
            {t('deaZones.title', 'Zonas DEA')}
          </h1>
          <p className="text-[9px] sm:text-[10px] font-bold text-muted-token uppercase tracking-[0.2em] sm:tracking-[0.3em] mt-2">
            {t(
              'deaZones.subtitle',
              'Ley 21.156 - Desfibriladores Externos Automáticos',
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {(fromCache || hasPendingWrites) && !loadError && (
            <span
              data-testid="dea-zones-cache-chip"
              role="status"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-bold uppercase tracking-wider border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
            >
              <CloudOff className="w-3.5 h-3.5" aria-hidden="true" />
              {hasPendingWrites
                ? 'Cambios pendientes de sincronizar'
                : 'Datos en caché local'}
            </span>
          )}
          {missingCoordsCount > 0 && !loadError && (
            <span
              data-testid="dea-zones-missing-coords-count"
              role="status"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-bold uppercase tracking-wider border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
            >
              <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
              {`${missingCoordsCount} sin ubicación pública`}
            </span>
          )}
          <Button className="shrink-0" onClick={handleRegisterNew}>
            <Plus className="w-4 h-4 mr-2" />
            {t('deaZones.registerNew', 'Registrar Nuevo DEA')}
          </Button>
        </div>
      </div>

      {pageNotice && (
        <div
          role="status"
          data-testid="dea-zones-no-coords-notice"
          className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-300 flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{pageNotice}</span>
        </div>
      )}

      <NearestDeaFinder deas={safeDeas} />

      {/* Stats Overview */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="p-4 border-emerald-500/20 bg-emerald-500/5" data-testid="dea-zones-stat-operational">
          <div className="flex items-center gap-3">
            <div className="p-3 bg-emerald-500/20 rounded-xl">
              <CheckCircle2 className="w-6 h-6 text-emerald-500" />
            </div>
            <div>
              <p className="text-2xl font-black text-primary-token">{operationalCount}</p>
              <p className="text-xs font-bold text-emerald-500 uppercase tracking-wider">
                {t('deaZones.statsOperational', 'Operativos')}
              </p>
            </div>
          </div>
        </Card>
        <Card className="p-4 border-amber-500/20 bg-amber-500/5" data-testid="dea-zones-stat-warning">
          <div className="flex items-center gap-3">
            <div className="p-3 bg-amber-500/20 rounded-xl">
              <AlertTriangle className="w-6 h-6 text-amber-500" />
            </div>
            <div>
              <p className="text-2xl font-black text-primary-token">{warningCount}</p>
              <p className="text-xs font-bold text-amber-500 uppercase tracking-wider">
                {t('deaZones.statsWarning', 'Por Vencer')}
              </p>
            </div>
          </div>
        </Card>
        <Card className="p-4 border-rose-500/20 bg-rose-500/5" data-testid="dea-zones-stat-critical">
          <div className="flex items-center gap-3">
            <div className="p-3 bg-rose-500/20 rounded-xl">
              <ShieldAlert className="w-6 h-6 text-rose-500" />
            </div>
            <div>
              <p className="text-2xl font-black text-primary-token">{criticalCount}</p>
              <p className="text-xs font-bold text-rose-500 uppercase tracking-wider">
                {t('deaZones.statsCritical', 'Críticos')}
              </p>
            </div>
          </div>
        </Card>
      </div>

      {/* Loading vs read error vs real empty state vs grid (P132-04) */}
      {loading ? (
        <Card className="p-8 text-center">
          <p className="text-muted-token text-sm">
            {t('deaZones.loading', 'Cargando DEAs...')}
          </p>
        </Card>
      ) : loadError ? (
        <Card
          className="p-6 border-rose-500/30 bg-rose-500/10"
          data-testid="dea-zones-load-error"
        >
          <div className="flex items-start gap-3 text-rose-600 dark:text-rose-300" role="alert">
            <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-sm font-bold">
                {'No pudimos cargar los DEAs de este proyecto.'}
              </p>
              <p className="text-xs opacity-90">{humanErrorMessage(loadError)}</p>
            </div>
          </div>
        </Card>
      ) : enrichedDeas.length === 0 ? (
        <Card className="p-12 text-center border-default-token bg-surface">
          <HeartPulse className="w-16 h-16 mx-auto text-muted-token mb-4" />
          <h3 className="text-xl font-bold text-primary-token mb-2">
            {t('deaZones.emptyTitle', 'Sin DEAs registrados')}
          </h3>
          <p className="text-sm text-muted-token mb-6 max-w-md mx-auto">
            {t(
              'deaZones.emptyBody',
              'Empieza el registro de los desfibriladores instalados en este proyecto. Ley 21.156 requiere inventario documentado y mantenimiento mensual.',
            )}
          </p>
          <Button onClick={handleRegisterNew}>
            <Plus className="w-4 h-4 mr-2" />
            {t('deaZones.emptyCTA', 'Registrar Primer DEA')}
          </Button>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {enrichedDeas.map((dea, index) => (
            <motion.div
              key={dea.id}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: index * 0.1 }}
            >
              <Card
                className={`p-6 border ${getStatusColor(dea.status)} transition-all hover:scale-[1.02]`}
              >
                <div className="flex justify-between items-start mb-4">
                  <div className="flex items-center gap-3">
                    <div
                      className={`p-2 rounded-lg bg-surface border ${getStatusColor(dea.status)}`}
                    >
                      {getStatusIcon(dea.status)}
                    </div>
                    <div>
                      <h3 className="text-lg font-bold text-primary-token">{dea.location}</h3>
                      <p className="text-xs text-muted-token">{dea.description}</p>
                    </div>
                  </div>
                </div>

                <div className="space-y-3 mb-6">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-token flex items-center gap-2">
                      <Battery className="w-4 h-4" /> {t('deaZones.battery', 'Batería')}
                    </span>
                    <span className="text-primary-token font-medium">{dea.batteryExpiry}</span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-token flex items-center gap-2">
                      <Activity className="w-4 h-4" /> {t('deaZones.pads', 'Parches')}
                    </span>
                    <span className="text-primary-token font-medium">{dea.padsExpiry}</span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-token flex items-center gap-2">
                      <Calendar className="w-4 h-4" />{' '}
                      {t('deaZones.lastCheck', 'Última Rev.')}
                    </span>
                    <span className="text-primary-token font-medium">
                      {dea.lastCheck || 'Sin inspección registrada'}
                    </span>
                  </div>
                </div>

                <div className="space-y-2">
                  <Button
                    className="w-full"
                    variant={dea.status === 'critical' ? 'primary' : 'secondary'}
                    onClick={() => handlePerformCheck(dea)}
                  >
                    <FileText className="w-4 h-4 mr-2" />
                    {t('deaZones.inspect', 'Realizar Inspección')}
                  </Button>
                  <button
                    type="button"
                    data-testid={`dea-card-location-btn-${dea.id}`}
                    onClick={() => handleOpenLocationModal(dea)}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-default-token bg-surface px-3 py-2 text-xs font-bold text-secondary-token hover:border-emerald-500/50"
                  >
                    <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
                    {dea.coordinates ? 'Actualizar ubicación pública' : 'Completar ubicación pública'}
                  </button>
                </div>
              </Card>
            </motion.div>
          ))}
        </div>
      )}

      {/* Checklist Modal */}
      {isChecklistOpen && selectedDEA && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-surface border border-default-token rounded-2xl p-6 max-w-md w-full shadow-2xl max-h-[90vh] overflow-y-auto"
          >
            <h2 className="text-xl font-bold text-primary-token mb-2">
              {t('deaZones.inspectModal', 'Inspección Mensual DEA')}
            </h2>
            <p className="text-sm text-muted-token mb-6 flex items-center gap-2">
              <MapPin className="w-4 h-4" /> {selectedDEA.location}
            </p>

            <form onSubmit={submitChecklist} className="space-y-4">
              {[
                {
                  key: 'statusLightGreen' as const,
                  label: t(
                    'deaZones.checkItem1',
                    'Luz indicadora de estado parpadeando en verde',
                  ),
                },
                {
                  key: 'batteryConnectedValid' as const,
                  label: t(
                    'deaZones.checkItem2',
                    'Batería conectada y dentro de fecha útil',
                  ),
                },
                {
                  key: 'padsSealedValid' as const,
                  label: t(
                    'deaZones.checkItem3',
                    'Parches pediátricos y adultos sellados y vigentes',
                  ),
                },
                {
                  key: 'responseKitComplete' as const,
                  label: t(
                    'deaZones.checkItem4',
                    'Kit de respuesta (tijeras, rasuradora, mascarilla) completo',
                  ),
                },
                {
                  key: 'cabinetIntactAlarmOperative' as const,
                  label: t(
                    'deaZones.checkItem5',
                    'Gabinete sin daños y alarma sonora operativa',
                  ),
                },
              ].map((item) => (
                <label
                  key={item.key}
                  className="flex items-start gap-3 p-3 rounded-xl bg-elevated border border-default-token cursor-pointer hover:bg-elevated/80 transition-colors"
                >
                  <input
                    type="checkbox"
                    checked={checklist[item.key]}
                    onChange={(e) => {
                      pendingInspectionIdRef.current = null;
                      setChecklist((prev) => ({ ...prev, [item.key]: e.target.checked }));
                    }}
                    className="mt-1 w-4 h-4 rounded border-zinc-600 text-emerald-500 focus:ring-emerald-500/50 bg-surface"
                  />
                  <span className="text-sm text-secondary-token">{String(item.label)}</span>
                </label>
              ))}

              {errorMessage && (
                <p className="text-sm text-rose-400" role="alert">
                  {humanErrorMessage(errorMessage)}
                </p>
              )}

              <div className="pt-4 flex gap-3">
                <Button
                  type="button"
                  variant="secondary"
                  className="flex-1"
                  onClick={() => {
                    pendingInspectionIdRef.current = null;
                    setIsChecklistOpen(false);
                    setSelectedDEA(null);
                    setSelectedDeaProjectId(null);
                    setChecklist(EMPTY_CHECKLIST);
                  }}
                  disabled={submitting}
                >
                  {t('common.cancel', 'Cancelar')}
                </Button>
                <Button
                  type="submit"
                  className="flex-1 bg-[#4db6ac] hover:bg-[#3a9e95] text-white"
                  disabled={submitting}
                >
                  {submitting
                    ? t('deaZones.saving', 'Guardando...')
                    : t('deaZones.approveInspection', 'Guardar Inspección')}
                </Button>
              </div>
            </form>
          </motion.div>
        </div>
      )}

      {/* P132-05: Location completion / public mirror retry modal */}
      {locationDea && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm"
          data-testid="dea-location-modal"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-surface border border-default-token rounded-2xl p-6 max-w-md w-full shadow-2xl space-y-4"
          >
            <h2 className="text-lg font-bold text-primary-token">
              {'Ubicación geográfica pública'}
            </h2>
            <p className="text-xs text-muted-token">
              {`Completa las coordenadas de "${locationDea.location}" para publicarlo en el buscador público de DEA.`}
            </p>
            <form onSubmit={submitLocation} className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-xs font-bold text-muted-token uppercase">
                  {'Latitud'}
                  <input
                    type="number"
                    step="any"
                    value={latInput}
                    onChange={(e) => setLatInput(e.target.value)}
                    placeholder="-33.4500"
                    required
                    data-testid="dea-location-lat-input"
                    className="mt-1 w-full px-3 py-2 rounded-xl bg-surface border border-default-token text-primary-token text-sm"
                  />
                </label>
                <label className="block text-xs font-bold text-muted-token uppercase">
                  {'Longitud'}
                  <input
                    type="number"
                    step="any"
                    value={lngInput}
                    onChange={(e) => setLngInput(e.target.value)}
                    placeholder="-70.6600"
                    required
                    data-testid="dea-location-lng-input"
                    className="mt-1 w-full px-3 py-2 rounded-xl bg-surface border border-default-token text-primary-token text-sm"
                  />
                </label>
              </div>
              {locationError && (
                <p className="text-sm text-rose-400" role="alert" data-testid="dea-location-error">
                  {humanErrorMessage(locationError)}
                </p>
              )}
              <div className="pt-2 flex gap-3">
                <Button
                  type="button"
                  variant="secondary"
                  className="flex-1"
                  onClick={() => {
                    setLocationDea(null);
                    setLocationProjectId(null);
                    setLocationError(null);
                  }}
                  disabled={submitting}
                >
                  {t('common.cancel', 'Cancelar')}
                </Button>
                <Button
                  type="submit"
                  className="flex-1 bg-[#4db6ac] hover:bg-[#3a9e95] text-white"
                  disabled={submitting}
                  data-testid="dea-location-save-btn"
                >
                  {submitting ? 'Guardando…' : 'Guardar y publicar'}
                </Button>
              </div>
            </form>
          </motion.div>
        </div>
      )}

      {/* Register Modal */}
      {isRegisterOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-surface border border-default-token rounded-2xl p-6 max-w-md w-full shadow-2xl max-h-[90vh] overflow-y-auto"
          >
            <h2 className="text-xl font-bold text-primary-token mb-6">
              {t('deaZones.registerModal', 'Registrar Nuevo DEA')}
            </h2>

            <form onSubmit={submitRegister} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-muted-token uppercase tracking-wide mb-1.5">
                  {t('deaZones.fieldLocation', 'Ubicación')}
                </label>
                <input
                  type="text"
                  value={registerForm.location}
                  onChange={(e) =>
                    setRegisterForm((prev) => ({ ...prev, location: e.target.value }))
                  }
                  placeholder="Recepción Principal"
                  required
                  className="w-full px-3 py-2 rounded-xl bg-surface border border-default-token text-primary-token focus:outline-none focus:border-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-muted-token uppercase tracking-wide mb-1.5">
                  {t('deaZones.fieldCoordinates', 'Ubicación geográfica (para el buscador)')}
                </label>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator === 'undefined' || !navigator.geolocation) return;
                    navigator.geolocation.getCurrentPosition(
                      (p) =>
                        setRegisterForm((prev) => ({
                          ...prev,
                          coordinates: { lat: p.coords.latitude, lng: p.coords.longitude },
                        })),
                      () => {
                        /* permission denied / unavailable → leave unset */
                      },
                      { enableHighAccuracy: true, timeout: 10_000 },
                    );
                  }}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-default-token bg-surface py-2 text-sm font-bold text-emerald-400 hover:border-emerald-500"
                >
                  <MapPin className="h-4 w-4" />
                  {registerForm.coordinates
                    ? `${registerForm.coordinates.lat.toFixed(5)}, ${registerForm.coordinates.lng.toFixed(5)}`
                    : t('deaZones.useMyLocation', 'Usar mi ubicación actual')}
                </button>
              </div>
              <div>
                <label className="block text-xs font-bold text-muted-token uppercase tracking-wide mb-1.5">
                  {t('deaZones.fieldDescription', 'Detalle de Posición')}
                </label>
                <input
                  type="text"
                  value={registerForm.description}
                  onChange={(e) =>
                    setRegisterForm((prev) => ({ ...prev, description: e.target.value }))
                  }
                  placeholder="Muro este, junto a extintor"
                  className="w-full px-3 py-2 rounded-xl bg-surface border border-default-token text-primary-token focus:outline-none focus:border-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-muted-token uppercase tracking-wide mb-1.5">
                  {t('deaZones.fieldBattery', 'Vencimiento Batería')}
                </label>
                <input
                  type="date"
                  value={registerForm.batteryExpiry}
                  onChange={(e) =>
                    setRegisterForm((prev) => ({ ...prev, batteryExpiry: e.target.value }))
                  }
                  required
                  className="w-full px-3 py-2 rounded-xl bg-surface border border-default-token text-primary-token focus:outline-none focus:border-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-muted-token uppercase tracking-wide mb-1.5">
                  {t('deaZones.fieldPads', 'Vencimiento Parches')}
                </label>
                <input
                  type="date"
                  value={registerForm.padsExpiry}
                  onChange={(e) =>
                    setRegisterForm((prev) => ({ ...prev, padsExpiry: e.target.value }))
                  }
                  required
                  className="w-full px-3 py-2 rounded-xl bg-surface border border-default-token text-primary-token focus:outline-none focus:border-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-muted-token uppercase tracking-wide mb-1.5">
                  {t('deaZones.fieldAssignee', 'Responsable de Mantenimiento')}
                </label>
                <input
                  type="text"
                  value={registerForm.assignedToName}
                  onChange={(e) =>
                    setRegisterForm((prev) => ({ ...prev, assignedToName: e.target.value }))
                  }
                  placeholder="Nombre del responsable"
                  required
                  className="w-full px-3 py-2 rounded-xl bg-surface border border-default-token text-primary-token focus:outline-none focus:border-emerald-500"
                />
              </div>

              {errorMessage && (
                <p className="text-sm text-rose-400" role="alert">
                  {humanErrorMessage(errorMessage)}
                </p>
              )}

              <div className="pt-4 flex gap-3">
                <Button
                  type="button"
                  variant="secondary"
                  className="flex-1"
                  onClick={() => {
                    setIsRegisterOpen(false);
                    setRegisterProjectId(null);
                    setRegisterForm(EMPTY_REGISTER);
                  }}
                  disabled={submitting}
                >
                  {t('common.cancel', 'Cancelar')}
                </Button>
                <Button
                  type="submit"
                  className="flex-1 bg-[#4db6ac] hover:bg-[#3a9e95] text-white"
                  disabled={submitting}
                >
                  {submitting
                    ? t('deaZones.saving', 'Guardando...')
                    : t('deaZones.register', 'Registrar DEA')}
                </Button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </div>
  );
}
