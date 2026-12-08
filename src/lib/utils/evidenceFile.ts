export type EvidenceFileType = "pdf" | "image";

export interface EvidenceFileMeta {
  imageUrl?: string | null;
  fileType?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|heic|heif|svg)(\?|$)/i;
const PDF_EXTENSION = /\.pdf(\?|$)/i;

/**
 * Validates whether a selected File is a supported payment evidence (image or PDF).
 */
export function isSupportedEvidenceFile(file: File): boolean {
  if (file.type === "application/pdf" || file.type.startsWith("image/")) {
    return true;
  }
  return PDF_EXTENSION.test(file.name) || IMAGE_EXTENSIONS.test(file.name);
}

function isFileObject(value: unknown): value is File {
  return typeof File !== "undefined" && value instanceof File;
}

/**
 * Determines whether a File, URL, or Firestore evidence record represents a PDF document.
 */
export function isPdfEvidence(
  source?: EvidenceFileMeta | File | string | null
): boolean {
  if (!source) return false;

  if (isFileObject(source)) {
    return source.type === "application/pdf" || PDF_EXTENSION.test(source.name);
  }

  if (typeof source === "string") {
    return PDF_EXTENSION.test(source);
  }

  if (source.fileType === "pdf" || source.mimeType === "application/pdf") {
    return true;
  }

  if (source.fileName && PDF_EXTENSION.test(source.fileName)) {
    return true;
  }

  if (source.imageUrl && PDF_EXTENSION.test(source.imageUrl)) {
    return true;
  }

  return false;
}

export function getEvidenceFileType(file: File): EvidenceFileType {
  return isPdfEvidence(file) ? "pdf" : "image";
}

export function getEvidenceMimeType(file: File): string {
  if (file.type) return file.type;
  return isPdfEvidence(file) ? "application/pdf" : "image/jpeg";
}
