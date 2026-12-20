// Praeventio Guard — P42-03 project-scoped inspection observation photo upload.
//
// Uploads the captured image Blob to Firebase Storage under
// `projects/{projectId}/inspections/{inspectionId}/observations/{observationId}.{ext}`
// (permitted by `storage.rules:103-116` for project members with `image/*`
// content types). Follows the `uploadBytes` pattern from
// `src/services/workers/onboardingUpload.ts:57`.

import { ref, storage, uploadBytes } from '../firebase';

export const MAX_INSPECTION_PHOTO_BYTES = 10 * 1024 * 1024; // 10 MiB

export type InspectionPhotoUploadErrorCode =
  | 'invalid_content_type'
  | 'file_too_large'
  | 'empty_file'
  | 'upload_failed';

export class InspectionPhotoUploadError extends Error {
  readonly code: InspectionPhotoUploadErrorCode;

  constructor(code: InspectionPhotoUploadErrorCode, message: string) {
    super(message);
    this.name = 'InspectionPhotoUploadError';
    this.code = code;
  }
}

export interface UploadInspectionPhotoInput {
  projectId: string;
  inspectionId: string;
  observationId: string;
  blob: Blob;
}

export interface UploadedInspectionPhoto {
  path: string;
  size: number;
  contentType: string;
}

function resolveImageExtension(contentType: string): 'jpg' | 'png' | 'webp' {
  const normalized = contentType.toLowerCase().split(';')[0]?.trim() ?? '';
  if (normalized === 'image/png') return 'png';
  if (normalized === 'image/webp') return 'webp';
  return 'jpg';
}

export function buildInspectionPhotoPath(params: {
  projectId: string;
  inspectionId: string;
  observationId: string;
  contentType: string;
}): string {
  const ext = resolveImageExtension(params.contentType);
  return `projects/${params.projectId}/inspections/${params.inspectionId}/observations/${params.observationId}.${ext}`;
}

export async function uploadInspectionPhoto(
  input: UploadInspectionPhotoInput,
): Promise<UploadedInspectionPhoto> {
  const { projectId, inspectionId, observationId, blob } = input;
  const contentType = (blob.type || '').trim();

  if (!contentType.toLowerCase().startsWith('image/')) {
    throw new InspectionPhotoUploadError(
      'invalid_content_type',
      'Solo se permiten archivos de imagen para evidencia de inspección.',
    );
  }

  if (blob.size <= 0) {
    throw new InspectionPhotoUploadError(
      'empty_file',
      'La imagen capturada está vacía. Vuelve a tomar la foto.',
    );
  }

  if (blob.size > MAX_INSPECTION_PHOTO_BYTES) {
    throw new InspectionPhotoUploadError(
      'file_too_large',
      'La foto supera el límite permitido de 10 MB.',
    );
  }

  const path = buildInspectionPhotoPath({
    projectId,
    inspectionId,
    observationId,
    contentType,
  });

  try {
    await uploadBytes(ref(storage, path), blob, { contentType });
    return {
      path,
      size: blob.size,
      contentType,
    };
  } catch (err) {
    if (err instanceof InspectionPhotoUploadError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new InspectionPhotoUploadError('upload_failed', msg);
  }
}
