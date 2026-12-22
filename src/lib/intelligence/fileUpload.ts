import crypto from "node:crypto";
import net from "node:net";

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15 MB
const DOWNLOAD_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;

export interface EvidenceBucketFileLike {
  name: string;
  save: (data: Buffer, options?: Record<string, unknown>) => Promise<unknown>;
}

export interface EvidenceStorageLike {
  bucket: (name?: string) => {
    name: string;
    file: (path: string) => EvidenceBucketFileLike;
  };
}

export interface McpUploadedFileInput {
  download_url?: string;
  file_id?: string;
  base64?: string;
  mime_type?: string;
  file_name?: string;
}

export interface DetectedEvidenceFormat {
  fileType: "pdf" | "image";
  mimeType: string;
  extension: string;
}

export interface ResolvedUploadedBinary {
  buffer: Buffer;
  detected: DetectedEvidenceFormat;
  cleanFileName: string;
  sha256: string;
  explicitFileId: string;
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map((n) => Number(n));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  } else if (ipVersion === 6) {
    if (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:127.") ||
      host.startsWith("::ffff:10.") ||
      host.startsWith("::ffff:169.254.") ||
      host.startsWith("::ffff:192.168.")
    ) {
      return true;
    }
  }
  return false;
}

export function validateDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("download_url no es una URL válida.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("download_url debe usar HTTPS.");
  }

  if (isPrivateOrBlockedHost(parsed.hostname)) {
    throw new Error("download_url apunta a un host privado o no permitido.");
  }

  return parsed;
}

export function detectEvidenceFormat(buffer: Buffer): DetectedEvidenceFormat {
  if (buffer.length < 4) {
    throw new Error("El archivo descargado está vacío o dañado.");
  }

  // PDF: %PDF- (allow up to 16 bytes leading whitespace)
  const headAscii = buffer.subarray(0, 20).toString("latin1");
  if (headAscii.trimStart().startsWith("%PDF-")) {
    return { fileType: "pdf", mimeType: "application/pdf", extension: ".pdf" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { fileType: "image", mimeType: "image/png", extension: ".png" };
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { fileType: "image", mimeType: "image/jpeg", extension: ".jpg" };
  }

  // GIF: GIF87a / GIF89a
  if (headAscii.startsWith("GIF87a") || headAscii.startsWith("GIF89a")) {
    return { fileType: "image", mimeType: "image/gif", extension: ".gif" };
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { fileType: "image", mimeType: "image/webp", extension: ".webp" };
  }

  // BMP: BM
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return { fileType: "image", mimeType: "image/bmp", extension: ".bmp" };
  }

  // HEIC / HEIF (ISO BMFF ftyp box)
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buffer.subarray(8, 12).toString("ascii").toLowerCase();
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) {
      return { fileType: "image", mimeType: "image/heic", extension: ".heic" };
    }
  }

  throw new Error(
    "El archivo descargado no corresponde a una imagen válida (JPEG/PNG/WebP/GIF/HEIC) ni a un PDF."
  );
}

export async function downloadFileFromUrl(
  rawUrl: string,
  fetcher: typeof fetch = fetch
): Promise<{ buffer: Buffer; responseContentType?: string }> {
  let currentUrl = validateDownloadUrl(rawUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);

    let resp: Response;
    try {
      resp = await fetcher(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (resp.status >= 300 && resp.status < 400) {
      const locationHeader = resp.headers.get("location");
      if (!locationHeader) {
        throw new Error(`Redirección sin destino al descargar archivo (${resp.status}).`);
      }
      currentUrl = validateDownloadUrl(new URL(locationHeader, currentUrl).toString());
      continue;
    }

    if (!resp.ok) {
      throw new Error(
        `No se pudo descargar el archivo desde el cliente MCP (HTTP ${resp.status}). Pide al usuario reenviar la imagen o PDF.`
      );
    }

    const declaredLength = Number(resp.headers.get("content-length") || "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
      throw new Error("El archivo excede el tamaño máximo permitido de 15 MB.");
    }

    const arrayBuf = await resp.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error("El archivo excede el tamaño máximo permitido de 15 MB.");
    }

    return {
      buffer,
      responseContentType: resp.headers.get("content-type") || undefined,
    };
  }

  throw new Error("Demasiadas redirecciones al descargar el archivo.");
}

export function decodeBase64FilePayload(rawInput: string): Buffer {
  let raw = rawInput.trim();
  const dataUriMatch = raw.match(/^data:[^;]+;base64,([\s\S]+)$/i);
  if (dataUriMatch) {
    raw = dataUriMatch[1];
  }
  const clean = raw.replace(/\s+/g, "");
  if (!clean) {
    throw new Error("El contenido base64 del archivo está vacío.");
  }
  const estimatedBytes = Math.floor((clean.length * 3) / 4);
  if (estimatedBytes > MAX_UPLOAD_BYTES + 4) {
    throw new Error("El archivo excede el tamaño máximo permitido (15 MB).");
  }
  const buffer = Buffer.from(clean, "base64");
  if (buffer.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error("El archivo excede el tamaño máximo permitido (15 MB).");
  }
  return buffer;
}

export function buildSafeUploadedFileName(
  rawFileName: string | undefined,
  detected: DetectedEvidenceFormat,
  defaultBaseName = "comprobante"
): string {
  const baseRaw = (rawFileName || "").trim() || `${defaultBaseName}${detected.extension}`;
  const clean = baseRaw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+|_+$/g, "");
  const fallback = `${defaultBaseName}${detected.extension}`;
  const candidate = clean || fallback;

  if (detected.fileType === "pdf") {
    return /\.pdf$/i.test(candidate) ? candidate : `${candidate}.pdf`;
  }

  if (/\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(candidate)) {
    return candidate;
  }
  return `${candidate}${detected.extension}`;
}

export async function resolveOptionalUploadedBinary(
  input: {
    file?: McpUploadedFileInput;
    fileUrl?: string;
    fileBase64?: string;
    fileName?: string;
    idempotencyKey?: string;
  },
  fetcher: typeof fetch = fetch,
  defaultBaseName = "comprobante"
): Promise<ResolvedUploadedBinary | null> {
  const downloadUrl = (input.file?.download_url || input.fileUrl || "").trim();
  const rawBase64 = (input.file?.base64 || input.fileBase64 || "").trim();
  const explicitFileId = (input.file?.file_id || input.idempotencyKey || "").trim();
  const preferredFileName = input.file?.file_name || input.fileName;

  if (!downloadUrl && !rawBase64) {
    return null;
  }

  const buffer = rawBase64
    ? decodeBase64FilePayload(rawBase64)
    : (await downloadFileFromUrl(downloadUrl, fetcher)).buffer;
  const detected = detectEvidenceFormat(buffer);
  const cleanFileName = buildSafeUploadedFileName(preferredFileName, detected, defaultBaseName);
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");

  return {
    buffer,
    detected,
    cleanFileName,
    sha256,
    explicitFileId,
  };
}

export async function saveUploadedFileToStorage(
  storage: EvidenceStorageLike,
  storageBucket: string | undefined,
  storagePath: string,
  buffer: Buffer,
  mimeType: string,
  uploadedByEmail: string
): Promise<string> {
  const bucket = storageBucket ? storage.bucket(storageBucket) : storage.bucket();
  if (!bucket || !bucket.name) {
    throw new Error("El bucket de Firebase Storage no está configurado en el servidor MCP.");
  }

  const downloadToken = crypto.randomUUID();
  const bucketFile = bucket.file(storagePath);

  await bucketFile.save(buffer, {
    resumable: false,
    contentType: mimeType,
    metadata: {
      contentType: mimeType,
      metadata: {
        firebaseStorageDownloadTokens: downloadToken,
        uploadedVia: "mcp",
        uploadedBy: uploadedByEmail,
      },
    },
  });

  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(storagePath)}?alt=media&token=${downloadToken}`;
}
