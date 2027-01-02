// Praeventio Guard — Etapa 9B #9 (Conformidad P186/P192):
// Validación y normalización de forma para respuestas de forecast IA.
// Garantiza que ningún consumidor (AIHub / SafetyForecast, PredictiveGuard,
// mapa de calor, predicción de accidentes) haga `.map(...)` sobre `undefined`
// o valores no-array aunque Gemini o la caché PWA offline devuelvan payloads
// parciales o degradados.

export type PredictiveRiskLevel = 'Bajo' | 'Medio' | 'Alto' | 'Crítico';

const VALID_RISK_LEVELS: ReadonlySet<string> = new Set<PredictiveRiskLevel>([
  'Bajo',
  'Medio',
  'Alto',
  'Crítico',
]);

export interface PredictiveTopRisk {
  readonly title: string;
  readonly probability: number;
  readonly impact: string;
  readonly mitigation: string;
}

export interface PredictiveForecastDto {
  readonly riskLevel: PredictiveRiskLevel;
  readonly score: number;
  readonly topRisks: PredictiveTopRisk[];
  readonly recommendations: string[];
  readonly empatheticActions: string[];
  readonly aiInsight: string;
}

export interface SafetyForecastCriticalDay {
  readonly dia: string;
  readonly nivelRiesgo: PredictiveRiskLevel;
  readonly razon: string;
}

export interface SafetyForecastDto {
  readonly pronosticoSemanal: string;
  readonly diasCriticos: SafetyForecastCriticalDay[];
  readonly tendenciasDetectadas: string[];
  readonly recomendacionesEstrategicas: string[];
}

export interface AccidentPredictionItem {
  readonly title: string;
  readonly probability: number;
  readonly description: string;
  readonly preventiveAction: string;
  readonly severity: string;
}

export interface AccidentPredictionsDto {
  readonly predictions: AccidentPredictionItem[];
}

export interface SiteMapHotspot {
  readonly sector: string;
  readonly nivelRiesgo: PredictiveRiskLevel;
  readonly descripcion: string;
  readonly recomendacion: string;
}

export interface SiteMapDensityDto {
  readonly puntosCalientes: SiteMapHotspot[];
  readonly insightGlobal: string;
  readonly alertaInmediata: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asRiskLevel(value: unknown, fallback: PredictiveRiskLevel = 'Medio'): PredictiveRiskLevel {
  if (typeof value === 'string' && VALID_RISK_LEVELS.has(value)) {
    return value as PredictiveRiskLevel;
  }
  return fallback;
}

function clampPercent(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  if (value < 0) return 0;
  if (value > 100) return 100;
  return value;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNonEmptyStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) result.push(trimmed);
    }
  }
  return result;
}

export function normalizePredictiveForecast(raw: unknown): PredictiveForecastDto {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      riskLevel: 'Medio',
      score: 0,
      topRisks: [],
      recommendations: [],
      empatheticActions: [],
      aiInsight: '',
    };
  }

  const topRisks: PredictiveTopRisk[] = [];
  if (Array.isArray(rec.topRisks)) {
    for (const entry of rec.topRisks) {
      const item = asRecord(entry);
      if (!item) continue;
      const title = asString(item.title).trim();
      if (!title) continue;
      topRisks.push({
        title,
        probability: clampPercent(item.probability),
        impact: asString(item.impact),
        mitigation: asString(item.mitigation),
      });
    }
  }

  return {
    riskLevel: asRiskLevel(rec.riskLevel),
    score: clampPercent(rec.score),
    topRisks,
    recommendations: asNonEmptyStringArray(rec.recommendations),
    empatheticActions: asNonEmptyStringArray(rec.empatheticActions),
    aiInsight: asString(rec.aiInsight),
  };
}

export function normalizeSafetyForecast(raw: unknown): SafetyForecastDto {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      pronosticoSemanal: '',
      diasCriticos: [],
      tendenciasDetectadas: [],
      recomendacionesEstrategicas: [],
    };
  }

  const diasCriticos: SafetyForecastCriticalDay[] = [];
  if (Array.isArray(rec.diasCriticos)) {
    for (const entry of rec.diasCriticos) {
      const item = asRecord(entry);
      if (!item) continue;
      const dia = asString(item.dia).trim();
      if (!dia) continue;
      diasCriticos.push({
        dia,
        nivelRiesgo: asRiskLevel(item.nivelRiesgo),
        razon: asString(item.razon),
      });
    }
  }

  return {
    pronosticoSemanal: asString(rec.pronosticoSemanal),
    diasCriticos,
    tendenciasDetectadas: asNonEmptyStringArray(rec.tendenciasDetectadas),
    recomendacionesEstrategicas: asNonEmptyStringArray(rec.recomendacionesEstrategicas),
  };
}

export function normalizeAccidentPredictions(raw: unknown): AccidentPredictionsDto {
  const rec = asRecord(raw);
  if (!rec || !Array.isArray(rec.predictions)) {
    return { predictions: [] };
  }

  const predictions: AccidentPredictionItem[] = [];
  for (const entry of rec.predictions) {
    const item = asRecord(entry);
    if (!item) continue;
    const title = asString(item.title).trim();
    if (!title) continue;
    predictions.push({
      title,
      probability: clampPercent(item.probability),
      description: asString(item.description),
      preventiveAction: asString(item.preventiveAction),
      severity: asString(item.severity, 'Media'),
    });
  }

  return { predictions };
}

export function normalizeSiteMapDensity(raw: unknown): SiteMapDensityDto {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      puntosCalientes: [],
      insightGlobal: '',
      alertaInmediata: false,
    };
  }

  const puntosCalientes: SiteMapHotspot[] = [];
  if (Array.isArray(rec.puntosCalientes)) {
    for (const entry of rec.puntosCalientes) {
      const item = asRecord(entry);
      if (!item) continue;
      const sector = asString(item.sector).trim();
      if (!sector) continue;
      puntosCalientes.push({
        sector,
        nivelRiesgo: asRiskLevel(item.nivelRiesgo),
        descripcion: asString(item.descripcion),
        recomendacion: asString(item.recomendacion),
      });
    }
  }

  return {
    puntosCalientes,
    insightGlobal: asString(rec.insightGlobal),
    alertaInmediata: typeof rec.alertaInmediata === 'boolean' ? rec.alertaInmediata : false,
  };
}
