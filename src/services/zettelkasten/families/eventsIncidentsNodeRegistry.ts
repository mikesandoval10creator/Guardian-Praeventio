// SPDX-License-Identifier: MIT
// Static catalog for the EVENTS & INCIDENTS family (68 nodes).

import type { FamilyNodeSpec } from './climateNodeRegistry';

const ROW = (id: string, description: string, source: string, producer = 'src/server/routes/incidents.ts', consumers: readonly string[] = ['src/pages/RiskNetwork.tsx']): FamilyNodeSpec => ({
  id, description, producerHint: producer, consumerHints: consumers, source,
});

export const EVENTS_INCIDENTS_NODES: ReadonlyArray<FamilyNodeSpec> = [
  ROW('man-down-event', 'Evento man-down detectado por beacon BLE.', 'internal', 'src/services/loneWorker/manDownTimer.ts', ['src/pages/Dashboard.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('man-down-cancelled-by-user', 'Man-down cancelado manualmente por el usuario.', 'internal', 'src/services/loneWorker/manDownTimer.ts', ['src/pages/Dashboard.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('man-down-confirmed', 'Man-down confirmado tras ventana de gracia.', 'internal', 'src/server/routes/maintenance.ts', ['src/pages/Dashboard.tsx', 'src/pages/RiskNetwork.tsx']),
  // Fase 3 (2026-12-27) — lone-worker escalation cron (el job no tiene projectId:
  // la emision va en el closure notifyForLevel de routes/maintenance.ts, que si
  // lo tiene, y ahi se cita el id).
  ROW('lone-worker-escalated', 'Escalamiento de trabajador solo sin check-in o con pedido de ayuda.', 'internal', 'src/server/routes/maintenance.ts', ['src/pages/Dashboard.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('geofence-breach-entry', 'Entrada a geofence restringida.', 'internal', 'src/services/systemEngine/policies/geofenceToSos.ts', ['src/pages/Dashboard.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('geofence-breach-exit', 'Salida no autorizada de geofence.', 'internal', 'src/services/systemEngine/policies/geofenceToSos.ts', ['src/pages/Dashboard.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('geofence-restricted-zone-violation', 'Violacion a zona restringida (ATEX, voladura).', 'DS-132', 'src/services/systemEngine/policies/geofenceToSos.ts', ['src/pages/Dashboard.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('near-miss', 'Cuasi-accidente reportado.', 'Ley-16744', 'src/server/routes/incidents.ts', ['src/services/sif/sifPrecursorClassifier.ts', 'src/services/zettelkasten/canonical/ontologyBridge.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('first-aid-event', 'Atencion de primeros auxilios.', 'Ley-16744', 'src/server/routes/incidents.ts', ['src/pages/IncidentReport.tsx', 'src/pages/Medicine.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('lost-time-injury', 'Lesion con tiempo perdido (LTI).', 'Ley-16744', 'src/server/routes/incidents.ts', ['src/pages/IncidentReport.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('restricted-work-injury', 'Lesion con trabajo restringido.', 'Ley-16744', 'src/server/routes/incidents.ts', ['src/pages/IncidentReport.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('medical-treatment-injury', 'Lesion con tratamiento medico.', 'Ley-16744', 'src/server/routes/incidents.ts', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('fatality', 'Accidente con resultado fatal.', 'Ley-16744', 'src/server/routes/incidents.ts', ['src/pages/IncidentReport.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('property-damage', 'Dano material sin lesion.', 'internal', 'src/server/routes/incidents.ts', ['src/pages/IncidentReport.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('environmental-spill', 'Derrame ambiental reportable.', 'DS-43', 'src/server/routes/incidents.ts', ['src/pages/IncidentReport.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('fire-event', 'Evento de incendio.', 'NFPA-14', 'src/server/routes/incidents.ts', ['src/services/zettelkasten/canonical/ontologyBridge.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('explosion-event', 'Evento de explosion.', 'NFPA-30', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('electric-arc-event', 'Evento de arco electrico.', 'NFPA-70E', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('fall-from-height', 'Caida de altura.', 'OSHA-1926-451', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('struck-by', 'Golpe por objeto en movimiento.', 'DS-594', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('caught-in-between', 'Atrapamiento entre objetos.', 'DS-594', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('overexertion-event', 'Sobreesfuerzo musculo-esqueletico.', 'SUSESO', 'src/server/routes/incidents.ts', ['src/pages/Ergonomics.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('exposure-acute', 'Exposicion aguda a agente.', 'DS-594', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('exposure-chronic-flag', 'Marcador de exposicion cronica acumulada.', 'DS-594', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('asphyxiation-risk-event', 'Riesgo de asfixia en espacio confinado.', 'OSHA-1910-146', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('crush-event', 'Aplastamiento.', 'DS-594', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('cut-laceration', 'Corte o laceracion.', 'EN-388', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('burn-thermal', 'Quemadura termica.', 'NFPA-2112', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('burn-chemical', 'Quemadura quimica.', 'EN-374', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('burn-electrical', 'Quemadura electrica.', 'NFPA-70E', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('gas-release-event', 'Liberacion no controlada de gas.', 'DS-66', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('lel-proximity-warning', 'Cercania a LEL detectada por sensor.', 'OSHA-1910-146', 'src/services/sensorBus/publishSensorEvent.ts', ['src/pages/Telemetry.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('odor-anomaly-report', 'Reporte ciudadano de olor anomalo.', 'internal', 'src/server/routes/incidents.ts', ['src/pages/RootCauseInvestigation.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('noise-overexposure-event', 'Sobreexposicion a ruido (PREXOR).', 'SUSESO', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('vibration-overexposure-event', 'Sobreexposicion a vibracion mano-brazo o cuerpo entero.', 'DS-594', 'src/server/routes/incidents.ts', ['src/pages/Ergonomics.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('evacuation-triggered', 'Evacuacion iniciada.', 'DS-594', 'src/pages/EmergenciaAvanzada.tsx', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('evacuation-completed', 'Evacuacion completada con conteo final.', 'DS-594', 'src/pages/EmergenciaAvanzada.tsx', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('shelter-in-place-triggered', 'Refugio en lugar activado.', 'DS-594', 'src/pages/EmergenciaAvanzada.tsx', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('lockdown-triggered', 'Bloqueo de instalacion activado.', 'internal', 'src/pages/EmergenciaAvanzada.tsx', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('rescue-team-dispatched', 'Equipo de rescate despachado.', 'OSHA-1910-146', 'src/pages/EmergenciaAvanzada.tsx', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('medevac-dispatched', 'Evacuacion medica despachada.', 'Ley-16744', 'src/pages/EmergenciaAvanzada.tsx', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('iper-finding', 'Hallazgo IPER en matriz de riesgos.', 'ISO-45001', 'src/pages/MatrizIper.tsx', ['src/services/audit/expressBundlePayload.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('iper-finding-closed', 'Hallazgo IPER cerrado con verificacion.', 'ISO-45001', 'src/pages/MatrizIper.tsx', ['src/pages/MatrizIper.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('iper-corrective-action-overdue', 'Accion correctiva IPER vencida.', 'ISO-45001', 'src/pages/MatrizIper.tsx', ['src/pages/MatrizIper.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('audit-finding', 'Hallazgo de auditoria.', 'ISO-45001', 'src/pages/Audits.tsx', ['src/pages/RootCauseInvestigation.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('audit-non-conformity', 'No conformidad de auditoria.', 'ISO-45001', 'src/pages/Audits.tsx', ['src/pages/RootCauseInvestigation.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('audit-observation', 'Observacion de auditoria.', 'ISO-45001', 'src/pages/Audits.tsx', ['src/pages/RootCauseInvestigation.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('inspection-pre-task', 'Inspeccion pre-tarea (5 pasos).', 'internal', 'src/services/inspections/offlineInspectionService.ts', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('inspection-equipment', 'Inspeccion de equipo critico.', 'NCh-432', 'src/services/inspections/offlineInspectionService.ts', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('inspection-area', 'Inspeccion de area de trabajo.', 'DS-594', 'src/services/inspections/offlineInspectionService.ts', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('permit-issued', 'Permiso emitido.', 'internal', 'src/services/workPermits/permitLifecycleAdvisor.ts', ['src/pages/WorkPermits.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('permit-revoked', 'Permiso revocado.', 'internal', 'src/services/workPermits/permitLifecycleAdvisor.ts', ['src/pages/WorkPermits.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('permit-expired', 'Permiso expirado.', 'internal', 'src/server/routes/maintenance.ts', ['src/pages/WorkPermits.tsx', 'src/pages/RiskNetwork.tsx']),
  // Fase 3 (2026-12-27) — brigade resource expiry reaper
  // (`checkExpiredBrigadeResources.ts`). Vencimiento de un recurso de emergencia
  // (extintor, DEA, botiquin, lavaojos, ducha, red humeda, kit antiderrame).
  ROW('brigade-resource-expired', 'Recurso de emergencia de brigada con carga/certificacion vencida.', 'internal', 'src/server/jobs/checkExpiredBrigadeResources.ts', ['src/pages/EmergencyGenerator.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('stop-work-issued', 'Detencion de trabajo (Stop Work) emitida.', 'ISO-45001', 'src/server/routes/incidents.ts', ['src/pages/StoppageMonitor.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('stop-work-lifted', 'Detencion de trabajo levantada.', 'ISO-45001', 'src/server/routes/incidents.ts', ['src/pages/StoppageMonitor.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('sif-precursor', 'Precursor de lesion grave/fatalidad (SIF).', 'internal', 'src/server/routes/incidents.ts', ['src/pages/IncidentReport.tsx', 'src/pages/Dashboard.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('lessons-learned-published', 'Leccion aprendida publicada.', 'ISO-45001', 'src/services/zettelkasten/flows/incidentLessonTrainingFlow.ts', ['src/server/routes/incidentFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('safety-alert-broadcast', 'Alerta de seguridad difundida masivamente.', 'internal', 'src/server/routes/incidents.ts', ['src/pages/MuralDinamico.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('incident-investigation-opened', 'Investigacion de incidente abierta.', 'Ley-16744', 'src/services/zettelkasten/flows/incidentLessonTrainingFlow.ts', ['src/server/routes/incidentFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('incident-investigation-closed', 'Investigacion de incidente cerrada.', 'Ley-16744', 'src/services/zettelkasten/flows/incidentLessonTrainingFlow.ts', ['src/server/routes/incidentFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('falling-objects', 'Objetos en caida desde altura (riesgo derivado).', 'OSHA-1926-451', 'src/server/routes/incidents.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  // PR 1C-2 — la cadena de incidente (CHAIN_TYPES, incidentFlow.ts:945) y horómetro
  ROW('incident-reported', 'Incidente reportado (antes de la investigacion).', 'Ley-16744', 'src/server/routes/incidentFlow.ts', ['src/services/zettelkasten/flows/incidentLessonTrainingFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('root-cause-identified', 'Causa raiz identificada en la investigacion.', 'ISO-45001', 'src/server/routes/incidentFlow.ts', ['src/services/zettelkasten/flows/incidentLessonTrainingFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('microtraining-assigned', 'Microcapacitacion asignada tras la leccion.', 'Ley-16744', 'src/server/routes/incidentFlow.ts', ['src/services/zettelkasten/flows/incidentLessonTrainingFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('microtraining-completed', 'Microcapacitacion completada.', 'Ley-16744', 'src/server/routes/incidentFlow.ts', ['src/pages/Attendance.tsx', 'src/services/zettelkasten/flows/incidentLessonTrainingFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('horometro-reading', 'Lectura de horometro de un activo.', 'internal', 'src/services/zettelkasten/flows/horometroMaintenanceFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('maintenance-threshold-reached', 'Umbral de mantenimiento alcanzado.', 'internal', 'src/services/zettelkasten/flows/horometroMaintenanceFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('maintenance-task-created', 'Tarea de mantenimiento creada.', 'internal', 'src/services/zettelkasten/flows/horometroMaintenanceFlow.ts', ['src/server/routes/horometro.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('maintenance-task-completed', 'Tarea de mantenimiento completada.', 'internal', 'src/services/zettelkasten/flows/horometroMaintenanceFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
];
