// Praeventio Guard — Sprint K: Safety Performance Index (SPI) + leading/lagging KPIs.
//
// Cierra: Documento usuario "§197-198"
//
// Combina indicadores leading (preventivos, anticipan) y lagging
// (reactivos, miden lo que ya pasó) en un solo score interpretable
// para gerencia. Determinístico, ponderado por ISO 45001.

// ────────────────────────────────────────────────────────────────────────
// Public types
// ────────────────────────────────────────────────────────────────────────

export interface LeadingIndicators {
  /** % de checklists pre-tarea completados. */
  preTaskChecklistCompletion: number;
  /** Charlas diarias ejecutadas / planificadas. */
  dailyTalksDeliveryRate: number;
  /** Capacitaciones vigentes / total trabajadores. */
  trainingCurrencyRate: number;
  /** Inspecciones planificadas ejecutadas. */
  plannedInspectionsRate: number;
  /** Reportes de near-miss / mes (mayor = mejor cultura). */
  nearMissReportingRate: number;
  /** Observaciones positivas / mes (mayor = mejor cultura). */
  positiveObservationsRate: number;
}

export interface LaggingIndicators {
  /** TRIR (recordable incident rate). */
  trir: number;
  /** LTIFR (lost time injury frequency). */
  ltifr: number;
  /** Días perdidos en el período. */
  lostDays: number;
  /** Severidad de incidentes. */
  severityRate: number;
  /** Multas / no conformidades regulatorias. */
  regulatoryFindings: number;
}

/**
 * Conformidad P168-02: banderas honest-empty por señal leading.
 * `true` indica ausencia de fuente real o plan no capturado; esa señal se
 * excluye del promedio en lugar de castigar el score como un 0 fantasma.
 */
export interface LeadingHonestyFlags {
  preTaskChecklistCompletion?: boolean;
  dailyTalksDeliveryRate?: boolean;
  trainingCurrencyRate?: boolean;
  plannedInspectionsRate?: boolean;
  nearMissReportingRate?: boolean;
  positiveObservationsRate?: boolean;
}

/**
 * Conformidad P168-02: banderas honest-empty por señal lagging.
 * `true` indica señal no medida (p. ej. `regulatoryFindings` sin colección
 * capturada en plataforma); se excluye para no ponderar la ausencia como 0
 * (penalización 0 → puntaje 100 fabricado).
 */
export interface LaggingHonestyFlags {
  trir?: boolean;
  ltifr?: boolean;
  lostDays?: boolean;
  severityRate?: boolean;
  regulatoryFindings?: boolean;
}

export interface SpiHonestyOptions {
  leading?: LeadingHonestyFlags;
  lagging?: LaggingHonestyFlags;
}

// ────────────────────────────────────────────────────────────────────────
// Score computation
// ────────────────────────────────────────────────────────────────────────

export interface SafetyPerformanceReport {
  /** Score 0-100 (mayor = mejor desempeño), o `null` si falta toda la mitad leading o lagging. */
  spiScore: number | null;
  /** Componente leading 0-100, o `null` si todas las señales leading son honest-empty. */
  leadingScore: number | null;
  /** Componente lagging 0-100, o `null` si todas las señales lagging son honest-empty. */
  laggingScore: number | null;
  level: 'critical' | 'poor' | 'fair' | 'good' | 'excellent' | 'insufficient_data';
  /** Top 3 mejoras sugeridas (solo sobre señales leading con dato real). */
  improvementFocusAreas: string[];
  /** True cuando al menos una señal leading o lagging fue excluida por honest-empty. */
  partial?: boolean;
  /** Señales leading excluidas del promedio por ser honest-empty. */
  excludedLeading?: Array<keyof LeadingIndicators>;
  /** Señales lagging excluidas del promedio por ser honest-empty. */
  excludedLagging?: Array<keyof LaggingIndicators>;
  /** Banderas de honest-empty aplicadas en el cálculo (expuestas explícitamente). */
  honesty?: SpiHonestyOptions;
}

function normalizeRate(value: number): number {
  // value 0-1 → 0-100
  return Math.round(Math.max(0, Math.min(1, value)) * 100);
}

function laggingPenalty(value: number, scaleMax: number): number {
  // 0 → 100, scaleMax o más → 0
  return Math.max(0, Math.round(100 - (value / scaleMax) * 100));
}

export function computeSafetyPerformance(
  leading: LeadingIndicators,
  lagging: LaggingIndicators,
  honesty?: SpiHonestyOptions,
): SafetyPerformanceReport {
  // Leading: promedio solo sobre señales con dato real (excluye honest-empty)
  const leadingEntries: Array<{
    key: keyof LeadingIndicators;
    name: string;
    score: number;
    honestEmpty: boolean;
  }> = [
    {
      key: 'preTaskChecklistCompletion',
      name: 'Checklists pre-tarea',
      score: normalizeRate(leading.preTaskChecklistCompletion),
      honestEmpty: honesty?.leading?.preTaskChecklistCompletion === true,
    },
    {
      key: 'dailyTalksDeliveryRate',
      name: 'Charlas diarias',
      score: normalizeRate(leading.dailyTalksDeliveryRate),
      honestEmpty: honesty?.leading?.dailyTalksDeliveryRate === true,
    },
    {
      key: 'trainingCurrencyRate',
      name: 'Capacitaciones vigentes',
      score: normalizeRate(leading.trainingCurrencyRate),
      honestEmpty: honesty?.leading?.trainingCurrencyRate === true,
    },
    {
      key: 'plannedInspectionsRate',
      name: 'Inspecciones planificadas',
      score: normalizeRate(leading.plannedInspectionsRate),
      honestEmpty: honesty?.leading?.plannedInspectionsRate === true,
    },
    {
      key: 'nearMissReportingRate',
      name: 'Reportes near-miss',
      score: normalizeRate(Math.min(1, leading.nearMissReportingRate / 10)),
      honestEmpty: honesty?.leading?.nearMissReportingRate === true,
    },
    {
      key: 'positiveObservationsRate',
      name: 'Observaciones positivas',
      score: normalizeRate(Math.min(1, leading.positiveObservationsRate / 10)),
      honestEmpty: honesty?.leading?.positiveObservationsRate === true,
    },
  ];

  const realLeading = leadingEntries.filter((e) => !e.honestEmpty);
  const excludedLeading = leadingEntries.filter((e) => e.honestEmpty).map((e) => e.key);
  const leadingScore =
    realLeading.length > 0
      ? Math.round(realLeading.reduce((s, e) => s + e.score, 0) / realLeading.length)
      : null;

  // Lagging: penalty inverso (TRIR 5+ malo, LTIFR 10+ malo, etc.), excluyendo señales honest-empty
  const laggingEntries: Array<{
    key: keyof LaggingIndicators;
    score: number;
    honestEmpty: boolean;
  }> = [
    {
      key: 'trir',
      score: laggingPenalty(lagging.trir, 5),
      honestEmpty: honesty?.lagging?.trir === true,
    },
    {
      key: 'ltifr',
      score: laggingPenalty(lagging.ltifr, 10),
      honestEmpty: honesty?.lagging?.ltifr === true,
    },
    {
      key: 'lostDays',
      score: laggingPenalty(lagging.lostDays, 100),
      honestEmpty: honesty?.lagging?.lostDays === true,
    },
    {
      key: 'severityRate',
      score: laggingPenalty(lagging.severityRate, 1000),
      honestEmpty: honesty?.lagging?.severityRate === true,
    },
    {
      key: 'regulatoryFindings',
      score: laggingPenalty(lagging.regulatoryFindings, 10),
      honestEmpty: honesty?.lagging?.regulatoryFindings === true,
    },
  ];

  const realLagging = laggingEntries.filter((e) => !e.honestEmpty);
  const excludedLagging = laggingEntries.filter((e) => e.honestEmpty).map((e) => e.key);
  const laggingScore =
    realLagging.length > 0
      ? Math.round(realLagging.reduce((s, e) => s + e.score, 0) / realLagging.length)
      : null;

  // SPI: pondera leading 40% + lagging 60% (lagging pesa más por consecuencias reales).
  // Si falta toda la mitad leading o toda la mitad lagging, no se inventa un score compuesto.
  const spiScore =
    leadingScore !== null && laggingScore !== null
      ? Math.round(leadingScore * 0.4 + laggingScore * 0.6)
      : null;

  let level: SafetyPerformanceReport['level'];
  if (spiScore === null) level = 'insufficient_data';
  else if (spiScore >= 90) level = 'excellent';
  else if (spiScore >= 75) level = 'good';
  else if (spiScore >= 60) level = 'fair';
  else if (spiScore >= 40) level = 'poor';
  else level = 'critical';

  // Improvement focus: peor componente leading (solo sobre señales con dato real)
  const improvementFocusAreas = [...realLeading]
    .sort((a, b) => a.score - b.score)
    .slice(0, 3)
    .map((l) => `${l.name} (${l.score}/100)`);

  const partial = excludedLeading.length > 0 || excludedLagging.length > 0;

  return {
    spiScore,
    leadingScore,
    laggingScore,
    level,
    improvementFocusAreas,
    partial,
    excludedLeading,
    excludedLagging,
    ...(honesty ? { honesty } : {}),
  };
}

// ────────────────────────────────────────────────────────────────────────
// Trend over periods
// ────────────────────────────────────────────────────────────────────────

export interface SpiPeriodPoint {
  periodLabel: string;
  spiScore: number;
}

export interface SpiTrendReport {
  points: SpiPeriodPoint[];
  /** Tendencia general. */
  trend: 'improving' | 'stable' | 'declining';
  /** % cambio respecto al primer punto. */
  percentChange: number;
}

export function buildSpiTrend(points: SpiPeriodPoint[]): SpiTrendReport {
  if (points.length === 0) {
    return { points: [], trend: 'stable', percentChange: 0 };
  }
  const first = points[0].spiScore;
  const last = points[points.length - 1].spiScore;
  const percentChange = first === 0 ? 0 : Math.round(((last - first) / first) * 100);
  let trend: 'improving' | 'stable' | 'declining';
  if (percentChange >= 5) trend = 'improving';
  else if (percentChange <= -5) trend = 'declining';
  else trend = 'stable';
  return { points, trend, percentChange };
}
