// SPDX-License-Identifier: MIT
// Static catalog for the PERSONAL & EPP family (58 nodes).
//
// NOTA REGULATORIA: el código de `source` 'DS-40' es una clave taxonómica
// estable (legacy). La materia que regulaba (Prevención de Riesgos / ODI,
// ex DS 40) está hoy regida por el DS 44/2024, que derogó el DS 40 el
// 01-02-2025. El código se conserva como join-key; toda cita visible al
// usuario debe referir al DS 44/2024.

import type { FamilyNodeSpec } from './climateNodeRegistry';

const ROW = (id: string, description: string, source: string, producer = 'src/pages/Workers.tsx', consumers: readonly string[] = ['src/pages/RiskNetwork.tsx']): FamilyNodeSpec => ({
  id, description, producerHint: producer, consumerHints: consumers, source,
});

export const PERSONAL_EPP_NODES: ReadonlyArray<FamilyNodeSpec> = [
  ROW('worker-profile', 'Perfil de trabajador con rol y faenas activas.', 'internal', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('worker-medical-clearance', 'Aptitud medica vigente del trabajador.', 'DS-594', 'src/pages/BioAnalysis.tsx', ['src/pages/Attendance.tsx', 'src/pages/Workers.tsx', 'src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('worker-altitude-clearance', 'Aptitud medica para faena sobre 3000m.', 'DS-28', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('worker-confined-space-clearance', 'Aptitud para entrada a espacio confinado.', 'OSHA-1910-146', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('worker-hot-work-permit', 'Permiso vigente para trabajos en caliente.', 'NFPA-51B', 'src/services/workPermits/permitLifecycleAdvisor.ts', ['src/pages/WorkPermits.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('worker-hv-electrical-permit', 'Permiso para trabajos electricos en alta tension.', 'NCh-Elec-4', 'src/services/workPermits/permitLifecycleAdvisor.ts', ['src/pages/Loto.tsx', 'src/pages/WorkPermits.tsx', 'src/pages/Workers.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-helmet', 'Casco de seguridad asignado.', 'NCh-461', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-harness', 'Arnes de cuerpo entero para trabajo en altura.', 'OSHA-1926-451', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-respirator-half', 'Respirador media cara.', 'NIOSH-42-CFR-84', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-respirator-full', 'Respirador cara completa.', 'NIOSH-42-CFR-84', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-respirator-papr', 'Respirador motorizado purificador de aire.', 'NIOSH-42-CFR-84', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-eye-protection', 'Proteccion ocular (lentes/goggles/face shield).', 'ANSI-Z87.1', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-hearing-double', 'Doble proteccion auditiva (tapon + orejera).', 'DS-594', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-hearing-single', 'Proteccion auditiva simple.', 'DS-594', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-gloves-cut-A', 'Guantes anticorte nivel A (EN-388).', 'EN-388', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-gloves-chemical', 'Guantes para riesgo quimico (EN-374).', 'EN-374', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-boots-dielectric', 'Calzado de seguridad dielectrico.', 'NCh-Elec-4', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-boots-steel', 'Calzado de seguridad con punta de acero.', 'EN-12568', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-flame-retardant', 'Vestuario ignifugo (FR).', 'NFPA-2112', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-arc-flash', 'Traje contra arco electrico.', 'NFPA-70E', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-hi-vis', 'Vestuario de alta visibilidad.', 'EN-ISO-20471', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-fall-arrest', 'Sistema de detencion de caidas (linea de vida + arnes).', 'OSHA-1926-451', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('cert-iperc', 'Certificacion IPERC del trabajador.', 'internal', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('cert-altura', 'Certificacion de trabajo en altura.', 'DS-594', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('cert-confinado', 'Certificacion de trabajo en espacio confinado.', 'OSHA-1910-146', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('cert-rigger', 'Certificacion de rigger/aparejador.', 'ASME-B30', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('cert-grua', 'Certificacion de operador de grua.', 'ASME-B30', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('cert-soldador', 'Certificacion AWS/IIW de soldador.', 'AWS-D1.1', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('exam-audiometria', 'Examen de audiometria ocupacional.', 'SUSESO', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('exam-espirometria', 'Examen de espirometria ocupacional.', 'SUSESO', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('exam-vista', 'Examen de visiometria.', 'SUSESO', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('exam-altura-geografica', 'Examen pre-ocupacional para altura geografica.', 'DS-28', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('exam-musculo-esqueletico', 'Examen musculoesqueletico (TMERT).', 'SUSESO', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('exam-psicosensometrico', 'Examen psicosensometrico.', 'SUSESO', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('training-induccion', 'Capacitacion de induccion hombre nuevo.', 'DS-40', 'src/pages/Training.tsx', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('training-charla-5min', 'Charla diaria de seguridad de 5 minutos.', 'internal', 'src/pages/Training.tsx', ['src/pages/Training.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('training-evacuacion', 'Capacitacion en plan de evacuacion.', 'DS-594', 'src/pages/Training.tsx', ['src/services/sync/safetyCriticalDocTypes.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('fatigue-alert', 'Alerta de fatiga del trabajador.', 'SUSESO', 'src/services/zettelkasten/bernoulli/respiratorFatigue.ts', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('biometric-anomaly', 'Anomalia biometrica (HR, SpO2, HRV).', 'internal', 'src/pages/BioAnalysis.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('manual-handling-load', 'Carga de manipulacion manual sobre limite.', 'Ley-20949', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-exposure-pairing', 'Pareo entre EPP asignado y exposicion del trabajador.', 'DS-594', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-fit-test', 'Resultado de fit-test cualitativo/cuantitativo.', 'NIOSH-42-CFR-84', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-replacement-due', 'EPP cuya vida util ha vencido.', 'NIOSH-42-CFR-84', 'src/server/jobs/checkExpiredPpe.ts', ['src/pages/Attendance.tsx', 'src/pages/Workers.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-stockout-warning', 'Advertencia de quiebre de stock de EPP.', 'internal', 'src/server/routes/eppFlow.ts', ['src/pages/CriticalControlsView.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-non-compliance-detected', 'No conformidad detectada en uso de EPP (vision).', 'DS-594', 'src/services/gemini/vision.ts', ['src/pages/SafetyFeed.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('worker-vacation-window', 'Ventana de vacaciones del trabajador.', 'internal', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('worker-shift-pattern', 'Patron de turnos del trabajador.', 'Ley-20949', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('worker-overtime-alert', 'Alerta de sobretiempo sostenido.', 'Ley-20949', 'src/pages/Workers.tsx', ['src/pages/PreShiftRisk.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('subcontractor-credential', 'Credencial vigente de subcontratista.', 'DS-76', 'src/pages/Workers.tsx', ['src/pages/WorkerPortableHistory.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('visitor-induction', 'Induccion entregada a visitante en faena.', 'DS-40', 'src/pages/Workers.tsx', ['src/pages/WorkerPortableHistory.tsx', 'src/pages/RiskNetwork.tsx']),
  // PR 1C-2 — epp-inspection + las 7 etapas EPP (eppInventoryPurchaseFlow.ts, size 7)
  ROW('epp-inspection', 'Inspeccion de EPP en dispositivo (VisionAnalyzer/BioAnalysis).', 'internal', 'src/services/ai/eppDetectorOnDevice.ts', ['src/pages/Attendance.tsx', 'src/pages/Workers.tsx', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-inspection-event', 'Etapa 1: inspeccion EPP completa.', 'internal', 'src/services/zettelkasten/flows/eppInventoryPurchaseFlow.ts', ['src/hooks/useEppFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('epp-item-failed', 'Etapa 2: item de EPP falla la inspeccion.', 'internal', 'src/services/zettelkasten/flows/eppInventoryPurchaseFlow.ts', ['src/hooks/useEppFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('inventory-adjusted', 'Etapa 3: stock ajustado tras la inspeccion.', 'internal', 'src/services/zettelkasten/flows/eppInventoryPurchaseFlow.ts', ['src/hooks/useEppFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('inventory-below-threshold', 'Etapa 4: stock bajo el umbral.', 'internal', 'src/services/zettelkasten/flows/eppInventoryPurchaseFlow.ts', ['src/hooks/useEppFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('purchase-order-suggested', 'Etapa 5: orden de compra sugerida.', 'internal', 'src/services/zettelkasten/flows/eppInventoryPurchaseFlow.ts', ['src/server/routes/eppFlow.ts', 'src/hooks/useEppFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('purchase-order-signed', 'Etapa 6: orden de compra firmada.', 'internal', 'src/services/zettelkasten/flows/eppInventoryPurchaseFlow.ts', ['src/server/routes/eppFlow.ts', 'src/hooks/useEppFlow.ts', 'src/pages/RiskNetwork.tsx']),
  ROW('purchase-order-pdf-generated', 'Etapa 7: PDF de la orden generado.', 'internal', 'src/services/zettelkasten/flows/eppInventoryPurchaseFlow.ts', ['src/hooks/useEppFlow.ts', 'src/pages/RiskNetwork.tsx']),
];
