import React, { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, Link, useNavigate, useLocation } from 'react-router-dom';
import { motion } from 'framer-motion';
import { 
  Briefcase, Users, Folder, UserCheck, Calendar, Activity, 
  ShieldAlert, AlertOctagon, AlertTriangle, Shield, Grid, FileText,
  HeartPulse, Droplets, Brain,
  ClipboardCheck, Book, ShieldCheck, ClipboardList, BookOpen,
  Map, Zap, Award, BarChart3, Clock, ArrowLeft, Network, Home,
  TrendingUp, CheckCircle2, Lightbulb, Wrench, AlertCircle, CalendarClock, Loader2, Sparkles, Car,
  Box, Settings as SettingsIcon, Database, MessageSquare, Eye, Layers, SunMedium, Compass, GitBranch, Cog, FileCheck
} from 'lucide-react';
import { useProject } from '../contexts/ProjectContext';
import { useRiskEngine } from '../hooks/useRiskEngine';
import { generateModuleRecommendations } from '../services/geminiService';
import { logger } from '../utils/logger';

// Define the hub configurations focusing on conditions, equipment, and responsibilities.
// [Hy3-audit 3c4aa66d-73fe-8172-a14d-d88f510a03d5] exported so the dashboard
// test can assert exhaustivity of the catalog (every moduleGroup.id must
// resolve to a hub; otherwise the carousel links silently break).
export const hubsData: Record<string, any> = {
  'main': {
    title: 'Principal',
    icon: Home,
    color: 'from-[#4db6ac] to-[#2a8a81]',
    bgColor: 'bg-[#4db6ac]',
    textColor: 'accent-text',
    description: 'Centro de mando principal. Visión global de condiciones subestándar y estado de la operación.',
    keywords: ['general', 'sistema', 'gestión', 'proyecto', 'ia'],
    getIndustryContext: (industry: string) => `En el rubro de ${industry || 'operaciones generales'}, la visión global permite anticipar fallas sistémicas en los procesos antes de que se conviertan en incidentes.`,
    frequentRisks: ['Falta de orden y aseo en áreas comunes', 'Interacción hombre-máquina', 'Trabajos simultáneos no coordinados'],
    criticalMaintenance: [
      { equipment: 'Servidor Central de Telemetría', status: 'Óptimo', date: 'Al día' },
      { equipment: 'Red de Sensores Ambientales', status: 'Revisión', date: 'Próx. semana' }
    ],
    responsibilities: [
      { task: 'Revisión de Matriz Global', responsible: 'Admin. de Contrato', deadline: 'Fin de mes' }
    ],
    items: [
      { title: 'Red Neuronal', icon: Network, path: '/risk-network', color: 'accent-text', bg: 'bg-[#4db6ac]/10' },
      { title: 'Proyectos', icon: Briefcase, path: '/projects', color: 'text-blue-500', bg: 'bg-blue-500/10' },
      { title: 'AI Hub', icon: Zap, path: '/ai-hub', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Muro Social', icon: Users, path: '/safety-feed', color: 'accent-text', bg: 'bg-[#4db6ac]/10' },
      { title: 'Workspace Sync', icon: Folder, path: '/google-drive', color: 'text-blue-500', bg: 'bg-blue-500/10' },
      { title: 'Arquitectura CQRS', icon: Activity, path: '/cqrs-architecture', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Render Inmutable', icon: Activity, path: '/immutable-render', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'IoT Edge', icon: Activity, path: '/iot-edge', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
    ],
    stats: [
      { label: 'Condiciones Subestándar Abiertas', value: '12', icon: AlertTriangle, trend: '-3 esta semana' },
      { label: 'Equipos Críticos Operativos', value: '98%', icon: Wrench, trend: 'Óptimo' }
    ]
  },
  'operations': {
    title: 'Gestión Operativa',
    icon: Briefcase,
    color: 'from-blue-400 to-blue-600',
    bgColor: 'bg-blue-500',
    textColor: 'text-blue-500',
    description: 'Control de áreas de trabajo, estado de maquinaria y coordinación de tareas en terreno.',
    keywords: ['operación', 'terreno', 'maquinaria', 'condición', 'área'],
    getIndustryContext: (industry: string) => `Para ${industry || 'su sector'}, mantener las áreas de trabajo despejadas y la maquinaria calibrada asegura la continuidad y minimiza escenarios inseguros.`,
    frequentRisks: ['Superficies de trabajo irregulares', 'Iluminación deficiente en turno noche', 'Falta de segregación de áreas'],
    criticalMaintenance: [
      { equipment: 'Grúa Horquilla #04', status: 'Pendiente', date: 'Hoy' },
      { equipment: 'Generador Principal', status: 'Programado', date: 'En 3 días' }
    ],
    responsibilities: [
      { task: 'Inspección de pre-uso maquinaria', responsible: 'Supervisores de Turno', deadline: 'Diario 08:00' },
      { task: 'Validación de permisos de trabajo', responsible: 'Jefe de Terreno', deadline: 'Continuo' }
    ],
    items: [
      { title: 'Trabajadores', icon: Users, path: '/workers', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Asistencia', icon: UserCheck, path: '/attendance', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Calendario', icon: Calendar, path: '/calendar', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Telemetría', icon: Activity, path: '/telemetry', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Activos', icon: Wrench, path: '/assets', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Conducción', icon: Car, path: '/safe-driving', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Documentos', icon: Folder, path: '/documents', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Mapa de Sitio', icon: Map, path: '/site-map', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Integración ERP', icon: Activity, path: '/erp-integration', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
    ],
    stats: [
      { label: 'Áreas Inspeccionadas', value: '8/10', icon: Map, trend: 'Faltan 2' },
      { label: 'Mantenciones Atrasadas', value: '1', icon: Wrench, trend: 'Atención req.' }
    ]
  },
  'risks': {
    title: 'Prevención y Riesgos',
    icon: ShieldAlert,
    color: 'from-violet-400 to-violet-600',
    bgColor: 'bg-violet-500',
    textColor: 'text-violet-500',
    description: 'Identificación de escenarios inseguros, gestión de hallazgos físicos y control de EPP en terreno.',
    keywords: ['riesgo', 'peligro', 'incidente', 'hallazgo', 'epp', 'matriz', 'pts', 'condición'],
    getIndustryContext: (industry: string) => `La gestión de riesgos en ${industry || 'su industria'} requiere identificar proactivamente las condiciones subestándar del entorno antes de que interactúen con el personal.`,
    frequentRisks: ['Trabajos en altura sin líneas de vida certificadas', 'Excavaciones sin entibación', 'Cargas suspendidas'],
    criticalMaintenance: [
      { equipment: 'Líneas de vida Eje Norte', status: 'Vencidas', date: 'Ayer' },
      { equipment: 'Arneses Lote A', status: 'Revisión', date: 'Mañana' }
    ],
    responsibilities: [
      { task: 'Levantamiento de Hallazgos', responsible: 'Comité Paritario', deadline: 'Semanal' },
      { task: 'Actualización PTS Izaje', responsible: 'Prevencionista', deadline: 'Viernes' }
    ],
    items: [
      { title: 'Diagnóstico', icon: ClipboardList, path: '/diagnostico', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Riesgos', icon: AlertOctagon, path: '/risks', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Matriz', icon: Grid, path: '/matrix', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Hallazgos', icon: AlertTriangle, path: '/findings', color: 'text-amber-500', bg: 'bg-amber-500/10' },
      { title: 'EPP', icon: Shield, path: '/epp', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'PTS', icon: FileText, path: '/pts', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Controles y Materiales', icon: Wrench, path: '/controls-materials', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Visión AR (WebXR)', icon: Activity, path: '/webxr', color: 'text-indigo-500', bg: 'bg-indigo-500/10' },
      { title: 'Visor AutoCAD', icon: Map, path: '/autocad', color: 'text-blue-500', bg: 'bg-blue-500/10' },
      { title: 'Visor de Planos', icon: Map, path: '/blueprint-viewer', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
    ],
    stats: [
      { label: 'Hallazgos Críticos Abiertos', value: '3', icon: AlertTriangle, trend: 'Acción Inmediata' },
      { label: 'EPP por Renovar', value: '14', icon: Shield, trend: 'Próximos 7 días' }
    ]
  },
  'health': {
    title: 'Salud Ocupacional',
    icon: HeartPulse,
    color: 'from-rose-400 to-rose-600',
    bgColor: 'bg-rose-500',
    textColor: 'text-rose-500',
    description: 'Evaluación de puestos de trabajo, control de agentes ambientales (ruido, polvo) y ergonomía del entorno.',
    keywords: ['salud', 'ergonomía', 'psicosocial', 'higiene', 'puesto', 'ruido', 'polvo'],
    getIndustryContext: (industry: string) => `En ${industry || 'su faena'}, el diseño ergonómico de los puestos y el control de agentes físicos (ruido, sílice) son vitales para evitar enfermedades profesionales.`,
    frequentRisks: ['Exposición a ruido > 85dB', 'Puestos con diseño ergonómico deficiente', 'Ventilación inadecuada en espacios confinados'],
    criticalMaintenance: [
      { equipment: 'Extractores de Polvo Nivel 2', status: 'Falla', date: 'Inmediato' },
      { equipment: 'Sonómetros', status: 'Calibración', date: 'Próx. mes' }
    ],
    responsibilities: [
      { task: 'Evaluación TMERT Puesto A', responsible: 'Ergónomo', deadline: 'Jueves' },
      { task: 'Medición de Sílice', responsible: 'Higienista', deadline: 'Programado' }
    ],
    items: [
      { title: 'Medicina', icon: HeartPulse, path: '/medicine', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Higiene', icon: Droplets, path: '/hygiene', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Ergonomía', icon: UserCheck, path: '/ergonomics', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Psicosocial', icon: Brain, path: '/psychosocial', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Bio-Análisis', icon: Activity, path: '/bio-analysis', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Wearables', icon: Activity, path: '/wearables', color: 'text-rose-400', bg: 'bg-rose-500/10' },
      { title: 'Visor Anatómico', icon: Activity, path: '/human-body', color: 'text-rose-500', bg: 'bg-rose-500/10' },
      { title: 'Zonas DEA', icon: HeartPulse, path: '/dea-zones', color: 'text-rose-500', bg: 'bg-rose-500/10' },
      { title: 'Radiación UV', icon: Activity, path: '/sun-tracker', color: 'text-yellow-500', bg: 'bg-yellow-500/10' },
      { title: 'Contaminación Lumínica', icon: Activity, path: '/light-pollution', color: 'text-amber-500', bg: 'bg-amber-500/10' },
    ],
    stats: [
      { label: 'Puestos Evaluados (Ergonomía)', value: '45/50', icon: UserCheck, trend: '90% Cobertura' },
      { label: 'Agentes Ambientales Fuera de Norma', value: '1', icon: Droplets, trend: 'Ruido Sector B' }
    ]
  },
  'compliance': {
    title: 'Cumplimiento',
    icon: ClipboardCheck,
    color: 'from-amber-400 to-amber-600',
    bgColor: 'bg-amber-500',
    textColor: 'text-amber-500',
    description: 'Control de plazos legales, resoluciones sanitarias y estado de certificaciones de equipos e instalaciones.',
    keywords: ['ley', 'norma', 'decreto', 'auditoría', 'minsal', 'suseso', 'legal', 'plazo'],
    getIndustryContext: (industry: string) => `El control estricto de certificaciones de maquinaria y resoluciones sanitarias protege a su organización en ${industry || 'operaciones'} frente a paralizaciones.`,
    frequentRisks: ['Certificación de grúas vencida', 'Falta de resolución sanitaria de casino', 'Comité Paritario no constituido'],
    criticalMaintenance: [
      { equipment: 'Certificación Ascensores', status: 'Vence pronto', date: 'En 15 días' },
      { equipment: 'Permisos de Calderas', status: 'Al día', date: 'Vigente' }
    ],
    responsibilities: [
      { task: 'Declaración en plataforma SUSESO', responsible: 'Depto. Prevención', deadline: 'Día 15' },
      { task: 'Renovación Resolución Sanitaria', responsible: 'Gerencia', deadline: 'En trámite' }
    ],
    items: [
      { title: 'Normativas', icon: Book, path: '/normatives', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Protocolos MINSAL', icon: ShieldCheck, path: '/minsal-protocols', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Comité Paritario', icon: Users, path: '/comite-paritario', color: 'accent-text', bg: 'bg-[#4db6ac]/10' },
      { title: 'Auditorías', icon: ClipboardList, path: '/audits', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Reportes SUSESO', icon: FileText, path: '/suseso', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Glosario', icon: BookOpen, path: '/glossary', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Audit Trail', icon: ClipboardCheck, path: '/audit-trail', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Seguridad MFA', icon: Shield, path: '/security-shield', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'SSO Config', icon: Shield, path: '/sso-config', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
    ],
    stats: [
      { label: 'Plazos Legales Críticos', value: '2', icon: CalendarClock, trend: 'Vencen este mes' },
      { label: 'Auditorías Pendientes', value: '1', icon: Clock, trend: 'Esta semana' }
    ]
  },
  'emergencies': {
    title: 'Emergencias',
    icon: AlertTriangle,
    color: 'from-red-400 to-red-600',
    bgColor: 'bg-red-500',
    textColor: 'text-red-500',
    description: 'Estado de rutas de evacuación, mantención de extintores y sistemas de extinción de incendios.',
    keywords: ['emergencia', 'evacuación', 'sismo', 'incendio', 'rescate', 'extintor', 'ruta'],
    getIndustryContext: (industry: string) => `En ${industry || 'su instalación'}, mantener las vías de evacuación despejadas y los sistemas contra incendio operativos es la diferencia entre un incidente y una catástrofe.`,
    frequentRisks: ['Rutas de evacuación obstruidas por material', 'Extintores despresurizados', 'Luces de emergencia sin batería'],
    criticalMaintenance: [
      { equipment: 'Red Húmeda Sector Sur', status: 'Falla de presión', date: 'Inmediato' },
      { equipment: 'Extintores P2 y P3', status: 'Recarga', date: 'Esta semana' }
    ],
    responsibilities: [
      { task: 'Prueba de Alarmas', responsible: 'Mantenimiento', deadline: 'Viernes 12:00' },
      { task: 'Inspección de Vías de Escape', responsible: 'Líderes de Emergencia', deadline: 'Diario' }
    ],
    items: [
      { title: 'Emergencia', icon: AlertTriangle, path: '/emergency', color: 'text-rose-500', bg: 'bg-rose-500/10' },
      { title: 'Evacuación', icon: Map, path: '/evacuation', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Rutas Evacuación', icon: Map, path: '/evacuation-routes', color: 'accent-text', bg: 'bg-[#4db6ac]/10' },
      { title: 'Simulador', icon: Zap, path: '/emergency-generator', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Erupción Volcánica', icon: AlertTriangle, path: '/volcanic-eruption', color: 'text-orange-500', bg: 'bg-orange-500/10' },
      { title: 'Mapeo Hazmat', icon: AlertTriangle, path: '/hazmat-map', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Acopio Hazmat', icon: AlertTriangle, path: '/hazmat-storage', color: 'accent-text', bg: 'bg-[#4db6ac]/10' },
      { title: 'Refugios Montaña', icon: Map, path: '/mountain-refuges', color: 'text-blue-500', bg: 'bg-blue-500/10' },
      { title: 'Parques Nacionales', icon: Map, path: '/national-parks', color: 'accent-text', bg: 'bg-[#4db6ac]/10' },
      { title: 'Rutas Climáticas', icon: Map, path: '/climate-routes', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Guía Inhóspita', icon: Map, path: '/inhospitable-guide', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Emergencia Avanzada', icon: AlertTriangle, path: '/emergencia-avanzada', color: 'text-rose-500', bg: 'bg-rose-500/10' },
      { title: 'Emergencia Costera', icon: AlertTriangle, path: '/coastal-emergency', color: 'text-blue-500', bg: 'bg-blue-500/10' },
    ],
    stats: [
      { label: 'Sistemas Contra Incendio', value: '95%', icon: ShieldCheck, trend: 'Operativos' },
      { label: 'Vías Obstruidas Reportadas', value: '0', icon: Map, trend: 'Despejadas' }
    ]
  },
  'training': {
    title: 'Capacitación',
    icon: BookOpen,
    color: 'from-blue-400 to-blue-600',
    bgColor: 'bg-blue-500',
    textColor: 'text-blue-500',
    description: 'Gestión de competencias, inducciones de sitio (ODI) y entrenamiento sobre procedimientos seguros.',
    keywords: ['capacitación', 'entrenamiento', 'curso', 'aprendizaje', 'odi', 'competencia'],
    getIndustryContext: (industry: string) => `Asegurar que el personal conozca los riesgos específicos de ${industry || 'su sector'} mediante la ODI es una obligación legal y la primera barrera preventiva.`,
    frequentRisks: ['Personal operando equipos sin certificación', 'Inducción ODI vencida o incompleta', 'Desconocimiento de PTS'],
    criticalMaintenance: [
      { equipment: 'Simulador VR de Extintores', status: 'Actualización', date: 'Pendiente' },
      { equipment: 'Plataforma E-learning', status: 'Óptimo', date: 'Al día' }
    ],
    responsibilities: [
      { task: 'Inducción Personal Nuevo', responsible: 'Prevencionista', deadline: 'Lunes 08:00' },
      { task: 'Renovación Certificación Altura', responsible: 'RRHH', deadline: 'En curso' }
    ],
    items: [
      { title: 'Capacitaciones', icon: BookOpen, path: '/training', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Currículum Preventivo', icon: BookOpen, path: '/curriculum', color: 'accent-text', bg: 'bg-[#4db6ac]/10' },
      { title: 'Gamificación', icon: Award, path: '/gamification', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Arcade Seguridad', icon: Award, path: '/arcade-games', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
      { title: 'Entrenamiento IA', icon: Zap, path: '/knowledge-ingestion', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
    ],
    stats: [
      { label: 'Brechas de Competencia', value: '12', icon: AlertCircle, trend: 'Personal sin ODI' },
      { label: 'Cursos Programados', value: '3', icon: Calendar, trend: 'Esta semana' }
    ]
  },
  'reports': {
    title: 'Reportes',
    icon: BarChart3,
    color: 'from-[#4db6ac] to-[#2a8a81]',
    bgColor: 'bg-[#4db6ac]',
    textColor: 'accent-text',
    description: 'Análisis de accidentabilidad, seguimiento de cierres de hallazgos y métricas de gestión.',
    keywords: ['reporte', 'estadística', 'indicador', 'kpi', 'frecuencia', 'gravedad', 'cierre'],
    getIndustryContext: (industry: string) => `El análisis de datos permite a la gerencia de ${industry || 'su empresa'} enfocar los recursos en las áreas con mayor concentración de condiciones subestándar.`,
    frequentRisks: ['Retraso en el cierre de acciones correctivas', 'Sub-reporte de incidentes (Near Miss)', 'Falta de investigación de causas raíces'],
    criticalMaintenance: [
      { equipment: 'Generador de Informes Gerenciales', status: 'Automático', date: 'Día 1 de cada mes' }
    ],
    responsibilities: [
      { task: 'Presentación Comité Ejecutivo', responsible: 'Gerente SST', deadline: 'Viernes' },
      { task: 'Cierre de No Conformidades', responsible: 'Jefaturas de Área', deadline: 'Continuo' }
    ],
    items: [
      { title: 'Reportabilidad', icon: BarChart3, path: '/analytics', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Historia', icon: Clock, path: '/history', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
    ],
    stats: [
      { label: 'Acciones Correctivas Atrasadas', value: '5', icon: Clock, trend: 'Requiere gestión' },
      { label: 'Tasa de Cierre de Hallazgos', value: '85%', icon: CheckCircle2, trend: 'Meta: 95%' }
    ]
  },
  // [Hy3-audit 3c4aa66d-73fe-817d-a452-f82c0cf80563] The 4 hubs below complete
  // parity with the 10-group dashboard carousel (`moduleGroups.ts`), including
  // `knowledge` which is the entry point to `/zettelkasten`.
  'knowledge': {
    title: 'Conocimiento',
    icon: BookOpen,
    color: 'from-cyan-400 to-cyan-600',
    bgColor: 'bg-cyan-600',
    textColor: 'text-cyan-500',
    description: 'Biblioteca preventiva, grafo Zettelkasten, charlas diarias y capacitación continua del equipo.',
    keywords: ['conocimiento', 'zettelkasten', 'capacitación', 'glosario', 'charla', 'red neuronal', 'curriculum'],
    getIndustryContext: (industry: string) => `En ${industry || 'su operación'}, conectar lecciones aprendidas, charlas y normativa en el Zettelkasten evita repetir incidentes conocidos.`,
    frequentRisks: ['Lecciones aprendidas no difundidas al turno entrante', 'Personal sin inducción ODI actualizada', 'Procedimientos desactualizados en terreno'],
    criticalMaintenance: [
      { equipment: 'Base Semántica Zettelkasten', status: 'Óptimo', date: 'Al día' },
      { equipment: 'Biblioteca de Afiches y PTS', status: 'Revisión', date: 'Próx. semana' }
    ],
    responsibilities: [
      { task: 'Curaduría de nodos Zettelkasten', responsible: 'Prevencionista', deadline: 'Semanal' },
      { task: 'Registro de charlas diarias de 5 min', responsible: 'Supervisores de Turno', deadline: 'Diario 08:00' }
    ],
    items: [
      { title: 'Capacitaciones', icon: BookOpen, path: '/training', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Gamificación', icon: Award, path: '/gamification', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Glosario', icon: Book, path: '/glossary', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Red Neuronal', icon: Network, path: '/risk-network', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Zettelkasten', icon: Database, path: '/zettelkasten', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Charlas Seg.', icon: MessageSquare, path: '/safety-talks', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Curriculum', icon: ClipboardList, path: '/curriculum', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Procesador Acad.', icon: FileText, path: '/academic-processor', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
      { title: 'Afiches Seg.', icon: Award, path: '/afiches-seguridad', color: 'text-cyan-500', bg: 'bg-cyan-500/10' },
    ],
    stats: [
      { label: 'Charlas Registradas', value: '18', icon: MessageSquare, trend: 'Este mes' },
      { label: 'Cobertura Lectura ODI', value: '92%', icon: BookOpen, trend: 'Al día' }
    ]
  },
  'ai-coach': {
    title: 'IA y Coach',
    icon: Brain,
    color: 'from-violet-400 to-violet-600',
    bgColor: 'bg-violet-600',
    textColor: 'text-violet-500',
    description: 'Asistentes con IA, análisis predictivo, diagnóstico inicial, OCR documental y calculadoras especializadas.',
    keywords: ['ia', 'coach', 'predictivo', 'diagnóstico', 'ocr', 'calculadora', 'gemini'],
    getIndustryContext: (industry: string) => `En ${industry || 'su sector'}, el análisis predictivo y la lectura asistida de documentos reducen la carga administrativa y anticipan desviaciones críticas.`,
    frequentRisks: ['Alertas predictivas sin atención oportuna', 'Documentos críticos sin confirmación de lectura', 'Cálculos técnicos sin validación normativa'],
    criticalMaintenance: [
      { equipment: 'Pipeline de Ingesta de Conocimiento', status: 'Óptimo', date: 'Al día' },
      { equipment: 'Motor OCR Documental', status: 'Revisión', date: 'Próx. semana' }
    ],
    responsibilities: [
      { task: 'Revisión de alertas Guardia Predictiva', responsible: 'Jefe de Prevención', deadline: 'Diario' },
      { task: 'Validación de documentos procesados por OCR', responsible: 'Prevencionista', deadline: 'Semanal' }
    ],
    items: [
      { title: 'AI Hub', icon: Zap, path: '/ai-hub', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Guardia Predict.', icon: Lightbulb, path: '/predictive-guard', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Diagnóstico', icon: Brain, path: '/diagnostico', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Knowledge Ing.', icon: Database, path: '/knowledge-ingestion', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Calculadoras', icon: Grid, path: '/calculators', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'OCR Docs', icon: FileText, path: '/document-ocr', color: 'text-violet-500', bg: 'bg-violet-500/10' },
      { title: 'Leer Docs', icon: FileText, path: '/document-read', color: 'text-violet-500', bg: 'bg-violet-500/10' },
    ],
    stats: [
      { label: 'Alertas Predictivas Atendidas', value: '94%', icon: Lightbulb, trend: 'Óptimo' },
      { label: 'Documentos Indexados', value: '36', icon: FileText, trend: 'Al día' }
    ]
  },
  'innovation': {
    title: 'Innovación',
    icon: Box,
    color: 'from-fuchsia-400 to-fuchsia-600',
    bgColor: 'bg-fuchsia-600',
    textColor: 'text-fuchsia-500',
    description: 'Gemelo Digital 3D/AR, visores de planos y AutoCAD, monitoreo solar, rutas climáticas y entorno extremo.',
    keywords: ['innovación', 'gemelo', 'digital twin', 'ar', 'planos', 'autocad', 'clima', 'solar'],
    getIndustryContext: (industry: string) => `En ${industry || 'faenas complejas'}, la visualización espacial en 3D/AR y el monitoreo climático anticipan interferencias físicas antes de entrar a terreno.`,
    frequentRisks: ['Planos de terreno desactualizados', 'Exposición UV sin control horario', 'Tránsito en rutas con alertas climáticas'],
    criticalMaintenance: [
      { equipment: 'Malla 3D Gemelo Digital', status: 'Óptimo', date: 'Al día' },
      { equipment: 'Capa de Rutas Climáticas', status: 'Revisión', date: 'Próx. semana' }
    ],
    responsibilities: [
      { task: 'Actualización de planos vigentes en visor', responsible: 'Ingeniería / Terreno', deadline: 'Mensual' },
      { task: 'Verificación de condiciones climáticas en ruta', responsible: 'Supervisor de Faena', deadline: 'Diario' }
    ],
    items: [
      { title: 'Digital Twin', icon: Box, path: '/digital-twin', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
      { title: 'Digital Twin AR', icon: Eye, path: '/digital-twin/ar', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
      { title: 'Blueprint Viewer', icon: Layers, path: '/blueprint-viewer', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
      { title: 'AutoCAD', icon: Grid, path: '/autocad', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
      { title: 'Sun Tracker', icon: SunMedium, path: '/sun-tracker', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
      { title: 'Climate Routes', icon: Compass, path: '/climate-routes', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
      { title: 'Inhospitable G.', icon: Map, path: '/inhospitable-guide', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
      { title: 'Light Pollution', icon: Eye, path: '/light-pollution', color: 'text-fuchsia-500', bg: 'bg-fuchsia-500/10' },
    ],
    stats: [
      { label: 'Planos Vigentes', value: '6', icon: Layers, trend: 'Sincronizados' },
      { label: 'Escenas 3D Activas', value: '2', icon: Box, trend: 'Óptimo' }
    ]
  },
  'administration': {
    title: 'Administración',
    icon: SettingsIcon,
    color: 'from-zinc-500 to-zinc-700',
    bgColor: 'bg-zinc-600',
    textColor: 'text-zinc-400',
    description: 'Gobierno de proyectos, seguridad de accesos, integraciones ERP, gestión de cambios (MOC), consistencia y excepciones.',
    keywords: ['administración', 'proyecto', 'seguridad', 'erp', 'cambios', 'moc', 'excepciones', 'consistencia'],
    getIndustryContext: (industry: string) => `En ${industry || 'su organización'}, controlar cambios operacionales, excepciones documentadas e integridad entre módulos asegura trazabilidad ante fiscalizaciones.`,
    frequentRisks: ['Excepciones temporales sin cierre oportuno', 'Cambios operacionales sin confirmación de lectura', 'Inconsistencias entre dotación, EPP y permisos'],
    criticalMaintenance: [
      { equipment: 'Auditor de Consistencia Automático', status: 'Automático', date: 'Al día' },
      { equipment: 'Conector de Integración ERP', status: 'Revisión', date: 'Próx. semana' }
    ],
    responsibilities: [
      { task: 'Revisión de excepciones documentadas activas', responsible: 'Admin. de Contrato', deadline: 'Semanal' },
      { task: 'Auditoría de consistencia inter-módulos', responsible: 'Gerente SST', deadline: 'Mensual' }
    ],
    items: [
      { title: 'Proyectos', icon: Briefcase, path: '/projects', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Security Shield', icon: ShieldCheck, path: '/security-shield', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'ERP Integration', icon: GitBranch, path: '/erp-integration', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Cambios Operac.', icon: Cog, path: '/operational-changes', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Auditoría Consist.', icon: FileCheck, path: '/consistency-audit', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
      { title: 'Excepciones', icon: AlertTriangle, path: '/exceptions', color: 'text-zinc-400', bg: 'bg-zinc-500/10' },
    ],
    stats: [
      { label: 'Excepciones Activas', value: '1', icon: AlertTriangle, trend: 'Con mitigación' },
      { label: 'Consistencia Operacional', value: '96%', icon: CheckCircle2, trend: 'Óptimo' }
    ]
  }
};

export function ModuleHub() {
  const { t } = useTranslation();
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { selectedProject } = useProject();
  const { nodes } = useRiskEngine();
  
  const [aiRecommendations, setAiRecommendations] = useState<any>(null);
  const [loadingAi, setLoadingAi] = useState(false);

  const hub = id ? hubsData[id] : null;

  useEffect(() => {
    if (!hub || !selectedProject) return;

    const fetchRecommendations = async () => {
      setLoadingAi(true);
      try {
        const relatedNodesContext = nodes
          .filter(n => hub.keywords.some((k: string) => 
            (n.tags || []).some(t => String(t || '').toLowerCase().includes(String(k || '').toLowerCase())) || 
            (n.title || '').toLowerCase().includes(String(k || '').toLowerCase())
          ))
          .slice(0, 5)
          .map(n => `${n.title}: ${n.description}`)
          .join('\n');

        const result = await generateModuleRecommendations(
          hub.title,
          selectedProject.industry || 'General',
          relatedNodesContext || 'Sin datos históricos en la Red Neuronal para este módulo.'
        );
        setAiRecommendations(result);
      } catch (error) {
        logger.error("Error fetching AI recommendations:", error);
      } finally {
        setLoadingAi(false);
      }
    };

    fetchRecommendations();
  }, [hub?.title, selectedProject?.id, nodes.length]);

  if (!hub) {
    // [Hy3-audit 3c4aa66d-73fe-8108-a2e3-efdf143ada79 reabierto 2026-08-24]:
    // Antes hacía un Navigate ciego a "/". Un deep-link roto o un cambio
    // de ruta quedaba invisible para el usuario y para telemetry. Ahora
    // mostramos un banner explícito con link de vuelta al home para que
    // sea detectable.
    return (
      <div className="p-6 sm:p-10 max-w-2xl mx-auto">
        <div
          role="alert"
          aria-live="polite"
          data-testid="modulehub-notfound"
          className="rounded-2xl border border-default-token bg-canvas p-6 sm:p-8 shadow-mode"
        >
          <h1 className="text-xl sm:text-2xl font-semibold text-primary-token mb-2">
            Hub no encontrado
          </h1>
          <p className="text-secondary-token mb-4">
            La ruta <code className="px-1 py-0.5 rounded bg-surface">/hub/{id}</code> no
            existe o cambió. Verifica el enlace o vuelve al inicio.
          </p>
          <Link
            to="/"
            className="inline-block px-4 py-2 rounded-xl bg-accent text-on-accent hover:opacity-90 transition-opacity"
          >
            Volver al inicio
          </Link>
        </div>
      </div>
    );
  }

  // Filter Risk nodes based on hub keywords
  const relatedNodes = nodes
    .filter(n => hub.keywords.some((k: string) => 
      (n.tags || []).some(t => String(t || '').toLowerCase().includes(String(k || '').toLowerCase())) || 
      (n.title || '').toLowerCase().includes(String(k || '').toLowerCase())
    ))
    .slice(0, 3);

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-8 min-h-[calc(100vh-4rem)]">
      {/* Header / Hero */}
      <div className="relative overflow-hidden rounded-3xl bg-elevated border border-default-token p-6 sm:p-10 shadow-mode-lg">
        <div className={`absolute top-0 right-0 w-64 h-64 bg-gradient-to-br ${hub.color} opacity-10 blur-3xl rounded-full -translate-y-1/2 translate-x-1/2`} />
        
        <div className="relative z-10 flex flex-col sm:flex-row sm:items-center justify-between gap-6">
          <div className="flex items-start gap-5">
            <button 
              onClick={() => navigate('/')}
              aria-label="Volver al inicio"
              className="mt-1 min-w-[44px] min-h-[44px] w-11 h-11 rounded-xl bg-canvas hover:bg-surface border border-default-token flex items-center justify-center text-secondary-token hover:text-primary-token transition-colors shrink-0"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div>
              <div className="flex items-center gap-3 mb-2">
                <div className={`p-2 rounded-xl ${hub.bgColor} text-white shadow-lg`}>
                  <hub.icon className="w-6 h-6" />
                </div>
                <h1 className="text-2xl sm:text-4xl font-black text-primary-token uppercase tracking-tighter leading-none break-words">
                  {hub.title}
                </h1>
              </div>
              <p className="text-sm text-secondary-token max-w-2xl leading-relaxed mt-4">
                {hub.description}
              </p>
            </div>
          </div>
          
          <div className="flex flex-col items-start sm:items-end gap-1 shrink-0">
            <span className="text-[10px] font-bold text-muted-token uppercase tracking-widest">{t('moduleHub.activeProject', 'Proyecto Activo')}</span>
            <span className={`text-sm font-black ${hub.textColor} uppercase tracking-wider bg-canvas px-3 py-1.5 rounded-lg border border-default-token`}>
              {selectedProject?.name || 'Global'}
            </span>
          </div>
        </div>
      </div>

      {/* Modules Grid - Moved up for better mobile visibility */}
      <div>
        <h2 className="text-xs font-black text-muted-token uppercase tracking-widest mb-4 flex items-center gap-2">
          <Grid className="w-4 h-4" />
          Módulos Disponibles
        </h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-6">
          {hub.items.map((item: any, i: number) => (
            <Link
              key={i}
              to={item.path}
              aria-current={location.pathname === item.path ? 'page' : undefined}
              className="flex flex-col items-center justify-center gap-3 sm:gap-4 p-4 sm:p-6 min-h-[88px] sm:min-h-[96px] rounded-2xl bg-elevated border border-default-token hover:bg-surface hover:border-strong-token focus-visible:ring-2 focus-visible:ring-[--accent-primary] focus-visible:outline-none transition-all hover:-translate-y-1 group relative overflow-hidden"
            >
              <div className={`absolute inset-0 opacity-0 group-hover:opacity-10 transition-opacity duration-500 ${hub.bgColor}`} />
              
              <div className={`w-12 h-12 sm:w-16 sm:h-16 rounded-2xl ${item.bg} flex items-center justify-center ${item.color} group-hover:scale-110 transition-transform duration-300 shadow-inner relative z-10`}>
                <item.icon className="w-6 h-6 sm:w-8 sm:h-8" />
              </div>
              <span className="text-[10px] sm:text-xs font-bold text-secondary-token group-hover:text-primary-token uppercase tracking-widest text-center relative z-10 break-words">
                {item.title}
              </span>
            </Link>
          ))}
        </div>
      </div>

      {/* Panel de Control de Condiciones y Responsabilidades */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-6">
        {/* Riesgos Frecuentes */}
        <div className="bg-surface border border-default-token rounded-2xl p-5 sm:p-6 flex flex-col">
          <h3 className="text-xs font-black text-muted-token uppercase tracking-widest mb-4 flex items-center gap-2">
            <AlertTriangle className="w-4 h-4" />
            Condiciones Subestándar Frecuentes
          </h3>
          <div className="space-y-3 flex-1">
            {hub.frequentRisks?.map((risk: string, idx: number) => (
              <div key={idx} className="flex items-start gap-3 bg-elevated p-3 rounded-xl border border-default-token">
                <div className={`w-1.5 h-1.5 rounded-full mt-2 shrink-0 ${hub.bgColor}`} />
                <span className="text-sm text-secondary-token leading-relaxed">{risk}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Mantenciones y Equipos */}
        <div className="bg-surface border border-default-token rounded-2xl p-5 sm:p-6 flex flex-col">
          <h3 className="text-xs font-black text-muted-token uppercase tracking-widest mb-4 flex items-center gap-2">
            <Wrench className="w-4 h-4" />
            Estado de Equipos Críticos
          </h3>
          <div className="space-y-3 flex-1">
            {hub.criticalMaintenance?.map((maint: any, idx: number) => (
              <div key={idx} className="bg-elevated p-3 rounded-xl border border-default-token flex flex-col gap-2">
                <div className="flex justify-between items-start">
                  <span className="text-sm font-bold text-primary-token">{maint.equipment}</span>
                  <span className={`text-[10px] uppercase tracking-wider px-2 py-0.5 rounded-md font-bold ${
                    maint.status === 'Óptimo' || maint.status === 'Al día' || maint.status === 'Vigente' || maint.status === 'Automático'
                      ? 'bg-teal-500/15 text-teal-700 dark:bg-gold-400/15 dark:text-[#d4af37]'
                      : maint.status === 'Pendiente' || maint.status === 'Vencidas' || maint.status === 'Falla' || maint.status === 'Falla de presión'
                      ? 'bg-red-500/15 text-red-600 dark:text-red-500'
                      : 'bg-amber-500/15 text-amber-600 dark:text-amber-500'
                  }`}>
                    {maint.status}
                  </span>
                </div>
                <div className="flex items-center gap-1 text-xs text-muted-token">
                  <CalendarClock className="w-3 h-3" />
                  {maint.date}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Responsabilidades y Plazos */}
        <div className="bg-surface border border-default-token rounded-2xl p-5 sm:p-6 flex flex-col">
          <h3 className="text-xs font-black text-muted-token uppercase tracking-widest mb-4 flex items-center gap-2">
            <UserCheck className="w-4 h-4" />
            Responsabilidades y Plazos
          </h3>
          <div className="space-y-3 flex-1">
            {hub.responsibilities?.map((resp: any, idx: number) => (
              <div key={idx} className="bg-elevated p-3 rounded-xl border border-default-token flex flex-col gap-2">
                <span className="text-sm text-secondary-token font-medium">{resp.task}</span>
                <div className="flex justify-between items-center mt-1">
                  <div className="flex items-center gap-1.5 text-xs text-muted-token">
                    <Briefcase className="w-3 h-3" />
                    {resp.responsible}
                  </div>
                  <div className={`text-[10px] font-bold uppercase tracking-wider ${hub.textColor}`}>
                    {resp.deadline}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Asistente Profesional (IA) */}
      <div className="bg-surface border border-default-token rounded-2xl p-5 sm:p-6 flex flex-col">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <h3 className="text-xs font-black text-muted-token uppercase tracking-widest flex items-center gap-2">
              <Brain className="w-4 h-4" />
              Asistente Profesional (IA)
            </h3>
            <p className="text-sm text-secondary-token mt-1">
              Recomendaciones basadas en estándares ISO y análisis predictivo.
            </p>
          </div>
          {loadingAi && (
            <div className="flex items-center gap-2 text-xs text-muted-token bg-elevated px-3 py-1.5 rounded-full border border-default-token">
              <Loader2 className="w-3 h-3 animate-spin" />
              Analizando contexto...
            </div>
          )}
        </div>

        {aiRecommendations ? (
          <div className="space-y-6">
            {/* Contexto Industrial & ISO */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="bg-elevated p-4 rounded-xl border border-default-token">
                <div className="flex items-center gap-2 mb-2">
                  <Briefcase className={`w-4 h-4 ${hub.textColor}`} />
                  <h4 className="text-xs font-black text-primary-token uppercase tracking-widest">{t('moduleHub.industryContext', 'Contexto Industrial')}</h4>
                </div>
                <p className="text-sm text-secondary-token leading-relaxed">{aiRecommendations.industryRelation}</p>
              </div>
              <div className="bg-elevated p-4 rounded-xl border border-default-token">
                <div className="flex items-center gap-2 mb-2">
                  <ShieldCheck className={`w-4 h-4 ${hub.textColor}`} />
                  <h4 className="text-xs font-black text-primary-token uppercase tracking-widest">{t('moduleHub.regulatoryReference', 'Referencia Normativa')}</h4>
                </div>
                <p className="text-sm text-secondary-token leading-relaxed">{aiRecommendations.isoReference}</p>
              </div>
            </div>

            {/* Alerta Predictiva */}
            {aiRecommendations.predictiveAlert && (
              <div className="bg-rose-500/10 border border-rose-500/20 p-4 rounded-xl flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-rose-500 shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-xs font-black text-rose-500 uppercase tracking-widest mb-1">{t('moduleHub.predictiveAlert', 'Alerta Predictiva')}</h4>
                  <p className="text-sm text-rose-400/90 leading-relaxed">{aiRecommendations.predictiveAlert}</p>
                </div>
              </div>
            )}

            {/* Recomendaciones Accionables */}
            <div>
              <h4 className="text-xs font-black text-muted-token uppercase tracking-widest mb-3 flex items-center gap-2">
                <Sparkles className="w-4 h-4" />
                Recomendaciones Accionables
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                {aiRecommendations.recommendations?.map((rec: any, idx: number) => (
                  <div key={idx} className="bg-elevated p-4 rounded-xl border border-default-token hover:border-strong-token transition-colors">
                    <h5 className="text-sm font-bold text-primary-token mb-2">{rec.title}</h5>
                    <p className="text-xs text-secondary-token leading-relaxed">{rec.description}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : !loadingAi ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center p-8 bg-elevated rounded-xl border border-default-token border-dashed">
            <Brain className="w-8 h-8 text-muted-token mb-3" />
            <p className="text-sm text-secondary-token">{t('moduleHub.assistantReady', 'El asistente está listo para analizar.')}</p>
            <p className="text-xs text-zinc-500 mt-1">{t('moduleHub.assistantHint', 'Selecciona un proyecto para obtener recomendaciones personalizadas.')}</p>
          </div>
        ) : null}
      </div>

      {/* Inteligencia Preventiva (Red Neuronal) */}
      <div className="bg-surface border border-default-token rounded-2xl p-5 sm:p-6 flex flex-col">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <h3 className="text-xs font-black text-muted-token uppercase tracking-widest flex items-center gap-2">
              <Lightbulb className="w-4 h-4" />
              Inteligencia Preventiva (Red Neuronal)
            </h3>
            <p className="text-sm text-secondary-token mt-1">
              {hub.getIndustryContext(selectedProject?.industry || '')}
            </p>
          </div>
        </div>
        
        {relatedNodes.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {relatedNodes.map(node => (
              <div key={node.id} className="bg-elevated p-4 rounded-xl border border-default-token hover:border-strong-token transition-colors">
                <h4 className="text-sm font-bold text-primary-token mb-1">{node.title}</h4>
                <p className="text-xs text-secondary-token line-clamp-2">{node.description}</p>
                <div className="flex flex-wrap gap-1 mt-3">
                  {node.tags.slice(0, 3).map(tag => (
                    <span key={tag} className="text-[10px] px-2 py-0.5 rounded-full bg-canvas border border-default-token text-secondary-token">
                      {tag}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-center p-8 bg-elevated rounded-xl border border-default-token border-dashed">
            <Network className="w-8 h-8 text-muted-token mb-3" />
            <p className="text-sm text-secondary-token">El Guardián está analizando las condiciones del entorno.</p>
            <p className="text-xs text-zinc-500 mt-1">No hay nodos en la Red Neuronal relacionados aún.</p>
          </div>
        )}
      </div>

      {/* Quick Stats Widgets */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6">
        {hub.stats.map((stat: any, idx: number) => (
          <div key={idx} className="bg-surface border border-default-token rounded-2xl p-5 flex items-center justify-between group hover:bg-elevated transition-colors">
            <div className="flex items-center gap-4">
              <div className={`w-12 h-12 rounded-xl bg-canvas border border-default-token flex items-center justify-center ${hub.textColor} group-hover:scale-110 transition-transform`}>
                <stat.icon className="w-6 h-6" />
              </div>
              <div>
                <p className="text-[10px] font-bold text-muted-token uppercase tracking-widest mb-1">{stat.label}</p>
                <p className="text-2xl font-black text-primary-token leading-none">{stat.value}</p>
              </div>
            </div>
            <div className={`text-[10px] font-bold uppercase tracking-widest px-2.5 py-1 rounded-md bg-canvas border border-default-token ${hub.textColor}`}>
              {stat.trend}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
