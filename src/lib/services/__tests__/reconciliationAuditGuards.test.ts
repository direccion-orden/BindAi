import test from "node:test";
import assert from "node:assert/strict";
import {
  computeRealCfdiVatSplit,
  detectBankInstitution,
  detectGatewaySettlement,
  findGatewayOrTpvBatchMatch,
  scoreDocumentCandidate,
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
