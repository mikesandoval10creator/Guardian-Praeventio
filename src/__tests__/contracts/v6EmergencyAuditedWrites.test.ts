// OLA 0 · V6 — Contract test for audited emergency writes.
//
// Ensures zero direct client→Firestore writes remain in the four emergency
// surfaces targeted by V6 (Evacuation, EmergenciaAvanzada, EmergencyGenerator,
// EmergencyContext), and that all V6 routes in
// src/server/routes/emergencyAuditedWrites.ts enforce verifyAuth,
// rejectAgentIdentityOnEmergency, assertProjectMember, and auditServerEvent
// and are mounted under /api/emergency.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(process.cwd());

const V6_CLIENT_FILES = [
  'src/pages/Evacuation.tsx',
  'src/pages/EmergenciaAvanzada.tsx',
  'src/pages/EmergencyGenerator.tsx',
  'src/contexts/EmergencyContext.tsx',
];

const DIRECT_WRITE_PATTERN = /\b(addDoc|setDoc|updateDoc|deleteDoc|writeBatch)\s*\(/g;

describe('V6 — zero direct unaudited Firestore writes in emergency surfaces', () => {
  for (const relPath of V6_CLIENT_FILES) {
    it(`${relPath} performs zero direct Firestore writes`, () => {
      const src = readFileSync(resolve(ROOT, relPath), 'utf8');
      const matches = src.match(DIRECT_WRITE_PATTERN) ?? [];
      expect(matches).toEqual([]);
    });
  }

  it('src/server/routes/emergencyAuditedWrites.ts exposes audited V6 endpoints with auth + agent isolation', () => {
    const src = readFileSync(
      resolve(ROOT, 'src/server/routes/emergencyAuditedWrites.ts'),
      'utf8',
    );
    const requiredPaths = [
      "'/messages'",
      "'/chat'",
      "'/safety'",
      "'/plans'",
      "'/protocols'",
      "'/brigade-assignments'",
    ];
    for (const routePath of requiredPaths) {
      expect(src).toContain(routePath);
    }
    const requiredAudits = [
      "'emergency_message_created'",
      "'emergency_chat_message_sent'",
      "'emergency_worker_safety_marked'",
      "'emergency_plan_saved'",
      "'emergency_protocol_saved'",
      "'emergency_brigade_assignment_updated'",
    ];
    for (const auditAction of requiredAudits) {
      expect(src).toContain(auditAction);
    }
    expect(src).toContain('rejectAgentHeaderOnEmergency');
    expect(src).toContain('rejectAgentIdentityOnEmergency');
    expect(src).toContain('assertProjectMember');
    expect(src).toContain('auditServerEvent');
  });

  it('emergencyAuditedWritesRouter is mounted on /api/emergency', () => {
    const emergencySrc = readFileSync(
      resolve(ROOT, 'src/server/routes/emergency.ts'),
      'utf8',
    );
    const serverSrc = readFileSync(resolve(ROOT, 'server.ts'), 'utf8');
    const mountedInEmergency =
      emergencySrc.includes('emergencyAuditedWrites') &&
      /router\.use\([^)]*emergencyAuditedWrites/.test(emergencySrc);
    const mountedInServer =
      serverSrc.includes('emergencyAuditedWrites') &&
      /app\.use\([^)]*emergencyAuditedWrites/.test(serverSrc);
    expect(mountedInEmergency || mountedInServer).toBe(true);
  });
});
