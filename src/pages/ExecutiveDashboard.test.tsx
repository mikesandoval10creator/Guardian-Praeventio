// @vitest-environment jsdom
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeType, type RiskNode } from '../types';
import {
  ExecutiveDashboard,
  WORKFLOW_COMPLIANCE_SIGNALS,
  summarizeWorkflowComplianceSignals,
} from './ExecutiveDashboard';

const H = vi.hoisted(() => ({
  navigate: vi.fn(),
  nodes: [] as RiskNode[],
  projects: [] as Array<{ id: string; name: string; workersCount?: number; updatedAt?: string }>,
  canAccessExecutiveDashboard: true,
  plan: 'oro',
  html2canvas: vi.fn(),
  pdfSave: vi.fn(),
  pdfAddImage: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | Record<string, unknown>) =>
      typeof fallback === 'string' ? fallback : _key,
  }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => H.navigate,
}));

vi.mock('framer-motion', async () => {
  const ReactMod = await import('react');
  const motion = new Proxy(
    {},
    {
      get: (_target, tag: string) => ReactMod.forwardRef(
        ({ children, ...props }: React.HTMLAttributes<HTMLElement> & Record<string, unknown>, ref) => {
          const {
            initial: _initial,
            animate: _animate,
            exit: _exit,
            transition: _transition,
            whileHover: _whileHover,
            whileTap: _whileTap,
            ...domProps
          } = props;
          return ReactMod.createElement(tag, { ...domProps, ref }, children);
        },
      ),
    },
  );
  return { motion };
});

vi.mock('recharts', () => {
  const Stub = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    BarChart: Stub,
    Bar: Stub,
    XAxis: Stub,
    YAxis: Stub,
    CartesianGrid: Stub,
    Tooltip: Stub,
    ResponsiveContainer: Stub,
    LineChart: Stub,
    Line: Stub,
    PieChart: Stub,
    Pie: Stub,
    Cell: Stub,
    Radar: Stub,
    RadarChart: Stub,
    PolarGrid: Stub,
    PolarAngleAxis: Stub,
    PolarRadiusAxis: Stub,
    Legend: Stub,
  };
});

vi.mock('../contexts/UniversalKnowledgeContext', () => ({
  useUniversalKnowledge: () => ({ nodes: H.nodes, loading: false }),
}));

vi.mock('../contexts/ProjectContext', () => ({
  useProject: () => ({ projects: H.projects }),
}));

vi.mock('../contexts/SubscriptionContext', () => ({
  useSubscription: () => ({
    canAccessExecutiveDashboard: H.canAccessExecutiveDashboard,
    plan: H.plan,
  }),
}));

vi.mock('../hooks/useOnlineStatus', () => ({
  useOnlineStatus: () => true,
}));

vi.mock('../services/geminiService', () => ({
  generateExecutiveSummary: vi.fn().mockResolvedValue('Resumen ejecutivo de prueba'),
}));

vi.mock('../utils/pwa-offline', () => ({
  cacheAIResponse: vi.fn().mockResolvedValue(undefined),
  getCachedAIResponse: vi.fn().mockResolvedValue(null),
}));

vi.mock('html2canvas', () => ({
  default: H.html2canvas,
}));

vi.mock('jspdf', () => ({
  jsPDF: function MockJsPDF(this: {
    internal: { pageSize: { getWidth: () => number } };
    addImage: typeof H.pdfAddImage;
    save: typeof H.pdfSave;
  }) {
    this.internal = { pageSize: { getWidth: () => 210 } };
    this.addImage = H.pdfAddImage;
    this.save = H.pdfSave;
  },
}));

function makeNode(overrides: Partial<RiskNode> & Pick<RiskNode, 'id' | 'type' | 'title'>): RiskNode {
  return {
    description: '',
    tags: [],
    metadata: {},
    connections: [],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  H.nodes = [];
  H.projects = [
    { id: 'p1', name: 'Faena Norte' },
    { id: 'p2', name: 'Faena Sur', workersCount: 0 },
    { id: 'p3', name: 'Faena Centro', workersCount: 0 },
  ];
  H.canAccessExecutiveDashboard = true;
  H.plan = 'oro';
  H.html2canvas.mockResolvedValue({
    width: 1000,
    height: 1400,
    toDataURL: () => 'data:image/png;base64,abc',
  });
});

describe('summarizeWorkflowComplianceSignals', () => {
  it('counts all 10 canonical workflow-compliance IDs and tracks latest timestamp', () => {
    const nodes: RiskNode[] = WORKFLOW_COMPLIANCE_SIGNALS.map((signal, idx) =>
      makeNode({
        id: `n-${idx}`,
        type: NodeType.REPORT,
        title: signal.label,
        metadata: idx % 2 === 0
          ? { canonicalKind: signal.id }
          : { sourceType: signal.id },
        updatedAt: `2026-12-${String(10 + idx).padStart(2, '0')}T00:00:00.000Z`,
      }),
    );
    nodes.push(
      makeNode({
        id: 'n-extra',
        type: NodeType.AUDIT,
        title: 'Segunda cadena',
        metadata: { canonicalKind: 'audit-chain-verified' },
        updatedAt: '2026-12-29T05:00:00.000Z',
      }),
      makeNode({
        id: 'n-unknown',
        type: NodeType.AUDIT,
        title: 'Otro tipo',
        metadata: { canonicalKind: 'not-in-workflow-compliance' },
      }),
    );

    const summary = summarizeWorkflowComplianceSignals(nodes);
    expect(summary.activeCategories).toBe(10);
    expect(summary.totalCount).toBe(11);
    const chain = summary.items.find((item) => item.id === 'audit-chain-verified');
    expect(chain).toMatchObject({
      count: 2,
      latestAt: '2026-12-29T05:00:00.000Z',
    });
  });
});

describe('<ExecutiveDashboard />', () => {
  it('renders UpgradeBlock when plan lacks access and navigates to /pricing', () => {
    H.canAccessExecutiveDashboard = false;
    render(<ExecutiveDashboard />);
    expect(screen.getByText('Dashboard Ejecutivo')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Ver Planes'));
    expect(H.navigate).toHaveBeenCalledWith('/pricing');
  });

  it('shows "—" instead of fabricating projects.length when no project reports workersCount', () => {
    render(<ExecutiveDashboard />);
    expect(screen.getByTestId('kpi-projects-value')).toHaveTextContent('3');
    expect(screen.getByTestId('kpi-workers-value')).toHaveTextContent('—');
  });

  it('shows real sum of workersCount when reported across projects', () => {
    H.projects = [
      { id: 'p1', name: 'Faena Norte', workersCount: 12 },
      { id: 'p2', name: 'Faena Sur', workersCount: 8 },
    ];
    render(<ExecutiveDashboard />);
    expect(screen.getByTestId('kpi-workers-value')).toHaveTextContent('20');
  });

  it('renders the 10 ZK workflow-compliance signals and navigates to /risk-network', () => {
    H.nodes = [
      makeNode({
        id: 'w1',
        type: NodeType.REPORT,
        title: 'Semáforo',
        metadata: { canonicalKind: 'compliance-category-status' },
      }),
      makeNode({
        id: 'w2',
        type: NodeType.AUDIT,
        title: 'Revisión anual',
        metadata: { sourceType: 'annual-sgi-review' },
      }),
    ];

    render(<ExecutiveDashboard />);
    const panel = screen.getByTestId('executive-zk-signals');
    expect(panel).toHaveTextContent('2/10 activas · 2 nodos');
    for (const signal of WORKFLOW_COMPLIANCE_SIGNALS) {
      expect(screen.getByTestId(`zk-signal-${signal.id}`)).toHaveTextContent(signal.label);
    }
    expect(screen.getByTestId('zk-signal-compliance-category-status')).toHaveTextContent('1');
    expect(screen.getByTestId('zk-signal-annual-sgi-review')).toHaveTextContent('1');

    fireEvent.click(screen.getByText('Explorar grafo'));
    expect(H.navigate).toHaveBeenCalledWith('/risk-network');
  });

  it('loads html2canvas and jsPDF lazily only when Exportar PDF is clicked', async () => {
    render(<ExecutiveDashboard />);
    expect(H.html2canvas).not.toHaveBeenCalled();
    expect(H.pdfSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Exportar PDF'));
    await waitFor(() => {
      expect(H.html2canvas).toHaveBeenCalledTimes(1);
      expect(H.pdfAddImage).toHaveBeenCalledTimes(1);
      expect(H.pdfSave).toHaveBeenCalledTimes(1);
    });
  });
});
