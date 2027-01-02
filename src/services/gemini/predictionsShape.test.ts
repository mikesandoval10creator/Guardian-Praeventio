// Tests Etapa 9B #9 (Conformidad P186/P192):
// Validación de forma en respuestas de forecast IA para evitar crashes
// `.map sobre undefined` en AIHub (SafetyForecast) y PredictiveGuard.

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import {
  normalizePredictiveForecast,
  normalizeSafetyForecast,
  normalizeAccidentPredictions,
  normalizeSiteMapDensity,
} from '../../lib/aiForecast';

const _generateContent = vi.fn();

vi.mock('@google/genai', () => {
  function GoogleGenAI(_opts: unknown) {
    return { models: { generateContent: _generateContent } };
  }
  return {
    GoogleGenAI,
    Type: {
      OBJECT: 'OBJECT',
      ARRAY: 'ARRAY',
      STRING: 'STRING',
      NUMBER: 'NUMBER',
      BOOLEAN: 'BOOLEAN',
    },
  };
});

type Predictions = typeof import('./predictions');
let mod: Predictions;

beforeAll(async () => {
  process.env.GEMINI_API_KEY = 'test-key-unit';
  mod = await import('./predictions');
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('aiForecast pure normalizers', () => {
  it('normalizePredictiveForecast handles null, primitives, arrays, and missing fields safely', () => {
    for (const bad of [null, undefined, 'oops', 42, [], {}]) {
      const dto = normalizePredictiveForecast(bad);
      expect(dto.riskLevel).toBe('Medio');
      expect(dto.score).toBe(0);
      expect(dto.topRisks).toEqual([]);
      expect(dto.recommendations).toEqual([]);
      expect(dto.empatheticActions).toEqual([]);
      expect(dto.aiInsight).toBe('');
      expect(() => dto.recommendations.map((r) => r)).not.toThrow();
      expect(() => dto.topRisks.map((r) => r.title)).not.toThrow();
      expect(() => dto.empatheticActions.map((a) => a)).not.toThrow();
    }
  });

  it('normalizePredictiveForecast clamps score/probability, validates riskLevel, and filters corrupted items', () => {
    const dto = normalizePredictiveForecast({
      riskLevel: 'EXTREMO_INVALIDO',
      score: 145,
      topRisks: [
        null,
        'not-an-object',
        { title: '   ', probability: 50 },
        { title: 'Caída en altura', probability: -10, impact: 'Grave', mitigation: 'Línea de vida' },
        { title: 'Estrés térmico', probability: Number.NaN, impact: 123, mitigation: null },
      ],
      recommendations: ['Hidratación', '', '  ', 99, null, 'Pausa activa'],
      empatheticActions: 'no-es-array',
      aiInsight: 404,
    });

    expect(dto.riskLevel).toBe('Medio');
    expect(dto.score).toBe(100);
    expect(dto.topRisks).toEqual([
      { title: 'Caída en altura', probability: 0, impact: 'Grave', mitigation: 'Línea de vida' },
      { title: 'Estrés térmico', probability: 0, impact: '', mitigation: '' },
    ]);
    expect(dto.recommendations).toEqual(['Hidratación', 'Pausa activa']);
    expect(dto.empatheticActions).toEqual([]);
    expect(dto.aiInsight).toBe('');
  });

  it('normalizeSafetyForecast handles missing/non-array lists without crashing AIHub SafetyForecast', () => {
    const dto = normalizeSafetyForecast({
      pronosticoSemanal: 'Semana estable',
      diasCriticos: [
        null,
        { dia: '', nivelRiesgo: 'Alto', razon: 'sin día' },
        { dia: 'Martes', nivelRiesgo: 'DESCONOCIDO', razon: 'Viento fuerte' },
      ],
      tendenciasDetectadas: undefined,
      recomendacionesEstrategicas: { bad: true },
    });

    expect(dto.pronosticoSemanal).toBe('Semana estable');
    expect(dto.diasCriticos).toEqual([
      { dia: 'Martes', nivelRiesgo: 'Medio', razon: 'Viento fuerte' },
    ]);
    expect(dto.tendenciasDetectadas).toEqual([]);
    expect(dto.recomendacionesEstrategicas).toEqual([]);
  });

  it('normalizeAccidentPredictions and normalizeSiteMapDensity guarantee arrays on degraded payloads', () => {
    expect(normalizeAccidentPredictions(null)).toEqual({ predictions: [] });
    expect(normalizeAccidentPredictions({ predictions: 'bad' })).toEqual({ predictions: [] });
    expect(
      normalizeAccidentPredictions({
        predictions: [
          null,
          { title: 'Atrapamiento', probability: 120, description: 'desc', preventiveAction: 'lockout' },
        ],
      }),
    ).toEqual({
      predictions: [
        {
          title: 'Atrapamiento',
          probability: 100,
          description: 'desc',
          preventiveAction: 'lockout',
          severity: 'Media',
        },
      ],
    });

    expect(normalizeSiteMapDensity(undefined)).toEqual({
      puntosCalientes: [],
      insightGlobal: '',
      alertaInmediata: false,
    });
    expect(
      normalizeSiteMapDensity({
        puntosCalientes: [{ sector: 'Patio Norte', nivelRiesgo: 'Crítico', descripcion: 'd', recomendacion: 'r' }],
        insightGlobal: 'Alta densidad',
        alertaInmediata: 'yes',
      }),
    ).toEqual({
      puntosCalientes: [
        { sector: 'Patio Norte', nivelRiesgo: 'Crítico', descripcion: 'd', recomendacion: 'r' },
      ],
      insightGlobal: 'Alta densidad',
      alertaInmediata: false,
    });
  });
});

describe('predictions backend functions shape hardening (P186/P192)', () => {
  it('generatePredictiveForecast normalizes partial JSON response missing arrays', async () => {
    _generateContent.mockResolvedValueOnce({ text: JSON.stringify({ aiInsight: 'Solo texto' }) });
    const res = await mod.generatePredictiveForecast('Faena Sur', 'ctx');
    expect(res.aiInsight).toBe('Solo texto');
    expect(res.recommendations).toEqual([]);
    expect(res.topRisks).toEqual([]);
    expect(res.empatheticActions).toEqual([]);
    expect(res.riskLevel).toBe('Medio');
    expect(res.score).toBe(0);
  });

  it('forecastSafetyEvents normalizes partial JSON response missing arrays', async () => {
    _generateContent.mockResolvedValueOnce({ text: JSON.stringify({ pronosticoSemanal: 'Parcial' }) });
    const res = await mod.forecastSafetyEvents('nodes');
    expect(res.pronosticoSemanal).toBe('Parcial');
    expect(res.diasCriticos).toEqual([]);
    expect(res.tendenciasDetectadas).toEqual([]);
    expect(res.recomendacionesEstrategicas).toEqual([]);
  });

  it('predictAccidents normalizes empty object to predictions: []', async () => {
    _generateContent.mockResolvedValueOnce({ text: JSON.stringify({}) });
    const res = await mod.predictAccidents('nodes', 'telemetry');
    expect(res.predictions).toEqual([]);
  });

  it('analyzeSiteMapDensity normalizes empty object to safe defaults', async () => {
    _generateContent.mockResolvedValueOnce({ text: JSON.stringify({}) });
    const res = await mod.analyzeSiteMapDensity('n', 'w', 'a');
    expect(res).toEqual({ puntosCalientes: [], insightGlobal: '', alertaInmediata: false });
  });
});
