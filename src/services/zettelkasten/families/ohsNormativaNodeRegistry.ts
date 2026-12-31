// SPDX-License-Identifier: MIT
// Static catalog for the OHS & NORMATIVA family (80 nodes).
// 26 cuerpos legales troncales + 54 articulos especificos = 80.
//
// NOTA REGULATORIA: los códigos de `source`/`id` 'DS-54' y 'DS-40' son
// claves taxonómicas estables (legacy). La materia que regulaban — Comités
// Paritarios (ex DS 54) y Prevención de Riesgos / ODI (ex DS 40) — está hoy
// regida por el DS 44/2024, que derogó ambos decretos el 01-02-2025. Los
// títulos visibles ya citan el DS 44/2024; los códigos se conservan como
// join-keys.

import type { FamilyNodeSpec } from './climateNodeRegistry';

export interface NormaTrunk {
  readonly id: string;
  readonly title: string;
  readonly source: string;
}

const TRUNKS: ReadonlyArray<NormaTrunk> = [
  { id: 'norma-DS-54', title: 'DS 44/2024 — Comites paritarios de higiene y seguridad (ex DS 54, derogado 01-02-2025).', source: 'DS-54' },
  { id: 'norma-DS-40', title: 'DS 44/2024 — Reglamento sobre prevencion de riesgos.', source: 'DS-40' },
  { id: 'norma-DS-76', title: 'DS 76 — Subcontratacion y obligaciones del mandante.', source: 'DS-76' },
  { id: 'norma-DS-132', title: 'DS 132 — Reglamento de seguridad minera.', source: 'DS-132' },
  { id: 'norma-DS-594', title: 'DS 594 — Condiciones sanitarias y ambientales basicas en lugares de trabajo.', source: 'DS-594' },
  { id: 'norma-DS-66', title: 'DS 66 — Reglamento de instalaciones interiores y medidores de gas.', source: 'DS-66' },
  { id: 'norma-DS-43', title: 'DS 43 — Reglamento de almacenamiento de sustancias peligrosas.', source: 'DS-43' },
  { id: 'norma-DS-248', title: 'DS 248 — Reglamento de tranques de relave.', source: 'DS-248' },
  { id: 'norma-DS-144', title: 'DS 144 — Emisiones a la atmosfera de fuentes fijas.', source: 'DS-144' },
  { id: 'norma-DS-28', title: 'DS 28 — Trabajo en altura geografica extrema.', source: 'DS-28' },
  { id: 'norma-Ley-16744', title: 'Ley 16.744 — Seguro social contra accidentes y enfermedades profesionales.', source: 'Ley-16744' },
  { id: 'norma-ISO-45001', title: 'ISO 45001 — Sistema de gestion de SST.', source: 'ISO-45001' },
  { id: 'norma-OHSAS-18001', title: 'OHSAS 18001 — Sistema de gestion SST (legacy).', source: 'OHSAS-18001' },
  { id: 'norma-NCh-432', title: 'NCh 432 — Diseno estructural: cargas de viento.', source: 'NCh-432' },
  { id: 'norma-NCh-1646', title: 'NCh 1646 — Hidrantes para servicio contra incendio.', source: 'NCh-1646' },
  { id: 'norma-NCh-Elec-4', title: 'NCh Elec 4 — Instalaciones electricas en baja tension.', source: 'NCh-Elec-4' },
  { id: 'norma-NIOSH-42-CFR-84', title: 'NIOSH 42 CFR 84 — Aprobacion de respiradores.', source: 'NIOSH-42-CFR-84' },
  { id: 'norma-NFPA-14', title: 'NFPA 14 — Sistemas de tuberias verticales y mangueras.', source: 'NFPA-14' },
  { id: 'norma-NFPA-30', title: 'NFPA 30 — Codigo de liquidos inflamables y combustibles.', source: 'NFPA-30' },
  { id: 'norma-OSHA-1926-451', title: 'OSHA 1926.451 — Andamios en construccion.', source: 'OSHA-1926-451' },
  { id: 'norma-OSHA-1910-146', title: 'OSHA 1910.146 — Espacios confinados que requieren permiso.', source: 'OSHA-1910-146' },
  { id: 'norma-IEC-61400-2', title: 'IEC 61400-2 — Pequenas turbinas eolicas.', source: 'IEC-61400-2' },
  { id: 'norma-Eurocodigo-7', title: 'Eurocodigo 7 — Diseno geotecnico.', source: 'Eurocodigo-7' },
  { id: 'norma-Pasquill-Gifford', title: 'Pasquill-Gifford — Estabilidad atmosferica para dispersion.', source: 'Pasquill-Gifford' },
  { id: 'norma-art', title: 'Articulo generico de norma (referencia variable).', source: 'internal' },
  { id: 'norma-resolucion-1500-SERNAGEOMIN', title: 'Resolucion 1500 SERNAGEOMIN — Depositos de relave.', source: 'SERNAGEOMIN' },
];

export interface ArticleSpec {
  readonly id: string;
  readonly title: string;
  readonly source: string;
}

// 54 articulos especificos. IDs siguen el patron norma-<cuerpo>-Art-<n>.
const ARTICLES: ReadonlyArray<ArticleSpec> = [
  { id: 'norma-DS-594-Art-3', title: 'DS 594 Art. 3 — Obligacion del empleador en condiciones sanitarias.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-9', title: 'DS 594 Art. 9 — Servicios higienicos.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-21', title: 'DS 594 Art. 21 — Iluminacion en lugares de trabajo.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-23', title: 'DS 594 Art. 23 — Riesgo electrico.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-32', title: 'DS 594 Art. 32 — Ventilacion en espacios cerrados.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-33', title: 'DS 594 Art. 33 — Renovacion de aire en interiores.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-35', title: 'DS 594 Art. 35 — Extraccion localizada de contaminantes.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-41', title: 'DS 594 Art. 41 — Proteccion contra incendios y agua.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-49', title: 'DS 594 Art. 49 — Trabajo en altura geografica.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-53', title: 'DS 594 Art. 53 — Equipos de proteccion respiratoria.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-57', title: 'DS 594 Art. 57 — Proteccion auditiva.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-61', title: 'DS 594 Art. 61 — Espacios confinados.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-65', title: 'DS 594 Art. 65 — Limites permisibles de silice.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-72', title: 'DS 594 Art. 72 — Calor y exposicion termica.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-78', title: 'DS 594 Art. 78 — Trabajo en alturas y andamios.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-103', title: 'DS 594 Art. 103 — Limite ruido continuo.', source: 'DS-594' },
  { id: 'norma-DS-594-Art-110', title: 'DS 594 Art. 110 — Vibraciones mano-brazo.', source: 'DS-594' },
  { id: 'norma-DS-132-Art-32', title: 'DS 132 Art. 32 — Estabilidad de taludes mineros.', source: 'DS-132' },
  { id: 'norma-DS-132-Art-74', title: 'DS 132 Art. 74 — Ventilacion en mineria subterranea.', source: 'DS-132' },
  { id: 'norma-DS-132-Art-75', title: 'DS 132 Art. 75 — Caudal minimo de aire por trabajador en mina.', source: 'DS-132' },
  { id: 'norma-DS-132-Art-201', title: 'DS 132 Art. 201 — Voladuras controladas.', source: 'DS-132' },
  { id: 'norma-DS-132-Art-220', title: 'DS 132 Art. 220 — Manejo de explosivos.', source: 'DS-132' },
  { id: 'norma-DS-40-Art-14', title: 'DS 44/2024 Art. 14 — Departamento de prevencion de riesgos.', source: 'DS-40' },
  { id: 'norma-DS-40-Art-21', title: 'DS 44/2024 Art. 21 — Obligacion de informar (ODI/Derecho a saber).', source: 'DS-40' },
  { id: 'norma-DS-54-Art-1', title: 'DS 44/2024 — Constitucion de comite paritario (ex DS 54 Art. 1, derogado 01-02-2025).', source: 'DS-54' },
  { id: 'norma-DS-54-Art-24', title: 'DS 44/2024 — Funciones del comite paritario (ex DS 54 Art. 24, derogado 01-02-2025).', source: 'DS-54' },
  { id: 'norma-DS-76-Art-3', title: 'DS 76 Art. 3 — Reglamento especial de subcontratistas.', source: 'DS-76' },
  { id: 'norma-DS-76-Art-7', title: 'DS 76 Art. 7 — Sistema de gestion en regimen de subcontratacion.', source: 'DS-76' },
  { id: 'norma-DS-43-Art-22', title: 'DS 43 Art. 22 — Almacenamiento de inflamables.', source: 'DS-43' },
  { id: 'norma-DS-43-Art-46', title: 'DS 43 Art. 46 — Distancias de seguridad y compatibilidad.', source: 'DS-43' },
  { id: 'norma-DS-66-Art-43', title: 'DS 66 Art. 43 — Pruebas de hermeticidad de gas.', source: 'DS-66' },
  { id: 'norma-DS-248-Art-12', title: 'DS 248 Art. 12 — Diseno y construccion de tranques.', source: 'DS-248' },
  { id: 'norma-DS-248-Art-31', title: 'DS 248 Art. 31 — Monitoreo geotecnico de relaves.', source: 'DS-248' },
  { id: 'norma-DS-28-Art-4', title: 'DS 28 Art. 4 — Examen pre-ocupacional de altura.', source: 'DS-28' },
  { id: 'norma-Ley-16744-Art-66', title: 'Ley 16.744 Art. 66 — Comite paritario y reglamento interno.', source: 'Ley-16744' },
  { id: 'norma-Ley-16744-Art-68', title: 'Ley 16.744 Art. 68 — Obligaciones de la empresa.', source: 'Ley-16744' },
  { id: 'norma-ISO-45001-Cap-6', title: 'ISO 45001 Cap. 6 — Planificacion y evaluacion de riesgos.', source: 'ISO-45001' },
  { id: 'norma-ISO-45001-Cap-8', title: 'ISO 45001 Cap. 8 — Operacion y control operacional.', source: 'ISO-45001' },
  { id: 'norma-ISO-45001-Cap-10', title: 'ISO 45001 Cap. 10 — Mejora y accion correctiva.', source: 'ISO-45001' },
  { id: 'norma-NCh-432-Cap-5', title: 'NCh 432 Cap. 5 — Coeficientes de presion en estructuras.', source: 'NCh-432' },
  { id: 'norma-NCh-1646-Cap-3', title: 'NCh 1646 Cap. 3 — Capacidad y caudal de hidrantes.', source: 'NCh-1646' },
  { id: 'norma-NCh-Elec-4-Sec-9', title: 'NCh Elec 4 Sec. 9 — Tableros y proteccion diferencial.', source: 'NCh-Elec-4' },
  { id: 'norma-NCh-Elec-4-Sec-13', title: 'NCh Elec 4 Sec. 13 — Faenas temporales y obras.', source: 'NCh-Elec-4' },
  { id: 'norma-NFPA-14-Cap-7', title: 'NFPA 14 Cap. 7 — Diseno hidraulico de redes humedas.', source: 'NFPA-14' },
  { id: 'norma-NFPA-30-Cap-9', title: 'NFPA 30 Cap. 9 — Tanques de almacenamiento aereo.', source: 'NFPA-30' },
  { id: 'norma-OSHA-1926-451-b', title: 'OSHA 1926.451(b) — Plataformas y barandas en andamios.', source: 'OSHA-1926-451' },
  { id: 'norma-OSHA-1910-146-c', title: 'OSHA 1910.146(c) — Programa escrito de espacios confinados.', source: 'OSHA-1910-146' },
  { id: 'norma-NIOSH-42-CFR-84-N95', title: 'NIOSH 42 CFR 84 — Filtros N95 y P100.', source: 'NIOSH-42-CFR-84' },
  { id: 'norma-Eurocodigo-7-Sec-2', title: 'Eurocodigo 7 Sec. 2 — Diseno geotecnico de estabilidad.', source: 'Eurocodigo-7' },
  { id: 'norma-IEC-61400-2-Cap-7', title: 'IEC 61400-2 Cap. 7 — Cargas de diseno en micro-eolica.', source: 'IEC-61400-2' },
  { id: 'norma-resolucion-1500-Art-5', title: 'Resolucion 1500 Art. 5 — Plan de cierre de relaves.', source: 'SERNAGEOMIN' },
  { id: 'norma-SUSESO-Circular-3241', title: 'SUSESO Circular 3241 — Protocolo PREXOR (ruido).', source: 'SUSESO' },
  { id: 'norma-SUSESO-Circular-3596', title: 'SUSESO Circular 3596 — Protocolo TMERT-EESS.', source: 'SUSESO' },
  { id: 'norma-SUSESO-Protocolo-PLANESI', title: 'SUSESO Protocolo PLANESI — Vigilancia silice.', source: 'SUSESO' },
];

// PR F2-2 — exporta los agrupamientos y la resolucion articulo -> norma troncal
// sin re-parsear IDs por regex. Los 3 nodos SUSESO no tienen trunk y quedan fuera.
export const OHS_NORMATIVA_TRUNKS: ReadonlyArray<NormaTrunk> = TRUNKS;
export const OHS_NORMATIVA_ARTICLES: ReadonlyArray<ArticleSpec> = ARTICLES;

export interface NormativaArticleWithParent {
  readonly id: string;
  readonly parentId: string;
  readonly source: string;
}

const TRUNK_ID_BY_SOURCE: ReadonlyMap<string, string | null> = (() => {
  const map = new Map<string, string | null>();
  for (const trunk of TRUNKS) {
    // Si un source estuviera duplicado entre trunks, se marca ambiguo (null) para no adivinar.
    map.set(trunk.source, map.has(trunk.source) ? null : trunk.id);
  }
  return map;
})();

export const OHS_NORMATIVA_ARTICLES_WITH_PARENT: ReadonlyArray<NormativaArticleWithParent> =
  ARTICLES.flatMap((article) => {
    const parentId = TRUNK_ID_BY_SOURCE.get(article.source);
    if (!parentId || parentId === article.id) return [];
    return [{ id: article.id, parentId, source: article.source }];
  });

const ONTOLOGY_BRIDGE_ANCHORED_TRUNKS: ReadonlySet<string> = new Set([
  'norma-DS-594',
  'norma-DS-66',
  'norma-DS-43',
  'norma-Ley-16744',
  'norma-ISO-45001',
  'norma-OSHA-1910-146',
  'norma-OSHA-1926-451',
  'norma-NCh-Elec-4',
]);

const MATRIZ_IPER_ANCHORED_TRUNKS: ReadonlySet<string> = new Set([
  'norma-ISO-45001',
  'norma-DS-40',
  'norma-DS-54',
  'norma-DS-76',
  'norma-DS-132',
  'norma-DS-594',
  'norma-Ley-16744',
]);

const MINSAL_PROTOCOLS_ANCHORED_NODES: ReadonlySet<string> = new Set([
  'norma-SUSESO-Circular-3241',
  'norma-DS-594-Art-57',
  'norma-DS-594-Art-103',
  'norma-SUSESO-Circular-3596',
  'norma-DS-594-Art-110',
  'norma-SUSESO-Protocolo-PLANESI',
  'norma-DS-594-Art-65',
  'norma-DS-594-Art-53',
  'norma-DS-594-Art-72',
  'norma-DS-594-Art-49',
  'norma-DS-28',
  'norma-DS-28-Art-4',
]);

const HYGIENE_ANCHORED_NODES: ReadonlySet<string> = new Set([
  'norma-DS-594-Art-3',
  'norma-DS-594-Art-9',
  'norma-DS-594-Art-21',
  'norma-DS-594-Art-32',
  'norma-DS-594-Art-33',
  'norma-DS-594-Art-35',
  'norma-DS-594-Art-61',
  'norma-DS-132-Art-74',
  'norma-DS-132-Art-75',
  'norma-NIOSH-42-CFR-84',
  'norma-NIOSH-42-CFR-84-N95',
  'norma-DS-144',
  'norma-Pasquill-Gifford',
]);

const NORMATIVES_ANCHORED_NODES: ReadonlySet<string> = new Set([
  'norma-DS-248',
  'norma-DS-248-Art-12',
  'norma-DS-248-Art-31',
  'norma-resolucion-1500-SERNAGEOMIN',
  'norma-resolucion-1500-Art-5',
  'norma-DS-132-Art-32',
  'norma-DS-132-Art-201',
  'norma-DS-132-Art-220',
  'norma-Eurocodigo-7',
  'norma-Eurocodigo-7-Sec-2',
  'norma-IEC-61400-2',
  'norma-IEC-61400-2-Cap-7',
  'norma-NCh-432',
  'norma-NCh-432-Cap-5',
  'norma-NCh-1646',
  'norma-NCh-1646-Cap-3',
  'norma-NFPA-14',
  'norma-NFPA-14-Cap-7',
  'norma-NFPA-30',
  'norma-NFPA-30-Cap-9',
  'norma-DS-43-Art-22',
  'norma-DS-43-Art-46',
  'norma-DS-66-Art-43',
  'norma-DS-594-Art-23',
  'norma-DS-594-Art-41',
  'norma-NCh-Elec-4-Sec-9',
  'norma-NCh-Elec-4-Sec-13',
  'norma-DS-594-Art-78',
  'norma-OSHA-1926-451-b',
  'norma-OSHA-1910-146-c',
  'norma-DS-40-Art-14',
  'norma-DS-40-Art-21',
  'norma-DS-54-Art-1',
  'norma-DS-54-Art-24',
  'norma-DS-76-Art-3',
  'norma-DS-76-Art-7',
  'norma-Ley-16744-Art-66',
  'norma-Ley-16744-Art-68',
  'norma-ISO-45001-Cap-6',
  'norma-ISO-45001-Cap-8',
  'norma-ISO-45001-Cap-10',
]);

const ANNUAL_REVIEW_ANCHORED_TRUNKS: ReadonlySet<string> = new Set([
  'norma-OHSAS-18001',
  'norma-art',
  'norma-ISO-45001',
  'norma-Ley-16744',
  'norma-DS-76',
]);

export const OHS_NORMATIVA_NODES: ReadonlyArray<FamilyNodeSpec> = [
  ...TRUNKS.map<FamilyNodeSpec>((t) => {
    const consumers: string[] = [];
    if (ONTOLOGY_BRIDGE_ANCHORED_TRUNKS.has(t.id)) {
      consumers.push('src/services/zettelkasten/canonical/ontologyBridge.ts');
    }
    if (MATRIZ_IPER_ANCHORED_TRUNKS.has(t.id)) {
      consumers.push('src/pages/MatrizIper.tsx');
    }
    if (MINSAL_PROTOCOLS_ANCHORED_NODES.has(t.id)) {
      consumers.push('src/pages/MinsalProtocols.tsx');
    }
    if (HYGIENE_ANCHORED_NODES.has(t.id)) {
      consumers.push('src/pages/Hygiene.tsx');
    }
    if (NORMATIVES_ANCHORED_NODES.has(t.id)) {
      consumers.push('src/pages/Normatives.tsx');
    }
    if (ANNUAL_REVIEW_ANCHORED_TRUNKS.has(t.id)) {
      consumers.push('src/pages/AnnualReview.tsx');
    }
    consumers.push('src/pages/RiskNetwork.tsx', 'src/services/orchestratorService.ts');
    return {
      id: t.id,
      description: t.title,
      producerHint: 'src/server/routes/normatives.ts',
      consumerHints: consumers,
      source: t.source,
    };
  }),
  ...ARTICLES.map<FamilyNodeSpec>((a) => {
    const consumers: string[] = [];
    if (MINSAL_PROTOCOLS_ANCHORED_NODES.has(a.id)) {
      consumers.push('src/pages/MinsalProtocols.tsx');
    }
    if (HYGIENE_ANCHORED_NODES.has(a.id)) {
      consumers.push('src/pages/Hygiene.tsx');
    }
    if (NORMATIVES_ANCHORED_NODES.has(a.id)) {
      consumers.push('src/pages/Normatives.tsx');
    }
    consumers.push('src/pages/RiskNetwork.tsx', 'src/pages/Audits.tsx');
    return {
      id: a.id,
      description: a.title,
      producerHint: 'src/server/routes/normatives.ts',
      consumerHints: consumers,
      source: a.source,
    };
  }),
];
