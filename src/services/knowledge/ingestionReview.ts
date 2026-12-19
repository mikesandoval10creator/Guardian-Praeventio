// Praeventio Guard — P190-01 Knowledge Ingestion review, DTO validation & provenance.
//
// Prevents unreviewed AI-extracted normative nodes from entering RiskEngine
// calculations or RAG before explicit human curation by an authorized role.

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { RiskNode } from '../../types';

export const INGESTION_PROMPT_VERSION = 'p190-v1';
export const MAX_DRAFT_TITLE_LEN = 140;
export const MIN_DRAFT_TITLE_LEN = 3;
export const MAX_DRAFT_CONTENT_LEN = 4000;
export const MIN_DRAFT_CONTENT_LEN = 10;
export const MAX_DRAFT_TAGS = 12;
export const MAX_DRAFT_TAG_LEN = 40;
export const MAX_EXCERPT_LEN = 240;

const CURATOR_ROLES = new Set([
  'supervisor',
  'prevencionista',
  'gerente',
  'admin',
  'curator',
]);

// Matches common prompt-injection / HTML script payloads inside extracted fields.
const UNSAFE_PAYLOAD_RE =
  /<\s*script\b|javascript:|ignore\s+(all\s+)?previous\s+instructions|system\s*prompt|override\s+rules/i;

export interface IngestedNodeProvenance {
  sourceName: string;
  sourceHash: string;
  sourceExcerpt: string;
  promptVersion: string;
}

export interface IngestedNodeDraft {
  draftId: string;
  title: string;
  content: string;
  tags: string[];
  provenance: IngestedNodeProvenance;
  status: 'draft' | 'approved' | 'rejected';
}

export function computeSourceHash(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text)));
}

/**
 * Treats user/document text as untrusted data: strips ASCII control chars
 * (preserving newlines/tabs) and neutralizes XML-like delimiter tags that
 * could break out of <DOCUMENT_DATA>.
 */
export function sanitizeUntrustedDocumentText(raw: string): {
  sanitizedText: string;
  sourceHash: string;
  sourceExcerpt: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  // Strip control characters except \n and \t.
  let cleaned = '';
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code === 9 || code === 10 || (code >= 32 && code !== 127)) {
      cleaned += normalized[i];
    }
  }
  const sanitizedText = cleaned
    .replace(/<\/?\s*DOCUMENT_DATA\s*>/gi, '[DOCUMENT_DATA]')
    .trim();
  const sourceHash = computeSourceHash(sanitizedText);
  const sourceExcerpt =
    sanitizedText.length > MAX_EXCERPT_LEN
      ? `${sanitizedText.slice(0, MAX_EXCERPT_LEN).trim()}…`
      : sanitizedText;
  return { sanitizedText, sourceHash, sourceExcerpt };
}

export function validateIngestedNodeDto(
  raw: unknown,
  provenance: IngestedNodeProvenance,
  index = 0,
): IngestedNodeDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawTitle = typeof obj.title === 'string' ? obj.title.trim() : '';
  const rawContent =
    typeof obj.content === 'string'
      ? obj.content.trim()
      : typeof obj.description === 'string'
        ? obj.description.trim()
        : '';

  if (
    rawTitle.length < MIN_DRAFT_TITLE_LEN ||
    rawTitle.length > MAX_DRAFT_TITLE_LEN
  ) {
    return null;
  }
  if (
    rawContent.length < MIN_DRAFT_CONTENT_LEN ||
    rawContent.length > MAX_DRAFT_CONTENT_LEN
  ) {
    return null;
  }
  if (UNSAFE_PAYLOAD_RE.test(rawTitle) || UNSAFE_PAYLOAD_RE.test(rawContent)) {
    return null;
  }

  const rawTags = Array.isArray(obj.tags) ? obj.tags : [];
  const tags = rawTags
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim())
    .filter(
      (tag) =>
        tag.length >= 1 &&
        tag.length <= MAX_DRAFT_TAG_LEN &&
        !UNSAFE_PAYLOAD_RE.test(tag),
    )
    .slice(0, MAX_DRAFT_TAGS);

  return {
    draftId: `draft-${provenance.sourceHash.slice(0, 8)}-${index}`,
    title: rawTitle,
    content: rawContent,
    tags: Array.from(new Set(tags)),
    provenance,
    status: 'draft',
  };
}

export function canPromoteNormativeNode(
  userRole?: string | null,
  isAdmin?: boolean,
): boolean {
  if (isAdmin === true) return true;
  if (!userRole) return false;
  return CURATOR_ROLES.has(userRole.toLowerCase());
}

/**
 * Unapproved AI-ingested drafts must NEVER enter risk calculations or RAG.
 */
export function isNodeActiveForCalculations(node: RiskNode): boolean {
  const meta = node.metadata as Record<string, unknown> | undefined;
  if (!meta) return true;
  if (meta.reviewStatus === 'draft' || meta.reviewStatus === 'rejected') {
    return false;
  }
  if (
    meta.source === 'manual-ingestion' &&
    meta.scope === 'global-pending-publication' &&
    !meta.approvedBy
  ) {
    return false;
  }
  return true;
}
