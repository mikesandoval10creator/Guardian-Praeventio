// Adaptador Argentina — mapea controles ISO 45001 a regulación argentina
// (Ley 19.587 de Higiene y Seguridad en el Trabajo, Decreto 351/79, Ley 24.557 LRT).

import type { RegulationRef } from '../types.js';

export const AR_REFERENCES: Record<string, RegulationRef[]> = {
  WORKER_PARTICIPATION: [
    {
      code: 'Ley-19.587',
      title: 'Ley 19.587 — Higiene y Seguridad en el Trabajo',
      jurisdiction: 'AR',
      url: 'https://www.argentina.gob.ar/srt',
      scope: 'Derechos y deberes de empleadores y trabajadores en prevención laboral',
    },
  ],
  HAZARD_IDENTIFICATION: [
    {
      code: 'Ley-24.557',
      title: 'Ley 24.557 — Ley sobre Riesgos del Trabajo (LRT)',
      jurisdiction: 'AR',
      url: 'https://www.argentina.gob.ar/srt',
      scope: 'Prevención de riesgos laborales y cobertura mediante ART',
    },
  ],
  OPERATIONAL_CONTROL: [
    {
      code: 'Dec-351/79',
      title: 'Decreto 351/79 — Reglamento de Higiene y Seguridad en el Trabajo',
      jurisdiction: 'AR',
      url: 'https://www.argentina.gob.ar/srt',
      scope: 'Condiciones ambientales, carga térmica, EPP, máquinas y herramientas',
    },
  ],
  EMERGENCY_PREPAREDNESS: [
    {
      code: 'Dec-351/79-Cap18',
      title: 'Decreto 351/79 Cap. 18 — Protección contra incendios y evacuación',
      jurisdiction: 'AR',
      url: 'https://www.argentina.gob.ar/srt',
      scope: 'Planes de evacuación, brigadas y simulacros periódicos',
    },
  ],
  NONCONFORMITY_CORRECTIVE_ACTION: [
    {
      code: 'Res-SRT-905/15',
      title: 'Resolución SRT 905/2015 — Funciones de Servicios de Higiene y Seguridad',
      jurisdiction: 'AR',
      url: 'https://www.argentina.gob.ar/srt',
      scope: 'Investigación de accidentes, registro y acciones correctivas',
    },
  ],
};
