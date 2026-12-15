// Sprint 48 E.4 — Catálogo de regímenes de privacidad. Determinístico,
// números concretos (deadlines en horas, retenciones en días).
//
// Consumido por `privacyRegimeRegistry.ts` (API pública) y por
// `JurisdictionProfile.privacyRegime` para mapear country → régimen.
//
// FUENTES (versiones vigentes al 2026-05):
//   - GDPR (EU 2016/679)            — 72h breach notification
//   - LGPD (Brasil Lei 13.709/2018) — "razoável" (estandarizamos 72h)
//   - PIPEDA (Canadá, 2000)         — "as soon as feasible" (estandar 72h)
//   - UK-DPA 2018 + UK GDPR         — 72h breach notification
//   - APP (Australia Privacy Act 1988) — 30 días NDB scheme
//   - PIPA-JP (Japón APPI 2003 rev. 2022) — 30 días
//   - PIPA-KR (Corea PIPA 2011 rev. 2024) — 72h
//   - DPDP (India 2023)             — "as soon as possible" (estandar 72h)
//   - PIPL-CN (China 2021)          — "immediate" (estandar 24h)
//   - PIPA-TW (Taiwan PDPA 2015)    — 72h breach notification
//   - 152-FZ (Russia 2006/2022)     — 24h notification + data localization
//   - LEY-21719-CL (Chile 2024)     — 72h breach; vigencia plena 01-12-2026
//
// 🔴 Fix 2026-05-15: antes CN/TW/RU apuntaban erróneamente a 'PIPA-JP'
// como placeholder (`profiles.ts:588,601,615`). Esto es riesgo regulatorio
// real — un cliente chino procesando bajo "régimen japonés" violaría PIPL.
//
// 🇨🇱 2026-06: Chile pasa a ser régimen de primera clase. La Ley 21.719
// ("Ley de Datos Personales", publicada 13-12-2024, plena vigencia
// 01-12-2026) reforma profundamente la previa Ley 19.628 (1999) y crea la
// Agencia de Protección de Datos Personales (APDP). Mantenemos el marco
// previo solo como nota de contexto — el régimen vigente que aplica la app
// es 'LEY-21719-CL'. Borrador — pendiente revisión legal de un abogado de
// datos chileno; los plazos/artículos exactos del reglamento de la Agencia
// se confirman al publicarse (TODO legal en la entrada del régimen).

export type PrivacyRegimeCode =
  | 'GDPR'
  | 'LGPD'
  | 'PIPEDA'
  | 'UK-DPA'
  | 'APP'
  | 'PIPA-JP'
  | 'PIPA-KR'
  | 'DPDP'
  | 'PIPL-CN'
  | 'PIPA-TW'
  | '152-FZ-RU'
  | 'LEY-21719-CL'
  | 'LEY-25326-AR'
  | 'LEY-1581-CO'
  | 'LEY-29733-PE';

export type DataSubjectRight =
  | 'access'
  | 'rectification'
  | 'erasure'
  | 'portability'
  | 'object'
  | 'restrict_processing'
  | 'withdraw_consent'
  | 'automated_decision_review';

export type ConsentLegalBasis =
  | 'explicit_consent'
  | 'contract_performance'
  | 'legal_obligation'
  | 'vital_interests'
  | 'public_task'
  | 'legitimate_interests';

export type DataKind =
  | 'pii_basic'
  | 'pii_contact'
  | 'biometric'
  | 'health_medical'
  | 'minor_data'
  | 'genetic'
  | 'location_precise'
  | 'cookies_analytics';

export interface PrivacyRegime {
  code: PrivacyRegimeCode;
  name: string;
  jurisdiction: string;
  effectiveYear: number;
  /** Derechos del titular reconocidos por el régimen. */
  dataSubjectRights: DataSubjectRight[];
  /** Bases legales válidas para procesamiento. */
  validConsentBases: ConsentLegalBasis[];
  /** Datos que SIEMPRE requieren consentimiento explícito adicional. */
  alwaysRequireExplicitConsent: DataKind[];
  /** Deadline en HORAS para notificar al regulator tras detección. */
  breachNotificationHours: number;
  /** ¿Requiere notificar a los individuos afectados? */
  breachNotificationToIndividuals: boolean;
  /** ¿Exige residencia local de datos sensibles? */
  dataResidencyRequired: boolean;
  /** Edad mínima para consentimiento sin tutor. */
  minorConsentAge: number;
  /** Multa máxima como % de revenue global anual (cuando el régimen lo define). */
  maxFinePercentRevenue?: number;
  /** Regulador / Data Protection Authority. */
  regulator: string;
}

const REGIMES: Record<PrivacyRegimeCode, PrivacyRegime> = {
  GDPR: {
    code: 'GDPR',
    name: 'General Data Protection Regulation (EU)',
    jurisdiction: 'EU + EEA',
    effectiveYear: 2018,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'portability',
      'object',
      'restrict_processing',
      'withdraw_consent',
      'automated_decision_review',
    ],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'vital_interests',
      'public_task',
      'legitimate_interests',
    ],
    alwaysRequireExplicitConsent: [
      'biometric',
      'health_medical',
      'minor_data',
      'genetic',
    ],
    breachNotificationHours: 72,
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 16, // varía 13–16 según Member State
    maxFinePercentRevenue: 4,
    regulator: 'National DPA (EDPB coordinated)',
  },
  LGPD: {
    code: 'LGPD',
    name: 'Lei Geral de Proteção de Dados (Brasil)',
    jurisdiction: 'Brasil',
    effectiveYear: 2020,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'portability',
      'object',
      'withdraw_consent',
      'automated_decision_review',
    ],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'vital_interests',
      'public_task',
      'legitimate_interests',
    ],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data', 'genetic'],
    breachNotificationHours: 72, // ANPD: "prazo razoável" — estandarizamos GDPR-like
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 12,
    maxFinePercentRevenue: 2,
    regulator: 'ANPD — Autoridade Nacional de Proteção de Dados',
  },
  PIPEDA: {
    code: 'PIPEDA',
    name: 'Personal Information Protection and Electronic Documents Act',
    jurisdiction: 'Canadá (federal)',
    effectiveYear: 2000,
    dataSubjectRights: ['access', 'rectification', 'withdraw_consent'],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'legitimate_interests',
    ],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data', 'genetic'],
    breachNotificationHours: 72, // PIPEDA: "as soon as feasible" — estandar 72h
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 13,
    regulator: 'Office of the Privacy Commissioner of Canada (OPC)',
  },
  'UK-DPA': {
    code: 'UK-DPA',
    name: 'UK Data Protection Act 2018 + UK GDPR',
    jurisdiction: 'United Kingdom',
    effectiveYear: 2018,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'portability',
      'object',
      'restrict_processing',
      'withdraw_consent',
      'automated_decision_review',
    ],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'vital_interests',
      'public_task',
      'legitimate_interests',
    ],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data', 'genetic'],
    breachNotificationHours: 72,
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 13,
    maxFinePercentRevenue: 4,
    regulator: 'Information Commissioner\'s Office (ICO)',
  },
  APP: {
    code: 'APP',
    name: 'Australian Privacy Principles (Privacy Act 1988)',
    jurisdiction: 'Australia',
    effectiveYear: 1988,
    dataSubjectRights: ['access', 'rectification', 'withdraw_consent'],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'legitimate_interests',
    ],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data'],
    // NDB (Notifiable Data Breaches): 30 días para evaluar y notificar.
    breachNotificationHours: 720,
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 15,
    regulator: 'Office of the Australian Information Commissioner (OAIC)',
  },
  'PIPA-JP': {
    code: 'PIPA-JP',
    name: 'Act on the Protection of Personal Information (個人情報保護法)',
    jurisdiction: 'Japón',
    effectiveYear: 2003,
    dataSubjectRights: ['access', 'rectification', 'erasure', 'withdraw_consent'],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'legitimate_interests',
    ],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data', 'genetic'],
    // APPI 2022: notification "promptly" — PPC guidance ~3–5 días post detección.
    // Estandarizamos 30 días (720h) consistente con APP.
    breachNotificationHours: 720,
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 15,
    regulator: 'Personal Information Protection Commission (PPC)',
  },
  'PIPA-KR': {
    code: 'PIPA-KR',
    name: 'Personal Information Protection Act (개인정보 보호법)',
    jurisdiction: 'Corea del Sur',
    effectiveYear: 2011,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'portability',
      'withdraw_consent',
      'automated_decision_review',
    ],
    validConsentBases: ['explicit_consent', 'contract_performance', 'legal_obligation'],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data', 'genetic', 'location_precise'],
    breachNotificationHours: 72,
    breachNotificationToIndividuals: true,
    dataResidencyRequired: true,
    minorConsentAge: 14,
    regulator: 'Personal Information Protection Commission (PIPC)',
  },
  DPDP: {
    code: 'DPDP',
    name: 'Digital Personal Data Protection Act 2023',
    jurisdiction: 'India',
    effectiveYear: 2023,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'withdraw_consent',
    ],
    validConsentBases: ['explicit_consent', 'legal_obligation'],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data', 'genetic'],
    breachNotificationHours: 72, // DPDP: "as soon as possible" — estandar GDPR
    breachNotificationToIndividuals: true,
    dataResidencyRequired: true, // localización para SDFs (Significant Data Fiduciaries)
    minorConsentAge: 18, // DPDP es estricto: <18 requiere consentimiento parental
    regulator: 'Data Protection Board of India',
  },
  // 🔴 NUEVO 2026-05-15: regímenes que antes faltaban — CN/TW/RU apuntaban
  // erróneamente a 'PIPA-JP' como placeholder en profiles.ts. Eso era
  // riesgo regulatorio real (un cliente chino procesando bajo "régimen
  // japonés" violaría PIPL art.40 cross-border + data localization).
  'PIPL-CN': {
    code: 'PIPL-CN',
    name: '个人信息保护法 (Personal Information Protection Law)',
    jurisdiction: 'China',
    effectiveYear: 2021,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'portability',
      'withdraw_consent',
      'automated_decision_review',
    ],
    // PIPL exige consent base separada y específica — no acepta legitimate_interests
    validConsentBases: ['explicit_consent', 'contract_performance', 'legal_obligation'],
    alwaysRequireExplicitConsent: [
      'biometric',
      'health_medical',
      'minor_data',
      'genetic',
      'location_precise',
    ],
    // PIPL art.57: notification "immediate" — estandarizamos 24h conservador
    breachNotificationHours: 24,
    breachNotificationToIndividuals: true,
    // PIPL art.40: data localization OBLIGATORIA para datos de ciudadanos chinos
    dataResidencyRequired: true,
    minorConsentAge: 14, // PIPL art.31
    regulator: 'Cyberspace Administration of China (CAC)',
  },
  'PIPA-TW': {
    code: 'PIPA-TW',
    name: '個人資料保護法 (Personal Data Protection Act)',
    jurisdiction: 'Taiwan',
    effectiveYear: 2015,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'withdraw_consent',
    ],
    validConsentBases: ['explicit_consent', 'contract_performance', 'legal_obligation'],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data', 'genetic'],
    breachNotificationHours: 72,
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 20, // Civil Code Taiwan (mayoría de edad)
    regulator: 'National Development Council (NDC) / Personal Data Protection Commission',
  },
  '152-FZ-RU': {
    code: '152-FZ-RU',
    name: 'Федеральный закон №152-ФЗ "О персональных данных"',
    jurisdiction: 'Federación Rusa',
    effectiveYear: 2006, // Última reforma 2022
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'withdraw_consent',
    ],
    validConsentBases: ['explicit_consent', 'legal_obligation', 'contract_performance'],
    alwaysRequireExplicitConsent: ['biometric', 'health_medical', 'minor_data', 'genetic'],
    // 152-FZ art.21.3: notificación "inmediata" — estandar 24h
    breachNotificationHours: 24,
    breachNotificationToIndividuals: true,
    // 152-FZ art.18.5: data localization OBLIGATORIA en servidores en Rusia
    dataResidencyRequired: true,
    minorConsentAge: 14,
    regulator: 'Roskomnadzor (Roscomnadzor)',
  },
  // 🇨🇱 NUEVO 2026-06: Ley 21.719 como régimen vigente de Chile.
  // Reforma la Ley 19.628/1999 (marco previo, conservado solo como
  // contexto histórico en el header de este archivo) y crea la Agencia de
  // Protección de Datos Personales (APDP). Plena vigencia: 01-12-2026.
  // Acerca el régimen chileno al estándar GDPR: derechos ARCO (acceso,
  // rectificación, cancelación/erasure, oposición) + portabilidad +
  // revisión de decisiones automatizadas + revocación del consentimiento;
  // notificación de brechas a la APDP en 72h.
  // Borrador — pendiente revisión legal.
  // TODO(legal): confirmar artículos/plazos exactos del reglamento de la
  // APDP al publicarse (multa máxima, edad de consentimiento del menor,
  // ventana precisa de brecha).
  'LEY-21719-CL': {
    code: 'LEY-21719-CL',
    name: 'Ley 21.719 — Ley de Datos Personales (Chile)',
    jurisdiction: 'Chile',
    effectiveYear: 2026, // Publicada 2024-12-13; plena vigencia 2026-12-01.
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'portability',
      'object',
      'withdraw_consent',
      'automated_decision_review',
    ],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'vital_interests',
      'public_task',
      'legitimate_interests',
    ],
    alwaysRequireExplicitConsent: [
      'biometric',
      'health_medical',
      'minor_data',
      'genetic',
    ],
    // Ley 21.719: notificación de brecha a la APDP "sin dilaciones
    // indebidas"; adoptamos 72h como cap operacional (estándar GDPR-like).
    breachNotificationHours: 72,
    breachNotificationToIndividuals: true, // a los titulares si hay alto riesgo.
    dataResidencyRequired: false,
    minorConsentAge: 14, // Ley 21.719 (menores requieren representante legal).
    regulator: 'Agencia de Protección de Datos Personales (APDP)',
  },
  'LEY-25326-AR': {
    code: 'LEY-25326-AR',
    name: 'Ley 25.326 — Protección de los Datos Personales (Argentina)',
    jurisdiction: 'Argentina',
    effectiveYear: 2000,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'object',
      'withdraw_consent',
    ],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'vital_interests',
      'public_task',
    ],
    alwaysRequireExplicitConsent: [
      'biometric',
      'health_medical',
      'minor_data',
      'genetic',
    ],
    breachNotificationHours: 72,
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 13,
    regulator: 'Agencia de Acceso a la Información Pública (AAIP)',
  },
  'LEY-1581-CO': {
    code: 'LEY-1581-CO',
    name: 'Ley 1581 de 2012 — Régimen General de Protección de Datos Personales (Colombia)',
    jurisdiction: 'Colombia',
    effectiveYear: 2012,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'withdraw_consent',
    ],
    validConsentBases: [
      'explicit_consent',
      'legal_obligation',
      'vital_interests',
      'public_task',
    ],
    alwaysRequireExplicitConsent: [
      'biometric',
      'health_medical',
      'minor_data',
      'genetic',
    ],
    breachNotificationHours: 72,
    breachNotificationToIndividuals: false,
    dataResidencyRequired: false,
    minorConsentAge: 18,
    regulator: 'Superintendencia de Industria y Comercio (SIC)',
  },
  'LEY-29733-PE': {
    code: 'LEY-29733-PE',
    name: 'Ley 29733 — Ley de Protección de Datos Personales (Perú)',
    jurisdiction: 'Perú',
    effectiveYear: 2011,
    dataSubjectRights: [
      'access',
      'rectification',
      'erasure',
      'object',
      'withdraw_consent',
    ],
    validConsentBases: [
      'explicit_consent',
      'contract_performance',
      'legal_obligation',
      'vital_interests',
    ],
    alwaysRequireExplicitConsent: [
      'biometric',
      'health_medical',
      'minor_data',
      'genetic',
    ],
    breachNotificationHours: 48,
    breachNotificationToIndividuals: true,
    dataResidencyRequired: false,
    minorConsentAge: 14,
    regulator: 'Autoridad Nacional de Protección de Datos Personales (ANPD)',
  },
};

export function getRegime(code: PrivacyRegimeCode): PrivacyRegime | null {
  return REGIMES[code] ?? null;
}

export function listRegimes(): PrivacyRegime[] {
  return Object.values(REGIMES);
}

/**
 * Devuelve `true` si el régimen exige consentimiento explícito para esa
 * categoría de dato. Categorías nunca contempladas (caller pasa dataKind
 * desconocido) → false (política conservadora: el caller decide).
 */
export function requiredConsentFor(
  regime: PrivacyRegimeCode,
  dataKind: DataKind,
): boolean {
  const r = REGIMES[regime];
  if (!r) return false;
  return r.alwaysRequireExplicitConsent.includes(dataKind);
}
