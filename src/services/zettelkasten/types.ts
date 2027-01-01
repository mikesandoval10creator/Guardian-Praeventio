// SPDX-License-Identifier: MIT
// Shared Zettelkasten payload types for Bernoulli-driven node generators.
// Pure types only — no IO, no React.

export type RiskNodeSeverity = 'info' | 'low' | 'medium' | 'high' | 'critical';

export type BernoulliNodeType =
  | 'hidrante-pressure'
  | 'misting-suppression'
  | 'scaffold-uplift'
  | 'confined-space-vent'
  | 'gas-leak-anomaly'
  | 'mining-extraction'
  | 'hazmat-pipe'
  | 'structural-wind'
  | 'respirator-fatigue'
  | 'pulmonary-altitude'
  | 'micro-wind-energy'
  | 'slope-stability'
  | 'slam-mesh'
  | 'dike-hydrostatic'
  | 'gas-dispersion';

/**
 * PR F8-2 (Ola 4) — 15 canonical `*-alert` IDs from `PHYSICS_NODES`
 * corresponding 1:1 to the legacy `BernoulliNodeType` generators.
 */
export type CanonicalPhysicsAlertNodeType =
  | 'hydrant-alert'
  | 'misting-alert'
  | 'uplift-alert'
  | 'hvac-alert'
  | 'gasleak-alert'
  | 'mineventuri-alert'
  | 'hazmatpipe-alert'
  | 'windload-alert'
  | 'respirator-alert'
  | 'altitude-resp-alert'
  | 'microwind-alert'
  | 'soilflow-alert'
  | 'slamflow-alert'
  | 'damflow-alert'
  | 'plumeflow-alert';

/**
 * PR Z2 (OLA 1) — 45 canonical Bernoulli telemetry IDs (`-q-dynamic`,
 * `-dp-static`, `-q-flow`) from `PHYSICS_NODES` emitted by
 * `src/services/zettelkasten/bernoulli/*.ts`.
 */
export type CanonicalPhysicsPrefix =
  | 'hydrant'
  | 'misting'
  | 'uplift'
  | 'hvac'
  | 'gasleak'
  | 'mineventuri'
  | 'hazmatpipe'
  | 'windload'
  | 'respirator'
  | 'altitude-resp'
  | 'microwind'
  | 'soilflow'
  | 'slamflow'
  | 'damflow'
  | 'plumeflow';

export type CanonicalPhysicsTelemetryNodeType =
  `${CanonicalPhysicsPrefix}-${'q-dynamic' | 'dp-static' | 'q-flow'}`;

/**
 * PR F8-2 (Ola 4) — 8 canonical climate/geotechnical IDs from `CLIMATE_NODES`
 * whose `producerHint` lives in `src/services/zettelkasten/bernoulli/`.
 */
export type CanonicalClimateGeotechNodeType =
  | 'altitude-hypoxia-risk'
  | 'gas-dispersion-plume'
  | 'plume-zone-red'
  | 'plume-zone-orange'
  | 'plume-zone-yellow'
  | 'piezometer-anomaly'
  | 'seepage-zone'
  | 'slope-instability';

/**
 * Sprint 16 — wider Risk node type that includes Bernoulli generators
 * AND non-Bernoulli node kinds (e.g. the safety-learning node emitted
 * by the daily wisdom-capsule pipeline). Keep `BernoulliNodeType`
 * strict so `bernoulliNodeRegistry` (a `Record<BernoulliNodeType, ...>`)
 * remains exhaustive.
 */
/**
 * Incident-Lesson-Training flow node types (Sprint K Bloque 3 §3.5).
 * Cada incidente reportado materializa una vuelta completa del PDCA
 * org-wide: Plan = investigation opened, Do = root cause identificada,
 * Check = lesson published, Act = microtraining assigned/completed →
 * investigation closed. El orquestador (`incidentLessonTrainingFlow.ts`)
 * wirea los nodos con `derived_from` / `causes` / `references` edges
 * para que el trail completo de aprendizaje sea un sub-grafo navegable
 * desde `RiskNetwork.tsx` y el `PDCAClosePanel` UI.
 */
export type IncidentLessonTrainingNodeType =
  | 'incident-reported'
  | 'incident-investigation-opened'
  | 'investigation-opened'
  | 'root-cause-identified'
  | 'lessons-learned-published'
  | 'lesson-published'
  | 'microtraining-assigned'
  | 'microtraining-completed'
  | 'incident-investigation-closed';

/**
 * PR 7-B — 7 canonical stages of `eppInventoryPurchaseFlow.ts`.
 * All 7 IDs already live in `ACCEPTED_NODE_TYPE_IDS` (catalog) and in
 * `BERNOULLI_TYPE_TO_NODE_TYPE` (added by PR F7-1+), so the flow can emit
 * its real canonical `type` instead of masquerading as `'safety-learning'`.
 */
export type EppFlowNodeType =
  | 'epp-inspection-event'
  | 'epp-item-failed'
  | 'inventory-adjusted'
  | 'inventory-below-threshold'
  | 'purchase-order-suggested'
  | 'purchase-order-signed'
  | 'purchase-order-pdf-generated';

/**
 * PR F8-3 (Ola 4) — 32 canonical event IDs from `EVENTS_INCIDENTS_NODES`
 * whose `producerHint` is `src/server/routes/incidents.ts`.
 */
export type IncidentReportZkNodeType =
  | 'near-miss'
  | 'first-aid-event'
  | 'lost-time-injury'
  | 'restricted-work-injury'
  | 'medical-treatment-injury'
  | 'fatality'
  | 'property-damage'
  | 'environmental-spill'
  | 'fire-event'
  | 'explosion-event'
  | 'electric-arc-event'
  | 'fall-from-height'
  | 'struck-by'
  | 'caught-in-between'
  | 'overexertion-event'
  | 'exposure-acute'
  | 'exposure-chronic-flag'
  | 'asphyxiation-risk-event'
  | 'crush-event'
  | 'cut-laceration'
  | 'burn-thermal'
  | 'burn-chemical'
  | 'burn-electrical'
  | 'gas-release-event'
  | 'odor-anomaly-report'
  | 'noise-overexposure-event'
  | 'vibration-overexposure-event'
  | 'stop-work-issued'
  | 'stop-work-lifted'
  | 'sif-precursor'
  | 'safety-alert-broadcast'
  | 'falling-objects';

/**
 * PR F8-3 (Ola 4) — 6 canonical emergency protocol IDs from
 * `EVENTS_INCIDENTS_NODES` whose `producerHint` is `src/pages/EmergenciaAvanzada.tsx`.
 */
export type EmergencyProtocolZkNodeType =
  | 'evacuation-triggered'
  | 'evacuation-completed'
  | 'shelter-in-place-triggered'
  | 'lockdown-triggered'
  | 'rescue-team-dispatched'
  | 'medevac-dispatched';

/**
 * PR F8-4 (Ola 4) — 15 canonical work-permit & worker-authorization IDs whose
 * `producerHint` is `src/services/workPermits/permitLifecycleAdvisor.ts`.
 */
export type WorkPermitZkNodeType =
  | 'permit-issued'
  | 'permit-revoked'
  | 'worker-hot-work-permit'
  | 'worker-hv-electrical-permit'
  | 'permit-trabajo-altura'
  | 'permit-trabajo-caliente'
  | 'permit-espacio-confinado'
  | 'permit-electrico-bt'
  | 'permit-electrico-mt-at'
  | 'permit-izaje-critico'
  | 'permit-excavacion'
  | 'permit-buceo'
  | 'permit-radiografia'
  | 'permit-trabajo-nocturno'
  | 'permit-aislamiento-loto';

/**
 * PR F8-4 (Ola 4) — 2 canonical stoppage IDs emitted by
 * `src/server/routes/stoppage.ts`.
 */
export type StoppageZkNodeType =
  | 'orden-paralizacion'
  | 'levantamiento-paralizacion';

/**
 * PR F8-5 (Ola 4) — 3 canonical SUSESO filing IDs emitted by
 * `src/server/routes/suseso.ts`.
 */
export type SusesoZkNodeType =
  | 'diat'
  | 'diep'
  | 'denuncia-mutual';

/**
 * PR F8-5 (Ola 4) — 7 canonical predictive alert & AI recommendation IDs
 * emitted by `src/server/routes/predictiveAlerts.ts`.
 */
export type PredictiveAlertZkNodeType =
  | 'ai-recommendation-stop-work'
  | 'ai-recommendation-epp'
  | 'ai-recommendation-training'
  | 'ai-recommendation-route'
  | 'ai-recommendation-control'
  | 'ai-alert-triggered'
  | 'ai-alert-escalated';

/**
 * PR F8-5 (Ola 4) — 1 canonical safety-post/CPHS bulletin ID emitted by
 * `src/server/routes/safetyPosts.ts`.
 */
export type SafetyPostZkNodeType = 'comunicado-cphs';

/**
 * PR F8-6a (Ola 4) — 46 `asset-*` + 2 `beacon-ble-*` canonical IDs from
 * `ASSETS_FAENA_NODES` emitted by `src/server/routes/equipmentQr.ts`.
 */
export type EquipmentAssetZkNodeType =
  | 'asset-grua-torre'
  | 'asset-grua-movil'
  | 'asset-grua-pluma'
  | 'asset-grua-puente'
  | 'asset-andamio-tubular'
  | 'asset-andamio-colgante'
  | 'asset-andamio-multidireccional'
  | 'asset-plataforma-elevadora'
  | 'asset-tijera'
  | 'asset-brazo-articulado'
  | 'asset-hidrante'
  | 'asset-bie'
  | 'asset-rociador'
  | 'asset-extintor'
  | 'asset-tanque-hazmat'
  | 'asset-tanque-combustible'
  | 'asset-tanque-glp'
  | 'asset-cilindro-gas'
  | 'asset-bombona-soldadura'
  | 'asset-tuberia-proceso'
  | 'asset-tuberia-incendio'
  | 'asset-ducto-ventilacion'
  | 'asset-bomba-centrifuga'
  | 'asset-compresor-aire'
  | 'asset-generador'
  | 'asset-tablero-electrico-bt'
  | 'asset-tablero-electrico-mt'
  | 'asset-tablero-electrico-at'
  | 'asset-transformador'
  | 'asset-ups'
  | 'asset-banco-baterias'
  | 'asset-camion-tolva'
  | 'asset-camion-cisterna'
  | 'asset-camion-pluma'
  | 'asset-cargador-frontal'
  | 'asset-bulldozer'
  | 'asset-excavadora'
  | 'asset-perforadora'
  | 'asset-jumbo'
  | 'asset-lhd'
  | 'asset-soldadora-arc'
  | 'asset-soldadora-mig'
  | 'asset-soldadora-tig'
  | 'asset-radial'
  | 'asset-taladro-percutor'
  | 'asset-sierra-circular'
  | 'beacon-ble-mandown'
  | 'beacon-ble-geofence';

/**
 * PR F8-6a (Ola 4) — equipment pre-use checklist ID emitted by
 * `src/server/routes/equipmentQr.ts`.
 */
export type EquipmentPreUseZkNodeType = 'check-list-pre-uso';

/**
 * PR F8-6b (Ola 4) — 16 typed EPP catalog items emitted by
 * `src/server/routes/eppFlow.ts`.
 */
export type EppCatalogItemZkNodeType =
  | 'epp-helmet'
  | 'epp-harness'
  | 'epp-respirator-half'
  | 'epp-respirator-full'
  | 'epp-respirator-papr'
  | 'epp-eye-protection'
  | 'epp-hearing-double'
  | 'epp-hearing-single'
  | 'epp-gloves-cut-A'
  | 'epp-gloves-chemical'
  | 'epp-boots-dielectric'
  | 'epp-boots-steel'
  | 'epp-flame-retardant'
  | 'epp-arc-flash'
  | 'epp-hi-vis'
  | 'epp-fall-arrest';

/**
 * PR F8-6b (Ola 4) — 3 EPP compliance/stockout signals emitted by
 * `src/server/routes/eppFlow.ts`.
 */
export type EppComplianceZkNodeType =
  | 'epp-exposure-pairing'
  | 'epp-fit-test'
  | 'epp-stockout-warning';

/**
 * PR F9-1 (Ola 5) — 16 structural site topology anchors emitted by
 * `src/services/siteBook/siteBookService.ts` via `src/server/routes/sitebook.ts`.
 */
export type SiteTopologyZkNodeType =
  | 'site-faena'
  | 'site-zona'
  | 'site-frente-trabajo'
  | 'site-acceso'
  | 'site-bodega'
  | 'site-comedor'
  | 'site-banos'
  | 'site-enfermeria'
  | 'site-sala-mando'
  | 'site-helipuerto'
  | 'site-punto-encuentro'
  | 'site-via-evacuacion'
  | 'site-zona-segura'
  | 'site-zona-restringida'
  | 'site-zona-explosion-atex'
  | 'site-zona-confinada-declarada';

/**
 * PR F9-1 (Ola 5) — legal site-book entry ID emitted by
 * `src/services/siteBook/siteBookService.ts` via `src/server/routes/sitebook.ts`.
 */
export type SiteBookEntryZkNodeType = 'libro-obras-entry';

/**
 * PR F9-2 (Ola 5) — offline inspection, geofence policy, and man-down lifecycle IDs.
 */
export type OfflineInspectionZkNodeType =
  | 'inspection-pre-task'
  | 'inspection-equipment'
  | 'inspection-area';

export type GeofencePolicyZkNodeType =
  | 'geofence-breach-entry'
  | 'geofence-breach-exit'
  | 'geofence-restricted-zone-violation';

export type ManDownLifecycleZkNodeType =
  | 'man-down-event'
  | 'man-down-cancelled-by-user';

/**
 * PR F9-3 (Ola 5) — 16 IoT sensors + 17 environmental/air-quality/LEL/geohazard
 * sensor events classified by `src/services/sensorBus/publishSensorEvent.ts`.
 */
export type SensorIotZkNodeType =
  | 'sensor-iot-co'
  | 'sensor-iot-co2'
  | 'sensor-iot-h2s'
  | 'sensor-iot-o2'
  | 'sensor-iot-lel'
  | 'sensor-iot-pm25'
  | 'sensor-iot-pm10'
  | 'sensor-iot-noise'
  | 'sensor-iot-vibration'
  | 'sensor-iot-temperatura'
  | 'sensor-iot-humedad'
  | 'sensor-iot-presion'
  | 'sensor-iot-flujo'
  | 'sensor-iot-piezometro'
  | 'sensor-iot-uv'
  | 'sensor-iot-radiacion';

export type SensorEnvironmentHazardZkNodeType =
  | 'air-quality-pm10'
  | 'air-quality-pm25'
  | 'air-quality-co'
  | 'air-quality-so2'
  | 'air-quality-no2'
  | 'air-quality-o3'
  | 'humidity-extreme'
  | 'pressure-anomaly-baro'
  | 'noise-environmental'
  | 'vibration-environmental'
  | 'lel-proximity-warning'
  | 'soil-moisture-saturation'
  | 'frost-heave-zone'
  | 'icefall-zone'
  | 'rockfall-zone'
  | 'sinkhole-detected'
  | 'permafrost-thaw';

/**
 * PR F9-4 (Ola 5) — vision detections, LLM audit trail, MatrizIper, and
 * Training program canonical IDs.
 */
export type VisionDetectionZkNodeType =
  | 'epp-non-compliance-detected'
  | 'vision-detection-epp-present'
  | 'vision-detection-epp-missing'
  | 'vision-detection-posture-bad'
  | 'vision-detection-zone-intrusion'
  | 'vision-detection-fire'
  | 'vision-detection-smoke';

export type LlmAuditTrailZkNodeType =
  | 'audit-trail-prompt'
  | 'audit-trail-response'
  | 'audit-trail-tool-call'
  | 'audit-trail-decision'
  | 'audit-trail-override-by-human';

export type MatrizIperZkNodeType =
  | 'matriz-iper'
  | 'iper-finding'
  | 'iper-finding-closed'
  | 'iper-corrective-action-overdue';

export type TrainingProgramZkNodeType =
  | 'training-induccion'
  | 'training-charla-5min'
  | 'training-evacuacion'
  | 'capacitacion-anual-plan'
  | 'capacitacion-evidencia'
  | 'capacitacion-evaluacion';

/**
 * PR F9-5 (Ola 5) — worker lifecycle/certifications, audit lifecycle,
 * orchestrator climate/geophysical hazards, and sustained respirator fatigue.
 */
export type WorkerLifecycleZkNodeType =
  | 'worker-profile'
  | 'cert-iperc'
  | 'cert-altura'
  | 'cert-confinado'
  | 'cert-rigger'
  | 'cert-grua'
  | 'cert-soldador'
  | 'manual-handling-load'
  | 'worker-vacation-window'
  | 'worker-shift-pattern'
  | 'worker-overtime-alert'
  | 'subcontractor-credential'
  | 'visitor-induction';

export type AuditLifecycleZkNodeType =
  | 'audit-finding'
  | 'audit-non-conformity'
  | 'audit-observation'
  | 'auditoria-externa';

export type OrchestratorHazardZkNodeType =
  | 'seismic-event'
  | 'seismic-aftershock-window'
  | 'uv-extreme-window'
  | 'volcanic-ash-fallout'
  | 'tsunami-warning'
  | 'flood-watch'
  | 'wildfire-proximity'
  | 'hail-event'
  | 'river-flood-stage'
  | 'tide-extreme'
  | 'storm-surge'
  | 'dust-storm-event'
  | 'sandstorm-event'
  | 'avalanche-corridor'
  | 'lahar-corridor'
  | 'ozone-depletion-local'
  | 'glacier-retreat-marker';

export type WorkerFatigueZkNodeType = 'fatigue-alert';

/**
 * PR F9-6 (Ola 5) — orchestrator AI/ML/forecast/modelops, bio occupational
 * clearances/exams, RAG provenance, topographic wind funnel, and ask-guardian
 * environmental context snapshot.
 */
export type OrchestratorAiZkNodeType =
  | 'ai-prediction-accident'
  | 'ai-prediction-equipment-failure'
  | 'ai-prediction-weather'
  | 'ai-prediction-fatigue'
  | 'ai-prediction-non-compliance'
  | 'ai-alert-acknowledged'
  | 'ai-alert-dismissed'
  | 'ai-alert-false-positive-flag'
  | 'orchestrator-call-weather'
  | 'orchestrator-call-seismic'
  | 'orchestrator-call-aqi'
  | 'gran-maestro-output-json'
  | 'embedding-document'
  | 'embedding-incident-narrative'
  | 'embedding-image'
  | 'cluster-similar-incidents'
  | 'cluster-similar-near-misses'
  | 'anomaly-detection-sensor'
  | 'anomaly-detection-behavior'
  | 'anomaly-detection-shift'
  | 'forecast-accident-risk-7d'
  | 'forecast-fatigue-rolling-72h'
  | 'forecast-weather-coupled-risk'
  | 'forecast-seismic-aftershock'
  | 'model-drift-warning'
  | 'model-retrain-event'
  | 'model-version-deployed'
  | 'feature-flag-experiment'
  | 'a-b-test-cohort'
  | 'a-b-test-result';

export type BioOccupationalZkNodeType =
  | 'worker-medical-clearance'
  | 'worker-altitude-clearance'
  | 'worker-confined-space-clearance'
  | 'exam-audiometria'
  | 'exam-espirometria'
  | 'exam-vista'
  | 'exam-altura-geografica'
  | 'exam-musculo-esqueletico'
  | 'exam-psicosensometrico'
  | 'biometric-anomaly';

export type RagProvenanceZkNodeType =
  | 'rag-citation'
  | 'rag-chunk-retrieved'
  | 'rag-context-augmented';

export type TopographicWindZkNodeType = 'wind-funnel-topographic';

export type EnvContextSnapshotZkNodeType = 'env-context-snapshot';

/**
 * PR F9-7 (Ola 5) — workflow & compliance lifecycle node types (55).
 * Join-keys retained for backward compatibility; visible citations use DS 44/2024.
 */
export type ComplianceWorkflowZkNodeType =
  | 'acta-cphs'
  | 'plan-evacuacion'
  | 'plan-emergencia'
  | 'plan-prevencion'
  | 'simulacro-evacuacion'
  | 'simulacro-incendio'
  | 'simulacro-rescate-confinado'
  | 'simulacro-derrame-quimico'
  | 'simulacro-medevac'
  | 'matriz-aspectos-ambientales'
  | 'matriz-legal-aplicable'
  | 'procedimiento-trabajo-seguro'
  | 'instructivo-tarea'
  | 'estandar-operacional'
  | 'check-list-cinco-pasos'
  | 'ats-analisis-trabajo-seguro'
  | 'certificacion-iso-45001'
  | 'certificacion-ohsas-18001'
  | 'mutual-rate-cotizacion'
  | 'investigacion-causa-raiz'
  | 'plan-accion-correctivo'
  | 'plan-accion-preventivo'
  | 'verificacion-eficacia-accion'
  | 'reglamento-interno'
  | 'mof-manual-organizacion-funciones'
  | 'organigrama-prevencion'
  | 'comite-paritario-acta'
  | 'comite-paritario-eleccion'
  | 'comite-paritario-capacitacion'
  | 'derecho-saber'
  | 'derecho-saber-recibido'
  | 'odi-obligacion-informar'
  | 'kpi-tasa-frecuencia'
  | 'kpi-tasa-gravedad'
  | 'kpi-tasa-accidentabilidad'
  | 'kpi-cumplimiento-ipercs'
  | 'kpi-cumplimiento-charlas'
  | 'kpi-cumplimiento-inspecciones'
  | 'reporte-mensual-cphs'
  | 'reporte-mensual-mutual'
  | 'reporte-anual-superintendencia'
  | 'multa-recibida'
  | 'fiscalizacion-dt'
  | 'fiscalizacion-seremi'
  | 'fiscalizacion-sernageomin'
  | 'observacion-seremi'
  | 'cierre-faena'
  | 'apertura-faena'
  | 'aviso-faena-dt'
  | 'aviso-faena-seremi'
  | 'contrato-trabajador'
  | 'finiquito-trabajador'
  | 'historial-medico-pre-ocupacional'
  | 'historial-medico-ocupacional'
  | 'historial-medico-egreso';

/**
 * PR Z1 (OLA 1) — All 80 canonical normative IDs from `OHS_NORMATIVA_NODES`
 * (26 trunks + 54 articles) whose `producerHint` is `src/server/routes/normatives.ts`.
 * `norma-OHSAS-18001` and `norma-art` are retained for catalog traceability
 * but excluded from active project seeding by `OBSOLETE_OR_PLACEHOLDER_NORMATIVE_IDS`.
 */
export type OhsNormativaZkNodeType =
  | 'norma-DS-54'
  | 'norma-DS-40'
  | 'norma-DS-76'
  | 'norma-DS-132'
  | 'norma-DS-594'
  | 'norma-DS-66'
  | 'norma-DS-43'
  | 'norma-DS-248'
  | 'norma-DS-144'
  | 'norma-DS-28'
  | 'norma-Ley-16744'
  | 'norma-ISO-45001'
  | 'norma-OHSAS-18001'
  | 'norma-NCh-432'
  | 'norma-NCh-1646'
  | 'norma-NCh-Elec-4'
  | 'norma-NIOSH-42-CFR-84'
  | 'norma-NFPA-14'
  | 'norma-NFPA-30'
  | 'norma-OSHA-1926-451'
  | 'norma-OSHA-1910-146'
  | 'norma-IEC-61400-2'
  | 'norma-Eurocodigo-7'
  | 'norma-Pasquill-Gifford'
  | 'norma-art'
  | 'norma-resolucion-1500-SERNAGEOMIN'
  | 'norma-DS-594-Art-3'
  | 'norma-DS-594-Art-9'
  | 'norma-DS-594-Art-21'
  | 'norma-DS-594-Art-23'
  | 'norma-DS-594-Art-32'
  | 'norma-DS-594-Art-33'
  | 'norma-DS-594-Art-35'
  | 'norma-DS-594-Art-41'
  | 'norma-DS-594-Art-49'
  | 'norma-DS-594-Art-53'
  | 'norma-DS-594-Art-57'
  | 'norma-DS-594-Art-61'
  | 'norma-DS-594-Art-65'
  | 'norma-DS-594-Art-72'
  | 'norma-DS-594-Art-78'
  | 'norma-DS-594-Art-103'
  | 'norma-DS-594-Art-110'
  | 'norma-DS-132-Art-32'
  | 'norma-DS-132-Art-74'
  | 'norma-DS-132-Art-75'
  | 'norma-DS-132-Art-201'
  | 'norma-DS-132-Art-220'
  | 'norma-DS-40-Art-14'
  | 'norma-DS-40-Art-21'
  | 'norma-DS-54-Art-1'
  | 'norma-DS-54-Art-24'
  | 'norma-DS-76-Art-3'
  | 'norma-DS-76-Art-7'
  | 'norma-DS-43-Art-22'
  | 'norma-DS-43-Art-46'
  | 'norma-DS-66-Art-43'
  | 'norma-DS-248-Art-12'
  | 'norma-DS-248-Art-31'
  | 'norma-DS-28-Art-4'
  | 'norma-Ley-16744-Art-66'
  | 'norma-Ley-16744-Art-68'
  | 'norma-ISO-45001-Cap-6'
  | 'norma-ISO-45001-Cap-8'
  | 'norma-ISO-45001-Cap-10'
  | 'norma-NCh-432-Cap-5'
  | 'norma-NCh-1646-Cap-3'
  | 'norma-NCh-Elec-4-Sec-9'
  | 'norma-NCh-Elec-4-Sec-13'
  | 'norma-NFPA-14-Cap-7'
  | 'norma-NFPA-30-Cap-9'
  | 'norma-OSHA-1926-451-b'
  | 'norma-OSHA-1910-146-c'
  | 'norma-NIOSH-42-CFR-84-N95'
  | 'norma-Eurocodigo-7-Sec-2'
  | 'norma-IEC-61400-2-Cap-7'
  | 'norma-resolucion-1500-Art-5'
  | 'norma-SUSESO-Circular-3241'
  | 'norma-SUSESO-Circular-3596'
  | 'norma-SUSESO-Protocolo-PLANESI';

export type RiskNodeType =
  | BernoulliNodeType
  | CanonicalPhysicsAlertNodeType
  | CanonicalPhysicsTelemetryNodeType
  | CanonicalClimateGeotechNodeType
  | IncidentReportZkNodeType
  | EmergencyProtocolZkNodeType
  | WorkPermitZkNodeType
  | StoppageZkNodeType
  | SusesoZkNodeType
  | PredictiveAlertZkNodeType
  | SafetyPostZkNodeType
  | EquipmentAssetZkNodeType
  | EquipmentPreUseZkNodeType
  | EppCatalogItemZkNodeType
  | EppComplianceZkNodeType
  | SiteTopologyZkNodeType
  | SiteBookEntryZkNodeType
  | OfflineInspectionZkNodeType
  | GeofencePolicyZkNodeType
  | ManDownLifecycleZkNodeType
  | SensorIotZkNodeType
  | SensorEnvironmentHazardZkNodeType
  | VisionDetectionZkNodeType
  | LlmAuditTrailZkNodeType
  | MatrizIperZkNodeType
  | TrainingProgramZkNodeType
  | WorkerLifecycleZkNodeType
  | AuditLifecycleZkNodeType
  | OrchestratorHazardZkNodeType
  | WorkerFatigueZkNodeType
  | OrchestratorAiZkNodeType
  | OhsNormativaZkNodeType
  | BioOccupationalZkNodeType
  | RagProvenanceZkNodeType
  | TopographicWindZkNodeType
  | EnvContextSnapshotZkNodeType
  | ComplianceWorkflowZkNodeType
  | 'safety-learning'
  | EppFlowNodeType
  // §2.18 (2026-05-22) — EPP inspection on-device. Detección TFLite local
  // (privacy: imagen NUNCA sale del device, solo classification result).
  // Ver `src/services/ai/eppDetectorOnDevice.ts`.
  // PR F7-3+ — canonical kebab id emitted alongside legacy `'epp_inspection'`.
  | 'epp-inspection'
  | 'epp_inspection'
  // Rescue-450 §3.6 (2026-05-26 PR #501) — equipment horometer maintenance
  // flow. ZK nodes generated by `src/services/zettelkasten/flows/
  // horometroMaintenanceFlow.ts` when horometer readings trigger threshold
  // breaches, task creation, and task completion events.
  | 'horometro-reading'
  | 'maintenance-threshold-reached'
  | 'maintenance-task-created'
  | 'maintenance-task-completed'
  | IncidentLessonTrainingNodeType
  // Fase 3 (2026-12-27) — man-down graduated escalation cron. El id ya existe en
  // el catálogo (families/eventsIncidentsNodeRegistry.ts:13) y en el allowlist
  // unificado (ACCEPTED_NODE_TYPE_IDS), pero `RiskNodePayload.type` exige la
  // unión TypeScript, que no lo incluía: `runManDownEscalation` emitía nada.
  // Ver `src/server/routes/maintenance.ts` (closure `notify`).
  | 'man-down-confirmed'
  // Fase 3 (2026-12-27) — EPP expiry reaper. El id ya existe en el catálogo
  // (families/personalEppNodeRegistry.ts:59) y en el allowlist unificado, pero
  // `RiskNodePayload.type` exige la unión TypeScript, que no lo incluía:
  // `checkExpiredPpe` no emitía nada. Ver `src/server/jobs/checkExpiredPpe.ts`.
  | 'epp-replacement-due'
  // Fase 3 (2026-12-27) — work permit auto-expire cron. El id ya existe en el
  // catálogo (families/eventsIncidentsNodeRegistry.ts:62, «Permiso expirado»),
  // pero `RiskNodePayload.type` exige la unión TypeScript, que no lo incluía.
  // Ver el closure `notifyExpired` en `src/server/routes/maintenance.ts`.
  | 'permit-expired'
  // Fase 3 (2026-12-27) — brigade resource expiry reaper. Nodo NUEVO del
  // catálogo (families/eventsIncidentsNodeRegistry.ts), agregado en este mismo
  // PR: el vencimiento de un recurso de emergencia no tenía id. Ver
  // `src/server/jobs/checkExpiredBrigadeResources.ts`.
  | 'brigade-resource-expired'
  // Fase 3 (2026-12-27) — lone-worker escalation cron. Nodo NUEVO del catálogo
  // (families/eventsIncidentsNodeRegistry.ts), agregado en este mismo PR: el
  // escalamiento de un trabajador solo no tenía id. La emisión va en el closure
  // `notifyForLevel` de `src/server/routes/maintenance.ts` (el job no tiene
  // projectId). El nivel (supervisor/brigade/emergency_services) va en metadata.
  | 'lone-worker-escalated'
  // Fase 4 (2026-12-27) — daily compliance traffic-light snapshot cron. Nodo
  // NUEVO del catálogo (families/workflowComplianceNodeRegistry.ts), agregado en
  // este mismo PR: el semáforo por categoría no tenía id. Ver
  // `src/server/jobs/runComplianceSnapshot.ts`.
  | 'compliance-category-status'
  // Fase 4 (2026-12-27) — MOC (Management of Change) declaration route. Nodo
  // NUEVO del catálogo (families/workflowComplianceNodeRegistry.ts), agregado en
  // este mismo PR: los cambios operacionales no tenían id. El estado del ciclo
  // va en metadata. Ver `src/server/routes/operationalChange.ts` (`declare`).
  | 'operational-change-declared'
  // Fase 4 (2026-12-27) — Ergonomics REBA/RULA calculation endpoints. Nodo
  // NUEVO del catálogo (families/workflowComplianceNodeRegistry.ts), agregado en
  // este mismo PR: el cálculo no tenía id (solo existía vision-detection-posture-bad).
  // El método ('reba' | 'rula') va en metadata. Ver `src/server/routes/ergonomics.ts`.
  | 'ergonomics-assessment'
  // Fase 4 (2026-12-27) — weekly digest cron job. Nodo NUEVO del catálogo
  // (families/workflowComplianceNodeRegistry.ts), agregado en este mismo PR:
  // el digest semanal solo mandaba email y no dejaba foto en el grafo.
  // Ver `src/server/jobs/weeklyDigest.ts`.
  | 'weekly-digest-snapshot'
  // Fase 4 (2026-12-27) — circadian alertness assessment route. Nodo NUEVO del
  // catálogo (families/workflowComplianceNodeRegistry.ts), agregado en este mismo
  // PR: el cálculo circadiano no tenía id. Ver `src/server/routes/circadian.ts`
  // (`assess-alertness`).
  | 'circadian-alertness-assessment'
  // Fase 4 (2026-12-27) — Bowtie risk analysis build route. Nodo NUEVO del
  // catálogo (families/workflowComplianceNodeRegistry.ts), agregado en este mismo
  // PR: el diagrama corbatín no tenía id. Ver `src/server/routes/bowtie.ts`
  // (`build`).
  | 'bowtie-analysis'
  // Fase 4 (2026-12-27) — BBS (Behavior-Based Safety) observation route. Nodo
  // NUEVO del catálogo (families/workflowComplianceNodeRegistry.ts), agregado en
  // este mismo PR: solo existía anomaly-detection-behavior. Privacidad: areaId,
  // nunca workerUid. Ver `src/server/routes/bbs.ts` (`record-observation`).
  | 'bbs-observation'
  // Fase 4 (2026-12-27) — AI quality audit log route. Nodo NUEVO del catálogo
  // (families/workflowComplianceNodeRegistry.ts), agregado en este mismo PR:
  // los ids 'ai-*' existentes son de otro dominio. Ver `src/server/routes/aiQuality.ts`
  // (`log-response`).
  | 'ai-quality-audit'
  // Fase 4 (2026-12-27) — annual SGI management review conclude route. Nodo
  // NUEVO del catálogo (families/workflowComplianceNodeRegistry.ts), agregado en
  // este mismo PR: los ids anuales existentes no cubren la revisión SGI §9.3.
  // Ver `src/server/routes/annualReview.ts` (`conclude`).
  | 'annual-sgi-review'
  // Fase 4 (2026-12-28) — tamper-proof audit hash chain verify route. Nodo
  // NUEVO del catálogo (families/workflowComplianceNodeRegistry.ts), agregado en
  // este mismo PR: los ids de auditoría SGI y audit-trail-* no cubren la cadena
  // de hash. Ver `src/server/routes/auditChain.ts` (`verify`).
  | 'audit-chain-verified'
  // Climate/environment producer contract. These values are shared by the
  // climate coupling generator, the validator allowlist, and persistence.
  // PR F7-3+ — canonical `'climate-risk'` emitted; legacy `'CLIMATE_RISK'`
  // retained for backwards compatibility with historical nodes.
  | 'climate-risk'
  | 'CLIMATE_RISK'
  | 'venturi-warning'
  | 'windload-warning'
  // Fase 6 (F6-2) — canonical climate catalog node types emitted in parallel
  // to legacy `CLIMATE_RISK` by `runDailyClimateRiskScan`.
  | 'heat-wave-window'
  | 'cold-snap-window'
  | 'fog-low-visibility'
  | 'snowfall-event'
  | 'lightning-strike-proximate';

export interface RiskNodePayload {
  /** Node title (Spanish, short). */
  title: string;
  /** Multi-line Spanish description with calculation summary + standard reference. */
  description: string;
  /** Discriminator for the Zettelkasten edge router. */
  type: RiskNodeType;
  /** Severity inferred from threshold breach. */
  severity: RiskNodeSeverity;
  /** Pre-computed numeric outputs used by downstream alerting/UI. */
  metadata: Record<string, number | string | boolean | null>;
  /** Outgoing connections — entity IDs (project, worker, sensor, etc.). */
  connections: string[];
  /** Standards cited (NCh / DS / NFPA / NIOSH / ANSI). */
  references: string[];
}

/**
 * Materialized graph centrality fields persisted on canonical `nodes`
 * documents by `runCentralityRefresh` (PR F5-5).
 *
 * Kept optional so writers (`materializeNode`) and 0-degree (isolated) nodes
 * never have to emit them; 0-degree nodes remain untouched and are surfaced
 * by `findArchiveCandidates`.
 */
export interface NodeCentralityFields {
  /** Effective total degree (`inDegree + outDegree`, decay-weighted). */
  degree?: number;
  /** Indexed centrality score used for `orderBy('centralityScore', 'desc')`. */
  centralityScore?: number;
}
