import crypto from "node:crypto";
import { FieldValue, type Firestore } from "firebase-admin/firestore";
import { getMexicoTodayISO } from "./dateUtils";
import {
  buildSafeUploadedFileName,
  decodeBase64FilePayload,
  detectEvidenceFormat,
  downloadFileFromUrl,
  saveUploadedFileToStorage,
  validateDownloadUrl,
  type DetectedEvidenceFormat,
  type EvidenceBucketFileLike,
  type EvidenceStorageLike,
  type McpUploadedFileInput,
} from "./fileUpload";
import { fetchCompanyCollection, type RawRecord } from "./firestoreLoader";
import { normalizeText, roundMoney } from "./normalize";
import type { IntelligenceResult } from "./types";

export {
  detectEvidenceFormat,
  validateDownloadUrl,
  type DetectedEvidenceFormat,
  type EvidenceBucketFileLike,
  type EvidenceStorageLike,
  type McpUploadedFileInput,
};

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
    ? decodeBase64FilePayload(rawBase64)
    : (await downloadFileFromUrl(downloadUrl, runtime.fetcher || fetch)).buffer;
  const detected = detectEvidenceFormat(buffer);
  const cleanFileName = buildSafeUploadedFileName(preferredFileName, detected);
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
  const storagePath = `companies/${companyId}/payment_evidences/${Date.now()}_${cleanFileName}`;
  const imageUrl = await saveUploadedFileToStorage(
    storage,
    runtime.storageBucket,
    storagePath,
    buffer,
    detected.mimeType,
    actor.email
  );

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
