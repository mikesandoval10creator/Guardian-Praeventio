// Adaptador Colombia — mapea controles ISO 45001 a regulación colombiana
// (Decreto 1072/2015 SG-SST, Resolución 0312/2019, Ley 1562/2012).

import type { RegulationRef } from '../types.js';

export const CO_REFERENCES: Record<string, RegulationRef[]> = {
  WORKER_PARTICIPATION: [
    {
      code: 'Res-2013/86',
      title: 'Resolución 2013/1986 — Comité Paritario de Seguridad y Salud en el Trabajo (COPASST)',
      jurisdiction: 'CO',
      url: 'https://www.mintrabajo.gov.co',
      scope: 'COPASST obligatorio para empresas con 10 o más trabajadores',
    },
  ],
  HAZARD_IDENTIFICATION: [
    {
      code: 'Dec-1072/2015',
      title: 'Decreto 1072/2015 Libro 2 Parte 2 Título 4 Cap. 6 — SG-SST',
      jurisdiction: 'CO',
      url: 'https://www.mintrabajo.gov.co',
      scope: 'Identificación de peligros, evaluación y valoración de riesgos',
    },
  ],
  OPERATIONAL_CONTROL: [
    {
      code: 'Res-0312/2019',
      title: 'Resolución 0312/2019 — Estándares Mínimos del SG-SST',
      jurisdiction: 'CO',
      url: 'https://www.mintrabajo.gov.co',
      scope: 'Controles operacionales, EPP y programas de vigilancia epidemiológica',
    },
  ],
  EMERGENCY_PREPAREDNESS: [
    {
      code: 'Dec-1072-Art.2.2.4.6.25',
      title: 'Decreto 1072/2015 Art. 2.2.4.6.25 — Prevención, preparación y respuesta ante emergencias',
      jurisdiction: 'CO',
      url: 'https://www.mintrabajo.gov.co',
      scope: 'Plan de emergencias, brigadas y simulacros anuales',
    },
  ],
  NONCONFORMITY_CORRECTIVE_ACTION: [
    {
      code: 'Res-1401/2007',
      title: 'Resolución 1401/2007 — Investigación de incidentes y accidentes de trabajo',
      jurisdiction: 'CO',
      url: 'https://www.mintrabajo.gov.co',
      scope: 'Investigación obligatoria dentro de los 15 días siguientes al evento',
    },
  ],
};
