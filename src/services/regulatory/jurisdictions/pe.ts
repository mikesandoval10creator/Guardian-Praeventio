// Adaptador Perú — mapea controles ISO 45001 a regulación peruana
// (Ley 29783 SST, DS 005-2012-TR, DS 024-2016-EM minería).

import type { RegulationRef } from '../types.js';

export const PE_REFERENCES: Record<string, RegulationRef[]> = {
  WORKER_PARTICIPATION: [
    {
      code: 'Ley-29783-Art.29',
      title: 'Ley 29783 Art. 29 — Comité de Seguridad y Salud en el Trabajo (CSST)',
      jurisdiction: 'PE',
      url: 'https://www.gob.pe/mtpe',
      scope: 'CSST paritario obligatorio en empresas con 20 o más trabajadores',
    },
  ],
  HAZARD_IDENTIFICATION: [
    {
      code: 'Ley-29783',
      title: 'Ley 29783 — Ley de Seguridad y Salud en el Trabajo (IPERC)',
      jurisdiction: 'PE',
      url: 'https://www.gob.pe/mtpe',
      scope: 'Identificación de Peligros, Evaluación de Riesgos y Controles (IPERC)',
    },
  ],
  OPERATIONAL_CONTROL: [
    {
      code: 'DS-005-2012-TR',
      title: 'DS 005-2012-TR — Reglamento de la Ley 29783 de SST',
      jurisdiction: 'PE',
      url: 'https://www.gob.pe/mtpe',
      scope: 'Estándares operacionales, EPP y exámenes médicos ocupacionales',
    },
  ],
  EMERGENCY_PREPAREDNESS: [
    {
      code: 'DS-005-2012-TR-Art.83',
      title: 'DS 005-2012-TR Art. 83 — Planes de respuesta ante emergencias',
      jurisdiction: 'PE',
      url: 'https://www.gob.pe/mtpe',
      scope: 'Brigadas de emergencia, señalización y simulacros periódicos',
    },
  ],
  NONCONFORMITY_CORRECTIVE_ACTION: [
    {
      code: 'DS-005-2012-TR-Art.88',
      title: 'DS 005-2012-TR Art. 88 — Investigación de accidentes e incidentes peligrosos',
      jurisdiction: 'PE',
      url: 'https://www.gob.pe/mtpe',
      scope: 'Registro, notificación al MTPE y medidas correctivas',
    },
  ],
};
