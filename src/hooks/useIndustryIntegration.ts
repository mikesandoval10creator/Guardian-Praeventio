import { useCallback } from 'react';
import { useRiskEngine } from './useRiskEngine';
import { NodeType, RiskNode } from '../types';
import { logger } from '../utils/logger';

export interface ComplianceScore {
  total: number;          // 0-100 weighted aggregate
  normativas: number;     // 0-100
  capacitaciones: number; // 0-100
  epp: number;            // 0-100
  detail: string;         // human-readable summary
  missingNormativas: string[];
  missingCapacitaciones: string[];
}

export interface BootstrapKnowledgeResult {
  success: boolean;
  created: string[];
  skipped: string[];
  failed: string[];
  message: string;
  data?: {
    normatives: string[];
    training: string[];
  };
  error?: unknown;
}

/**
 * P156-02: normalized deduplication key `(projectId, type, title)` so
 * re-running knowledge bootstrap never creates duplicate normative/training nodes.
 */
export function knowledgeDedupeKey(
  projectId: string,
  type: NodeType,
  title: string,
): string {
  return `${projectId}|${type}|${title.trim().toLowerCase()}`;
}

// Diccionarios de Conocimiento Base (Risk Network Estático)
const INDUSTRY_NORMATIVES: Record<string, string[]> = {
  'Minería': ['D.S. 132/2004 (Reglamento de Seguridad Minera)', 'D.S. 594/1999 (Condiciones Sanitarias)', 'Ley 16.744 (Accidentes del Trabajo)', 'D.S. 72/1985'],
  'Construcción': ['D.S. 594/1999 (Condiciones Sanitarias)', 'Ley 16.744 (Accidentes del Trabajo)', 'NCh 1508 (Estudio de Mecánica de Suelos)', 'NCh 349 (Disposiciones de Seguridad en Excavación)'],
  'Agricultura': ['D.S. 594/1999 (Condiciones Sanitarias)', 'Ley 16.744 (Accidentes del Trabajo)', 'D.S. 157/2005 (Reglamento de Pesticidas)'],
  'Transporte': ['Ley 16.744 (Accidentes del Trabajo)', 'D.S. 594/1999 (Condiciones Sanitarias)', 'D.S. 170/1985 (Licencias de Conducir)', 'Ley 18.290 (Ley de Tránsito)'],
  'Manufactura': ['D.S. 594/1999 (Condiciones Sanitarias)', 'Ley 16.744 (Accidentes del Trabajo)', 'D.S. 44/2024 (Reglamento sobre Prevención de Riesgos — reemplaza D.S. 40/1969 derogado 2025-02-01)'],
};

const ROLE_EPP: Record<string, string[]> = {
  'Gerente': ['Casco de seguridad de visita', 'Zapatos de seguridad de visita', 'Lentes de seguridad', 'Chaleco reflectante'],
  'Prevencionista': ['Casco de seguridad', 'Zapatos de seguridad cómodos', 'Chaleco reflectante de alta visibilidad (Geólogo)', 'Lentes de seguridad oscuros/claros', 'Protección auditiva'],
  'Director_Obra': ['Casco de seguridad', 'Zapatos de seguridad', 'Chaleco reflectante', 'Lentes de seguridad'],
  'Medico_Ocupacional': ['Delantal', 'Guantes de nitrilo clínico', 'Mascarilla quirúrgica', 'Lentes de seguridad', 'Zapatos antideslizantes'],
  'Topografo': ['Casco de seguridad', 'Zapatos de seguridad outdoor', 'Chaleco reflectante de alta visibilidad', 'Lentes de seguridad oscuros', 'Gorro legionario'],
  'Pintor': ['Casco de seguridad', 'Zapatos de seguridad', 'Buzo de papel/Tívek', 'Respirador medio rostro con filtros mixtos', 'Guantes de nitrilo'],
  'Maquinista': ['Casco de seguridad', 'Zapatos de seguridad', 'Chaleco reflectante de alta visibilidad', 'Lentes de seguridad oscuros/claros', 'Protección auditiva'],
  'Electrico': ['Casco dieléctrico (Clase E)', 'Guantes dieléctricos', 'Zapatos dieléctricos sin partes metálicas', 'Ropa ignífuga', 'Lentes de seguridad', 'Protector facial contra arco eléctrico'],
  'Soldador': ['Careta de soldar fotosensible', 'Guantes de cuero mosquetero', 'Coleto de cuero', 'Polainas de cuero', 'Zapatos de seguridad dieléctricos', 'Respirador para humos metálicos (P100)'],
  'Mecanico': ['Zapatos de seguridad', 'Guantes de nitrilo/mecánico', 'Lentes de seguridad', 'Overol resistente a grasas', 'Protección auditiva'],
  'Operario': ['Casco de seguridad', 'Zapatos de seguridad con puntera', 'Guantes de cabritilla/multiflex', 'Lentes de seguridad', 'Chaleco reflectante'],
  'Contratista': ['Casco de seguridad', 'Zapatos de seguridad', 'Chaleco reflectante', 'Lentes de seguridad oscuros/claros', 'Protección auditiva'],
  'Worker': ['Casco de seguridad', 'Zapatos de seguridad con puntera', 'Guantes', 'Lentes de seguridad', 'Chaleco reflectante']
};

const INDUSTRY_TRAINING: Record<string, string[]> = {
  'Minería': ['Inducción ODI Minería (D.S. 132)', 'Aislamiento y Bloqueo de Energías', 'Manejo de Sustancias Peligrosas', 'Trabajo en Altura Física', 'Uso de Extintores'],
  'Construcción': ['Inducción ODI Construcción', 'Trabajo en Altura Física', 'Armado y Uso de Andamios', 'Manejo Manual de Cargas (Ley 20.949)', 'Uso de Herramientas Eléctricas'],
  'Transporte': ['Conducción a la Defensiva', 'Manejo de Fatiga y Somnolencia', 'Manejo de Cargas Peligrosas', 'Primeros Auxilios en Ruta'],
  'Manufactura': ['Inducción ODI General', 'Manejo Manual de Cargas', 'Uso de Extintores', 'Riesgos Específicos de Maquinaria', 'Plan de Emergencia y Evacuación'],
};

export function useIndustryIntegration() {
  const { nodes, addNode } = useRiskEngine();

  // Funciones de consulta estática
  const getNormatives = useCallback((industry: string) => {
    const normalizedIndustry = industry.toUpperCase();
    if (normalizedIndustry.includes('GP-MIN')) return INDUSTRY_NORMATIVES['Minería'];
    if (normalizedIndustry.includes('GP-CONS')) return INDUSTRY_NORMATIVES['Construcción'];
    if (normalizedIndustry.includes('GP-AGR')) return INDUSTRY_NORMATIVES['Agricultura'];
    if (normalizedIndustry.includes('GP-TRANS')) return INDUSTRY_NORMATIVES['Transporte'];
    if (normalizedIndustry.includes('GP-MANU')) return INDUSTRY_NORMATIVES['Manufactura'];
    return INDUSTRY_NORMATIVES['Manufactura']; // Default
  }, []);

  const getEPP = useCallback((role: string) => {
    // Búsqueda flexible (case-insensitive y parcial)
    const normalizedRole = String(role || '').toLowerCase();
    const matchedKey = Object.keys(ROLE_EPP).find(k => normalizedRole.includes(k.toLowerCase()));
    
    return matchedKey ? ROLE_EPP[matchedKey] : ['Casco de seguridad', 'Zapatos de seguridad', 'Chaleco reflectante', 'Lentes de seguridad'];
  }, []);

  const getTraining = useCallback((industry: string) => {
    const normalizedIndustry = industry.toUpperCase();
    if (normalizedIndustry.includes('GP-MIN')) return INDUSTRY_TRAINING['Minería'];
    if (normalizedIndustry.includes('GP-CONS')) return INDUSTRY_TRAINING['Construcción'];
    if (normalizedIndustry.includes('GP-TRANS')) return INDUSTRY_TRAINING['Transporte'];
    if (normalizedIndustry.includes('GP-MANU')) return INDUSTRY_TRAINING['Manufactura'];
    return ['Inducción ODI General', 'Uso de Extintores', 'Manejo Manual de Cargas']; // Default
  }, []);

  // P156-02: idempotent knowledge seeding deduplicated by (projectId, type, title)
  // and verifying every addNode return (null → failed, never falsely marked success).
  const bootstrapProjectKnowledge = useCallback(
    async (
      projectId: string,
      industry: string,
      existingNodesOverride?: RiskNode[],
    ): Promise<BootstrapKnowledgeResult> => {
      const created: string[] = [];
      const skipped: string[] = [];
      const failed: string[] = [];
      try {
        const normatives = getNormatives(industry);
        const training = getTraining(industry);

        const existingSource = existingNodesOverride ?? nodes ?? [];
        const existingKeys = new Set<string>();
        for (const existing of existingSource) {
          if (existing.projectId && existing.projectId !== projectId) continue;
          existingKeys.add(knowledgeDedupeKey(projectId, existing.type, existing.title));
        }

        // Crear nodos de normativas (solo si no existen en el proyecto)
        for (const norm of normatives) {
          const key = knowledgeDedupeKey(projectId, NodeType.NORMATIVE, norm);
          if (existingKeys.has(key)) {
            skipped.push(norm);
            continue;
          }
          const createdNode = await addNode({
            type: NodeType.NORMATIVE,
            title: norm,
            description: `Normativa legal aplicable al sector: ${industry}`,
            tags: ['legal', industry.toLowerCase(), 'obligatorio'],
            metadata: { industry, isAutoGenerated: true },
            connections: [],
            projectId,
          });
          if (createdNode) {
            created.push(norm);
            existingKeys.add(key);
          } else {
            failed.push(norm);
          }
        }

        // Crear nodos de capacitación (solo si no existen en el proyecto)
        for (const course of training) {
          const key = knowledgeDedupeKey(projectId, NodeType.TRAINING, course);
          if (existingKeys.has(key)) {
            skipped.push(course);
            continue;
          }
          const createdNode = await addNode({
            type: NodeType.TRAINING,
            title: course,
            description: `Capacitación obligatoria sugerida para el sector: ${industry}`,
            tags: ['capacitación', industry.toLowerCase(), 'obligatorio'],
            metadata: { industry, isAutoGenerated: true },
            connections: [],
            projectId,
          });
          if (createdNode) {
            created.push(course);
            existingKeys.add(key);
          } else {
            failed.push(course);
          }
        }

        const success = failed.length === 0;
        const message = success
          ? `Conocimiento base sincronizado: se crearon ${created.length}, ${skipped.length} ya existían.`
          : `Conocimiento base incompleto: ${created.length} creados, ${skipped.length} existentes, ${failed.length} fallidos.`;

        return {
          success,
          created,
          skipped,
          failed,
          message,
          data: { normatives, training },
        };
      } catch (error) {
        logger.error('Error bootstrapping project knowledge:', error);
        return {
          success: false,
          created,
          skipped,
          failed,
          message: 'No se pudo inyectar el conocimiento base del sector.',
          error,
        };
      }
    },
    [getNormatives, getTraining, addNode, nodes],
  );

  /**
   * Calculates a 0-100 compliance score for a project based on nodes already
   * present in the Risk Network vs. required normatives + training for the industry.
   * Weights: normativas 40%, capacitaciones 35%, EPP nodes 25%.
   */
  const calculateComplianceScore = useCallback((industry: string, currentNodes: RiskNode[]): ComplianceScore => {
    const requiredNormativas = getNormatives(industry);
    const requiredCapacitaciones = getTraining(industry);

    const normativaNodes = currentNodes.filter(n => n.type === NodeType.NORMATIVE).map(n => n.title.toLowerCase());
    const capacitacionNodes = currentNodes.filter(n => n.type === NodeType.TRAINING).map(n => n.title.toLowerCase());
    const eppNodes = currentNodes.filter(n => n.type === NodeType.EPP);

    const coveredNorm = requiredNormativas.filter(req =>
      normativaNodes.some(n => n.includes(req.toLowerCase().slice(0, 15)))
    );
    const normScore = requiredNormativas.length > 0
      ? Math.round((coveredNorm.length / requiredNormativas.length) * 100)
      : 100;

    const coveredCap = requiredCapacitaciones.filter(req =>
      capacitacionNodes.some(n => n.includes(req.toLowerCase().slice(0, 15)))
    );
    const capScore = requiredCapacitaciones.length > 0
      ? Math.round((coveredCap.length / requiredCapacitaciones.length) * 100)
      : 100;

    const eppScore = Math.min(100, Math.round((eppNodes.length / 5) * 100));

    const total = Math.round(normScore * 0.4 + capScore * 0.35 + eppScore * 0.25);

    const missingNormativas = requiredNormativas.filter(req =>
      !normativaNodes.some(n => n.includes(req.toLowerCase().slice(0, 15)))
    );
    const missingCapacitaciones = requiredCapacitaciones.filter(req =>
      !capacitacionNodes.some(n => n.includes(req.toLowerCase().slice(0, 15)))
    );

    const detail = total >= 80
      ? `Cumplimiento alto (${total}%). ${missingNormativas.length === 0 ? 'Todas las normativas cubiertas.' : `Faltan ${missingNormativas.length} normativas.`}`
      : total >= 60
      ? `Cumplimiento moderado (${total}%). Revisar normativas y capacitaciones faltantes.`
      : `Cumplimiento bajo (${total}%). Se requieren acciones inmediatas para cumplir Ley 16.744.`;

    return { total, normativas: normScore, capacitaciones: capScore, epp: eppScore, detail, missingNormativas, missingCapacitaciones };
  }, [getNormatives, getTraining]);

  return {
    getNormatives,
    getEPP,
    getTraining,
    bootstrapProjectKnowledge,
    calculateComplianceScore,
    availableIndustries: Object.keys(INDUSTRY_NORMATIVES),
    availableRoles: Object.keys(ROLE_EPP)
  };
}
