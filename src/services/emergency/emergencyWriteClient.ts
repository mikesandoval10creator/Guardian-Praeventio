// Praeventio Guard — OLA 0 · V6 (audited emergency writes).
//
// Client wrappers for project emergency mutations that previously wrote
// directly from the browser to Firestore without server-side audit_logs.
// Every endpoint enforces verifyAuth, rejectAgentHeaderOnEmergency,
// rejectAgentIdentityOnEmergency, assertProjectMember, Zod validation and
// auditServerEvent.

import { apiAuthHeader } from '../../lib/apiAuth';

export interface EmergencyMessageInput {
  projectId: string;
  type: 'seismic_auto' | 'broadcast' | 'status';
  magnitude?: number;
  place?: string;
  source?: string;
  text?: string;
}

export interface EmergencyChatMessageInput {
  projectId: string;
  text: string;
  sender: string;
  senderRole: string;
}

export interface EmergencyWorkerSafetyInput {
  projectId: string;
  workerId: string;
  status: 'safe' | 'danger';
  activationEventId?: string;
}

export interface EmergencyPlanInput {
  projectId: string;
  title: string;
  content: string;
  status?: 'active' | 'draft' | 'archived';
}

export interface EmergencyProtocolDocumentInput {
  name: string;
  category: string;
  status: string;
  uploadDate: string;
  uploadedBy: string;
  content: unknown;
  storagePath: string;
  isGenerated?: boolean;
}

export interface EmergencyProtocolInput {
  projectId: string;
  title: string;
  category?: string;
  lastReview: string;
  status?: 'active' | 'draft' | 'archived';
  documentId?: string;
  document?: EmergencyProtocolDocumentInput;
}

export type EmergencyBrigadeRoleKey = 'jefe' | 'incendio' | 'evacuacion' | 'auxilios';

export interface EmergencyBrigadeAssignmentInput {
  projectId: string;
  roleKey: EmergencyBrigadeRoleKey;
  responsable: string;
}

async function postEmergencyEndpoint<TResponse>(
  path: string,
  payload: Record<string, unknown>,
): Promise<TResponse> {
  const authHeader = await apiAuthHeader();
  if (!authHeader) {
    throw new Error('auth_required');
  }

  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `http_${res.status}`);
  }

  return (await res.json()) as TResponse;
}

export function postEmergencyMessage(
  input: EmergencyMessageInput,
): Promise<{ id: string; audited: boolean }> {
  return postEmergencyEndpoint<{ id: string; audited: boolean }>(
    '/api/emergency/messages',
    input as unknown as Record<string, unknown>,
  );
}

export function postEmergencyChatMessage(
  input: EmergencyChatMessageInput,
): Promise<{ id: string; audited: boolean }> {
  return postEmergencyEndpoint<{ id: string; audited: boolean }>(
    '/api/emergency/chat',
    input as unknown as Record<string, unknown>,
  );
}

export function postEmergencyWorkerSafety(
  input: EmergencyWorkerSafetyInput,
): Promise<{ workerId: string; status: 'safe' | 'danger'; audited: boolean }> {
  return postEmergencyEndpoint<{
    workerId: string;
    status: 'safe' | 'danger';
    audited: boolean;
  }>(
    '/api/emergency/safety',
    input as unknown as Record<string, unknown>,
  );
}

export function postEmergencyPlan(
  input: EmergencyPlanInput,
): Promise<{ id: string; audited: boolean }> {
  return postEmergencyEndpoint<{ id: string; audited: boolean }>(
    '/api/emergency/plans',
    input as unknown as Record<string, unknown>,
  );
}

export function postEmergencyProtocol(
  input: EmergencyProtocolInput,
): Promise<{ id: string; documentId: string | null; audited: boolean }> {
  return postEmergencyEndpoint<{
    id: string;
    documentId: string | null;
    audited: boolean;
  }>(
    '/api/emergency/protocols',
    input as unknown as Record<string, unknown>,
  );
}

export function postEmergencyBrigadeAssignment(
  input: EmergencyBrigadeAssignmentInput,
): Promise<{
  roleKey: EmergencyBrigadeRoleKey;
  responsable: string;
  audited: boolean;
}> {
  return postEmergencyEndpoint<{
    roleKey: EmergencyBrigadeRoleKey;
    responsable: string;
    audited: boolean;
  }>(
    '/api/emergency/brigade-assignments',
    input as unknown as Record<string, unknown>,
  );
}
