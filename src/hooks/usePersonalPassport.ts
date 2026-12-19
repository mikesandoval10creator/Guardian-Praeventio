// Praeventio Guard — Client hook & API wrappers for worker-sovereign
// offboarding passports (/api/personal-passports/*).
//
// Ley 19.628: only the authenticated owner can export their passport or
// create/revoke narrowly scoped shares for a recipient in another project.

import { useCallback, useState } from 'react';
import { apiAuthHeaders } from '../lib/apiAuth';
import { humanErrorMessage } from '../lib/humanError';

export const PASSPORT_SHAREABLE_FIELDS = [
  'roles',
  'capabilities',
  'certifications',
  'trainings',
  'shareableAptitudes',
  'taskExperience',
] as const;

export type PassportShareableField = (typeof PASSPORT_SHAREABLE_FIELDS)[number];

export interface CreatePassportShareInput {
  recipientUid: string;
  targetProjectId: string;
  fields: PassportShareableField[];
  ttlHours?: number;
}

export interface CreatePassportShareResult {
  shareId: string;
  expiresAt: number;
  shareUrl: string;
  secret: string;
}

export interface ExportPersonalPassportResult {
  blob: Blob;
  filename: string;
  checksum: string | null;
}

async function authedPassportFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
      ...(await apiAuthHeaders()),
    },
  });
}

async function parseErrorCode(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return typeof body.error === 'string' && body.error.length > 0 ? body.error : `http_${res.status}`;
}

/** Downloads the owner's signed immutable passport JSON from GET /api/personal-passports/:passportId/export. */
export async function exportPersonalPassport(
  passportId: string,
): Promise<ExportPersonalPassportResult> {
  const id = passportId.trim();
  if (!id) throw new Error('invalid_project');

  const res = await authedPassportFetch(`/api/personal-passports/${encodeURIComponent(id)}/export`, {
    method: 'GET',
  });
  if (!res.ok) {
    throw new Error(await parseErrorCode(res));
  }
  const blob = await res.blob();
  const checksum = res.headers.get('X-Passport-Checksum');
  return {
    blob,
    filename: `praeventio-passport-${id}.json`,
    checksum,
  };
}

/** Creates a scoped, time-limited share via POST /api/personal-passports/:passportId/shares. */
export async function createPassportShare(
  passportId: string,
  input: CreatePassportShareInput,
): Promise<CreatePassportShareResult> {
  const id = passportId.trim();
  if (!id) throw new Error('invalid_project');

  const res = await authedPassportFetch(
    `/api/personal-passports/${encodeURIComponent(id)}/shares`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    throw new Error(await parseErrorCode(res));
  }
  return (await res.json()) as CreatePassportShareResult;
}

/** Revokes an active share via POST /api/personal-passports/:passportId/shares/:shareId/revoke. */
export async function revokePassportShare(
  passportId: string,
  shareId: string,
): Promise<{ success: boolean }> {
  const pid = passportId.trim();
  const sid = shareId.trim();
  if (!pid || !sid) throw new Error('invalid_payload');

  const res = await authedPassportFetch(
    `/api/personal-passports/${encodeURIComponent(pid)}/shares/${encodeURIComponent(sid)}/revoke`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
  if (!res.ok) {
    throw new Error(await parseErrorCode(res));
  }
  return (await res.json()) as { success: boolean };
}

export interface TrackedPassportShare extends CreatePassportShareResult {
  passportId: string;
  recipientUid: string;
  targetProjectId: string;
  fields: PassportShareableField[];
  revokedAt: number | null;
}

/** Stateful React hook coordinating passport export + scoped share creation & revocation. */
export function usePersonalPassport() {
  const [shares, setShares] = useState<TrackedPassportShare[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createShare = useCallback(
    async (
      passportId: string,
      input: CreatePassportShareInput,
    ): Promise<TrackedPassportShare | null> => {
      setBusy(true);
      setError(null);
      try {
        const result = await createPassportShare(passportId, input);
        const tracked: TrackedPassportShare = {
          ...result,
          passportId: passportId.trim(),
          recipientUid: input.recipientUid.trim(),
          targetProjectId: input.targetProjectId.trim(),
          fields: [...input.fields],
          revokedAt: null,
        };
        setShares((prev) => [tracked, ...prev]);
        return tracked;
      } catch (err) {
        setError(humanErrorMessage(err instanceof Error ? err.message : 'internal_error'));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const revokeShare = useCallback(async (passportId: string, shareId: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await revokePassportShare(passportId, shareId);
      const now = Date.now();
      setShares((prev) =>
        prev.map((s) => (s.shareId === shareId ? { ...s, revokedAt: s.revokedAt ?? now } : s)),
      );
      return true;
    } catch (err) {
      setError(humanErrorMessage(err instanceof Error ? err.message : 'internal_error'));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const exportPassport = useCallback(
    async (passportId: string): Promise<ExportPersonalPassportResult | null> => {
      setBusy(true);
      setError(null);
      try {
        return await exportPersonalPassport(passportId);
      } catch (err) {
        setError(humanErrorMessage(err instanceof Error ? err.message : 'internal_error'));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const clearError = useCallback(() => setError(null), []);

  return {
    shares,
    busy,
    error,
    clearError,
    createShare,
    revokeShare,
    exportPassport,
  };
}
