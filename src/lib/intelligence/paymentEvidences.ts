import crypto from "node:crypto";
import net from "node:net";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { getMexicoTodayISO } from "./dateUtils";
import { fetchCompanyCollection, type RawRecord } from "./firestoreLoader";
import { normalizeText, roundMoney } from "./normalize";
import type { IntelligenceResult } from "./types";

const MAX_EVIDENCE_BYTES = 15 * 1024 * 1024; // 15 MB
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

export interface CreatePaymentEvidenceInput {
  file?: McpUploadedFileInput;
  fileUrl?: string;
  fileBase64?: string;
  fileName?: string;
  mimeType?: string;
  idempotencyKey?: string;
  clientId: string;
  locationId?: string;
  locationName?: string;
  date?: string;
  amount?: number | null;
  notes?: string;
}

export interface PaymentEvidenceDetailData {
  id: string;
  companyId: string;
  clientId: string;
  clientName: string;
  locationId: string;
  locationName: string;
  imageUrl: string;
  fileType: "pdf" | "image";
  fileName: string;
  mimeType: string;
  date: string;
  amount: number | null;
  notes: string;
  status: "available" | "linked";
  confirmed: boolean;
  createdBy: string;
  createdAt: string;
}

export interface CreatePaymentEvidenceData {
  evidence: PaymentEvidenceDetailData;
  deduplicated: boolean;
}

export interface EvidenceActor {
  uid: string;
  email: string;
}

export interface CreatePaymentEvidenceRuntimeOptions {
  storageBucket?: string;
  fetcher?: typeof fetch;
}

function buildResult<T>(
  companyId: string,
  data: T,
  scannedDocsCount: number,
  warnings: string[] = []
): IntelligenceResult<T> {
  const today = getMexicoTodayISO();
  return {
    data,
    metadata: {
      companyId,
      currency: "MXN",
      appliedRange: {
        startDate: today,
        endDate: today,
        label: "Evidencias de Pago",
        timezone: "America/Mexico_City",
      },
      taxCriteria: "Comprobante de pago registrado (pendiente de confirmación de Tesorería)",
      warnings,
      scannedDocsCount,
      generatedAt: new Date().toISOString(),
    },
  };
}

function extractClientName(c: RawRecord): string {
  const raw =
    c.LegalName ||
    c.CommercialName ||
    c.ClientName ||
    c.legalName ||
    c.name ||
    c.razonSocial ||
    c.businessName ||
    "Cliente sin nombre";
  return String(raw).trim() || "Cliente sin nombre";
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

export interface DetectedEvidenceFormat {
  fileType: "pdf" | "image";
  mimeType: string;
  extension: string;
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

async function downloadFileFromUrl(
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
        `No se pudo descargar el archivo desde ChatGPT (HTTP ${resp.status}). Pide al usuario reenviar la imagen o PDF.`
      );
    }

    const declaredLength = Number(resp.headers.get("content-length") || "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_EVIDENCE_BYTES) {
      throw new Error("El archivo excede el tamaño máximo permitido de 15 MB.");
    }

    const arrayBuf = await resp.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.byteLength > MAX_EVIDENCE_BYTES) {
      throw new Error("El archivo excede el tamaño máximo permitido de 15 MB.");
    }

    return {
      buffer,
      responseContentType: resp.headers.get("content-type") || undefined,
    };
  }

  throw new Error("Demasiadas redirecciones al descargar el archivo.");
}

function buildSafeEvidenceFileName(
  rawFileName: string | undefined,
  detected: DetectedEvidenceFormat
): string {
  const baseRaw = (rawFileName || "").trim() || `comprobante${detected.extension}`;
  const clean = baseRaw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+|_+$/g, "");
  const fallback = `comprobante${detected.extension}`;
  const candidate = clean || fallback;

  if (detected.fileType === "pdf") {
    return /\.pdf$/i.test(candidate) ? candidate : `${candidate}.pdf`;
  }

  if (/\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(candidate)) {
    return candidate;
  }
  return `${candidate}${detected.extension}`;
}

function resolveLocation(
  locations: RawRecord[],
  opts: { locationId?: string; locationName?: string }
): { locationId: string; locationName: string } {
  if (opts.locationId) {
    const loc = locations.find((l) => l.id === opts.locationId);
    if (!loc) {
      throw new Error(`No se encontró la sucursal '${opts.locationId}'.`);
    }
    return {
      locationId: loc.id,
      locationName: String(loc.name || loc.Name || "Sucursal"),
    };
  }

  if (opts.locationName) {
    const target = normalizeText(opts.locationName);
    const matches = locations.filter((l) =>
      normalizeText(String(l.name || l.Name || "")).includes(target)
    );
    if (matches.length === 1) {
      return {
        locationId: matches[0].id,
        locationName: String(matches[0].name || matches[0].Name || "Sucursal"),
      };
    }
    if (matches.length > 1) {
      const exact = matches.find((l) => normalizeText(String(l.name || l.Name || "")) === target);
      if (exact) {
        return {
          locationId: exact.id,
          locationName: String(exact.name || exact.Name || "Sucursal"),
        };
      }
      throw new Error(
        `Múltiples sucursales coinciden con '${opts.locationName}': ${matches.map((m) => String(m.name || m.Name || m.id)).join(", ")}. Especifica locationId.`
      );
    }
    throw new Error(`No se encontró ninguna sucursal coincidente con '${opts.locationName}'.`);
  }

  if (locations.length === 1) {
    return {
      locationId: locations[0].id,
      locationName: String(locations[0].name || locations[0].Name || "Sucursal"),
    };
  }

  throw new Error(
    `Debes especificar locationId o locationName. Sucursales disponibles: ${locations
      .map((l) => `${l.id} (${String(l.name || l.Name || "")})`)
      .join(", ")}.`
  );
}

function serializeEvidenceDoc(
  id: string,
  data: Record<string, unknown>,
  fallbackCreatedAt: string
): PaymentEvidenceDetailData {
  return {
    id,
    companyId: String(data.companyId || ""),
    clientId: String(data.clientId || ""),
    clientName: String(data.clientName || ""),
    locationId: String(data.locationId || ""),
    locationName: String(data.locationName || ""),
    imageUrl: String(data.imageUrl || ""),
    fileType: data.fileType === "pdf" ? "pdf" : "image",
    fileName: String(data.fileName || "comprobante"),
    mimeType: String(data.mimeType || "application/octet-stream"),
    date: String(data.date || ""),
    amount:
      typeof data.amount === "number" && Number.isFinite(data.amount) ? data.amount : null,
    notes: String(data.notes || ""),
    status: data.status === "linked" ? "linked" : "available",
    confirmed: Boolean(data.confirmed),
    createdBy: String(data.createdBy || ""),
    createdAt:
      typeof data.createdAt === "string" && data.createdAt ? data.createdAt : fallbackCreatedAt,
  };
}

function decodeBase64Evidence(rawInput: string): Buffer {
  let raw = rawInput.trim();
  const dataUriMatch = raw.match(/^data:[^;]+;base64,([\s\S]+)$/i);
  if (dataUriMatch) {
    raw = dataUriMatch[1];
  }
  const clean = raw.replace(/\s+/g, "");
  if (!clean) {
    throw new Error("El contenido base64 de la evidencia está vacío.");
  }
  const estimatedBytes = Math.floor((clean.length * 3) / 4);
  if (estimatedBytes > MAX_EVIDENCE_BYTES + 4) {
    throw new Error("El archivo excede el tamaño máximo permitido (15 MB).");
  }
  const buffer = Buffer.from(clean, "base64");
  if (buffer.byteLength > MAX_EVIDENCE_BYTES) {
    throw new Error("El archivo excede el tamaño máximo permitido (15 MB).");
  }
  return buffer;
}

export async function createPaymentEvidence(
  db: Firestore,
  storage: EvidenceStorageLike,
  companyId: string,
  input: CreatePaymentEvidenceInput,
  actor: EvidenceActor,
  runtime: CreatePaymentEvidenceRuntimeOptions = {}
): Promise<IntelligenceResult<CreatePaymentEvidenceData>> {
  if (!input.clientId?.trim()) {
    throw new Error("clientId es obligatorio para crear una evidencia de pago.");
  }

  const downloadUrl = (input.file?.download_url || input.fileUrl || "").trim();
  const rawBase64 = (input.file?.base64 || input.fileBase64 || "").trim();
  const explicitFileId = (input.file?.file_id || input.idempotencyKey || "").trim();
  const preferredFileName = input.file?.file_name || input.fileName;

  if (!downloadUrl && !rawBase64) {
    throw new Error(
      "Debes adjuntar una imagen o PDF mediante 'file' (ChatGPT), 'fileUrl' (URL HTTPS) o 'fileBase64' (base64)."
    );
  }

  const companyRef = db.collection("companies").doc(companyId);
  const evidencesCol = companyRef.collection("payment_evidences");

  // 1. Idempotency check by explicit file_id / idempotencyKey before downloading
  if (explicitFileId) {
    const existingByFileSnap = await evidencesCol
      .where("mcpFileId", "==", explicitFileId)
      .limit(1)
      .get();
    if (!existingByFileSnap.empty) {
      const existingDoc = existingByFileSnap.docs[0];
      return buildResult(
        companyId,
        {
          evidence: serializeEvidenceDoc(
            existingDoc.id,
            existingDoc.data() as Record<string, unknown>,
            new Date().toISOString()
          ),
          deduplicated: true,
        },
        1,
        ["Evidencia retornada por identificador existente (sin duplicar)."]
      );
    }
  }

  // 2. Validate client & location before downloading/uploading
  const [clientSnap, rawLocations] = await Promise.all([
    companyRef.collection("clients").doc(input.clientId.trim()).get(),
    fetchCompanyCollection(db, companyId, "locations"),
  ]);

  if (!clientSnap.exists) {
    throw new Error(
      `El cliente '${input.clientId}' no existe en la empresa. Usa search_order_catalog para buscarlo.`
    );
  }
  const clientData = { id: clientSnap.id, ...(clientSnap.data() || {}) } as RawRecord;
  const clientName = extractClientName(clientData);
  const { locationId, locationName } = resolveLocation(rawLocations, {
    locationId: input.locationId,
    locationName: input.locationName,
  });

  const resolvedDate = input.date?.trim() || getMexicoTodayISO();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(resolvedDate)) {
    throw new Error("date debe tener formato YYYY-MM-DD.");
  }

  let resolvedAmount: number | null = null;
  if (input.amount !== undefined && input.amount !== null) {
    const num = Number(input.amount);
    if (!Number.isFinite(num) || num <= 0) {
      throw new Error("amount debe ser un monto numérico mayor a 0.");
    }
    resolvedAmount = roundMoney(num);
  }

  // 3. Obtain binary (base64 or HTTPS URL) and validate magic bytes (image or PDF)
  const buffer = rawBase64
    ? decodeBase64Evidence(rawBase64)
    : (await downloadFileFromUrl(downloadUrl, runtime.fetcher || fetch)).buffer;
  const detected = detectEvidenceFormat(buffer);
  const cleanFileName = buildSafeEvidenceFileName(preferredFileName, detected);
  const resolvedMcpFileId =
    explicitFileId ||
    `sha256:${crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 32)}`;

  if (!explicitFileId) {
    const existingByHashSnap = await evidencesCol
      .where("mcpFileId", "==", resolvedMcpFileId)
      .limit(1)
      .get();
    if (!existingByHashSnap.empty) {
      const existingDoc = existingByHashSnap.docs[0];
      return buildResult(
        companyId,
        {
          evidence: serializeEvidenceDoc(
            existingDoc.id,
            existingDoc.data() as Record<string, unknown>,
            new Date().toISOString()
          ),
          deduplicated: true,
        },
        rawLocations.length + 2,
        ["Evidencia retornada por huella del archivo existente (sin duplicar)."]
      );
    }
  }

  // 4. Upload to Firebase Storage with download token matching client SDK URL format
  const bucket = runtime.storageBucket
    ? storage.bucket(runtime.storageBucket)
    : storage.bucket();
  if (!bucket || !bucket.name) {
    throw new Error("El bucket de Firebase Storage no está configurado en el servidor MCP.");
  }

  const storagePath = `companies/${companyId}/payment_evidences/${Date.now()}_${cleanFileName}`;
  const downloadToken = crypto.randomUUID();
  const bucketFile = bucket.file(storagePath);

  await bucketFile.save(buffer, {
    resumable: false,
    contentType: detected.mimeType,
    metadata: {
      contentType: detected.mimeType,
      metadata: {
        firebaseStorageDownloadTokens: downloadToken,
        uploadedVia: "mcp",
        uploadedBy: actor.email,
      },
    },
  });

  const imageUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(storagePath)}?alt=media&token=${downloadToken}`;

  // 5. Save Firestore document (always unconfirmed & available for Treasury review)
  const evidenceId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const payload = {
    companyId,
    clientId: clientData.id,
    clientName,
    locationId,
    locationName,
    imageUrl,
    fileType: detected.fileType,
    fileName: cleanFileName,
    mimeType: detected.mimeType,
    date: resolvedDate,
    amount: resolvedAmount,
    notes: input.notes?.trim() || "",
    status: "available" as const,
    confirmed: false,
    confirmedAt: null,
    confirmedBy: null,
    linkedTo: null,
    createdBy: actor.email,
    createdByUid: actor.uid,
    createdVia: "mcp",
    mcpFileId: resolvedMcpFileId,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };

  await evidencesCol.doc(evidenceId).set(payload);

  return buildResult(
    companyId,
    {
      evidence: serializeEvidenceDoc(evidenceId, payload, nowIso),
      deduplicated: false,
    },
    rawLocations.length + 2
  );
}
