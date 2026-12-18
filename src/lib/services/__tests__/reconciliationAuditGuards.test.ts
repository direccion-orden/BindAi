import test from "node:test";
import assert from "node:assert/strict";
import {
  applyTransferAmbiguityGuards,
  computeRealCfdiVatSplit,
  detectBankInstitution,
  detectGatewaySettlement,
  detectThirdPartyPayee,
  extractTransferTrackingKeys,
  findGatewayOrTpvBatchMatch,
  scoreDocumentCandidate,
  scoreTransferCandidate,
  shouldSurfaceDocumentCandidate,
  tokenizeCounterpartyName,
} from "../reconciliationMatchingCore";

test("tokenizeCounterpartyName ignores corporate punctuation tokens like S.A. and E.R.", () => {
  const tokens = tokenizeCounterpartyName("Banco Regional, S.A., E.R., Institución de Banca Múltiple");
  assert.ok(!tokens.includes("SA"));
  assert.ok(!tokens.includes("ER"));
  assert.ok(!tokens.includes("DE"));
  assert.ok(tokens.includes("REGIONAL"));
});

test("scoreDocumentCandidate rejects S.A./E.R. false positives and flags BBVA vs Banregio conflict", () => {
  const scored = scoreDocumentCandidate({
    txAbsAmount: 13.29,
    txIsoDate: "2026-12-10",
    txConcept: "TASA DE INTERES POR SOBREGIRO TRANSFER",
    txReference: "REF-1329",
    bankAccountName: "BBVA MXN",
    candAmount: 13.29,
    candIsoDate: "2026-12-10",
    candPartyName: "Banco Regional, S.A., E.R. (Banregio)",
    candDocNum: "EXP-BANREGIO-1",
  });

  assert.equal(detectBankInstitution("BBVA MXN"), "bbva");
  assert.equal(detectBankInstitution("Banco Regional Banregio"), "banregio");
  assert.equal(scored.hasBankConflict, true);
  assert.equal(scored.isStrongMatch, false);
  assert.ok(scored.mismatchWarnings.some((w) => w.includes("Institución bancaria distinta")));
});

test("scoreDocumentCandidate marks date-only proximity as lacking non-date evidence", () => {
  const scored = scoreDocumentCandidate({
    txAbsAmount: 68840.55,
    txIsoDate: "2026-12-15",
    txConcept: "DEPOSITO SHOPIFY PAYMENTS MEXICO",
    txReference: "SHOP-991",
    bankAccountName: "BBVA MXN",
    candAmount: 1250.0,
    candIsoDate: "2026-12-15",
    candPartyName: "PUBLICO EN GENERAL",
    candDocNum: "TPV-101",
    isTpvSale: true,
  });

  assert.equal(scored.hasNonDateEvidence, false);
  assert.equal(scored.isStrongMatch, false);
});

test("computeRealCfdiVatSplit preserves 0% / exempt CFDIs and partial VAT ratios", () => {
  const zeroVat = computeRealCfdiVatSplit(
    { total: 1000, subtotal: 1000, tax: 0 },
    1000
  );
  assert.equal(zeroVat.subtotal, 1000);
  assert.equal(zeroVat.vatAmount, 0);
  assert.equal(zeroVat.effectiveVatRate, 0);

  const mixedVat = computeRealCfdiVatSplit(
    { total: 1080, subtotal: 1000, tax: 80 },
    540
  );
  assert.equal(mixedVat.subtotal, 500);
  assert.equal(mixedVat.vatAmount, 40);
  assert.equal(mixedVat.effectiveVatRate, 0.08);
});

test("findGatewayOrTpvBatchMatch matches Shopify Payments net deposit against grouped sales window", () => {
  const gateway = detectGatewaySettlement("ABONO SHOPIFY PAYMENTS SETTLEMENT", "PAYOUT-88");
  assert.equal(gateway.isGateway, true);
  assert.equal(gateway.gatewayName, "Shopify Payments");

  const suggestion = findGatewayOrTpvBatchMatch(
    68840.55,
    "2026-12-15",
    [
      {
        id: "rem-1",
        documentNumber: "REM-101",
        date: "2026-12-13",
        amount: 40000,
        clientName: "SHOPIFY WEB",
        isTpvSale: false,
      },
      {
        id: "rem-2",
        documentNumber: "REM-102",
        date: "2026-12-14",
        amount: 31200,
        clientName: "TIENDA EN LINEA",
        isTpvSale: false,
      },
      {
        id: "rem-unrelated",
        documentNumber: "REM-999",
        date: "2026-12-01",
        amount: 500,
        clientName: "OTRO",
        isTpvSale: true,
      },
    ],
    { isGateway: true }
  );

  assert.ok(suggestion);
  assert.equal(suggestion.matchType, "gateway_net_window");
  assert.deepEqual([...suggestion.documentIds].sort(), ["rem-1", "rem-2"]);
  assert.equal(suggestion.grossTotal, 71200);
  assert.ok(suggestion.estimatedFeePct !== null && suggestion.estimatedFeePct > 0 && suggestion.estimatedFeePct < 8);
});

test("detectGatewaySettlement matches digit-prefixed SHOPIFY PAYMENTS and contiguous Ecom-* rolling window", () => {
  const gw = detectGatewaySettlement("SPEI RECIBIDOCITI MEXICO/0172388039  124 6354744SHOPIFY PAYMENTS");
  assert.equal(gw.isGateway, true);
  assert.equal(gw.gatewayName, "Shopify Payments");

  const batch = findGatewayOrTpvBatchMatch(
    68840.55,
    "2026-12-16",
    [
      { id: "e-old", documentNumber: "Ecom-4380", date: "2026-12-09", amount: 28706.45, clientName: "Web 0", isTpvSale: false },
      { id: "e-1", documentNumber: "Ecom-4390", date: "2026-12-11", amount: 17688.05, clientName: "Web 1", isTpvSale: false },
      { id: "e-2", documentNumber: "Ecom-4395", date: "2026-12-12", amount: 15823.10, clientName: "Web 2", isTpvSale: false },
      { id: "e-3", documentNumber: "Ecom-4401", date: "2026-12-13", amount: 37237.31, clientName: "Web 3", isTpvSale: false },
      { id: "e-new", documentNumber: "Ecom-4410", date: "2026-12-15", amount: 14307.40, clientName: "Web 4", isTpvSale: false },
    ],
    { isGateway: true }
  );
  assert.ok(batch);
  assert.equal(batch.matchType, "gateway_net_window");
  assert.deepEqual(batch.documentIds, ["e-1", "e-2", "e-3"]);
  assert.equal(batch.grossTotal, 70748.46);
});

test("rejects $13.29 vs $35 PUNTO VALLE 304d false positive and marks identity-less exact CFDIs non-strong", () => {
  const punto = scoreDocumentCandidate({
    txAbsAmount: 13.29,
    txIsoDate: "2026-12-16",
    txConcept: "IVA TASA DE DESC DEBITO/174844672 TERMINALES PUNTO DE VENTA",
    txReference: "",
    bankAccountName: "BBVA MXN",
    candAmount: 35,
    candIsoDate: "2026-02-15",
    candPartyName: "PUNTO VALLE",
    candDocNum: "GAS-14292",
  });
  assert.equal(punto.isStrongMatch, false);
  assert.equal(punto.hasAmountEvidence, false);
  assert.equal(shouldSurfaceDocumentCandidate(punto, 13.29, true), false);

  const exactNoId = scoreDocumentCandidate({
    txAbsAmount: 1500,
    txIsoDate: "2026-12-15",
    txConcept: "SPEI PAGO DIVERSO",
    txReference: "REF-001",
    bankAccountName: "BBVA MXN",
    candAmount: 1500,
    candIsoDate: "2026-12-14",
    candPartyName: "PROVEEDOR TOTALMENTE DISTINTO",
    candDocNum: "F-8888",
  });
  assert.equal(exactNoId.isStrongMatch, false);
  assert.equal(shouldSurfaceDocumentCandidate(exactNoId, 1500, false), true);
  assert.ok(exactNoId.mismatchWarnings.some((w) => w.includes("Sin coincidencia de folio")));
});

test("validates SPEI tracking keys, third-party STP/Skydrop exclusions, and tied transfer ambiguity", () => {
  const speiMatch = scoreTransferCandidate({
    sourceBankAccountName: "BanBajio",
    sourceConcept: "SPEI Recibido: Institucion contraparte: BBVA MEXICO Clave de Rastreo: BNET01002612030040430441 Concepto del Pago: Traspaso",
    sourceReference: "",
    sourceAmount: 2000,
    targetBankAccountName: "BBVA MXN",
    targetConcept: "SPEI ENVIADO BAJIO/0040430441  030 0312260Traspaso",
    targetReference: "",
    targetAmount: 2000,
    daysDiff: 0,
  });
  assert.equal(speiMatch.hasSpeiMatch, true);
  assert.equal(speiMatch.isStrongMatch, true);
  assert.equal(speiMatch.score, 100);

  const speiWrong = scoreTransferCandidate({
    sourceBankAccountName: "BanBajio",
    sourceConcept: "SPEI Recibido: BBVA MEXICO Clave de Rastreo: BNET01002612030040430441 Traspaso",
    sourceReference: "",
    sourceAmount: 2000,
    targetBankAccountName: "BBVA MXN",
    targetConcept: "SPEI ENVIADO BAJIO/0034106355  030 1011260Traspaso",
    targetReference: "",
    targetAmount: 2000,
    daysDiff: 1,
  });
  assert.equal(speiWrong.hasSpeiConflict, true);
  assert.equal(speiWrong.isStrongMatch, false);

  const skydrop = scoreTransferCandidate({
    sourceBankAccountName: "BanBajio",
    sourceConcept: "SPEI Recibido: BBVA MEXICO Traspaso",
    sourceReference: "",
    sourceAmount: 2000,
    targetBankAccountName: "BBVA MXN",
    targetConcept: "SPEI ENVIADO STP/0035379574  646 0805260Paqueteria SKYDROP",
    targetReference: "",
    targetAmount: 2000,
    daysDiff: 1,
  });
  assert.equal(skydrop.isThirdParty, true);
  assert.equal(skydrop.isStrongMatch, false);
  assert.ok(extractTransferTrackingKeys("BNET01002612030040430441").includes("40430441"));
  assert.ok(detectThirdPartyPayee("SPEI ENVIADO STP/0035379574 Paqueteria"));

  const tied = applyTransferAmbiguityGuards([
    { score: 90, isStrongMatch: true, mismatchWarnings: [] },
    { score: 90, isStrongMatch: true, mismatchWarnings: [] },
  ]);
  assert.ok(tied.every((c) => !c.isStrongMatch && c.score <= 75));
});
