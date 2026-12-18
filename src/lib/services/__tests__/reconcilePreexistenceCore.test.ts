import test from "node:test";
import assert from "node:assert/strict";
import {
  findPreexistenceConflict,
  formatAnticipoFolio,
  scoreAndFilterInflowPreexistences,
} from "../reconcilePreexistenceCore";

test("formatAnticipoFolio normalizes numeric and string folios", () => {
  assert.equal(formatAnticipoFolio(384, "abc"), "ANT-0384");
  assert.equal(formatAnticipoFolio("ANT-0384", "abc"), "ANT-0384");
  assert.equal(formatAnticipoFolio(undefined, "ant-fallback"), "ant-fallback");
});

test("scoreAndFilterInflowPreexistences excludes cancelled/reconciled and keeps available evidences read-only", () => {
  const res = scoreAndFilterInflowPreexistences({
    txAbsAmount: 34800,
    txIsoDate: "2026-12-03",
    txConcept: "SPEI RECIBIDO LUCY SALAZAR",
    txReference: "001234",
    bankAccountId: "bank-bbva",
    anticipos: [
      {
        id: "ant-ok",
        folio: 384,
        clientId: "cli-lucy",
        clientName: "LUCY SALAZAR",
        amount: 34800,
        balance: 0,
        status: "applied",
        receivedAt: "2026-12-03",
      },
      {
        id: "ant-reconciled",
        folio: 385,
        clientId: "cli-lucy",
        clientName: "LUCY SALAZAR",
        amount: 34800,
        balance: 0,
        status: "applied",
        bankTransactionId: "tx-other",
        receivedAt: "2026-12-03",
      },
      {
        id: "ant-cancelled",
        folio: 386,
        clientId: "cli-lucy",
        clientName: "LUCY SALAZAR",
        amount: 34800,
        balance: 34800,
        status: "cancelado",
        receivedAt: "2026-12-03",
      },
    ],
    payments: [
      {
        id: "pay-direct",
        amount: 34800,
        date: "2026-12-03",
        documentType: "ingreso_directo",
        clientName: "Varios",
      },
      {
        id: "pay-rem",
        amount: 34800,
        date: "2026-12-03",
        documentType: "remision",
        documentNumber: "REM-37214",
        clientId: "cli-lucy",
        clientName: "LUCY SALAZAR",
      },
    ],
    evidences: [
      {
        id: "ev-avail",
        amount: 34800,
        date: "2026-12-03",
        status: "available",
        clientId: "cli-lucy",
        clientName: "LUCY SALAZAR",
      },
    ],
  });

  assert.equal(res.anticipos.length, 1);
  assert.equal(res.anticipos[0].id, "ant-ok");
  assert.equal(res.anticipos[0].folioStr, "ANT-0384");
  assert.equal(res.payments.length, 1);
  assert.equal(res.payments[0].id, "pay-rem");
  assert.equal(res.evidences.length, 1);
  assert.equal(res.evidences[0].canApplyDirectly, false);
});

test("findPreexistenceConflict detects settled doc, unlinked anticipo, unlinked payment, and available evidence", () => {
  const emptyPre = { anticipos: [], payments: [], evidences: [] };

  const settled = findPreexistenceConflict({
    preexistences: emptyPre,
    txAbsAmount: 34800,
    txIsoDate: "2026-12-03",
    bankAccountId: "bank-bbva",
    mode: "match",
    selectedDocs: [
      {
        id: "rem-1",
        _type: "remision",
        remissionNumber: "37214",
        totalAmount: 34800,
        paidAmount: 34800,
        clientId: "cli-lucy",
      },
    ],
  });
  assert.equal(settled?.kind, "already_settled");

  const withAnticipo = findPreexistenceConflict({
    preexistences: {
      anticipos: [
        {
          id: "ant-ok",
          folioStr: "ANT-0384",
          clientId: "cli-lucy",
          clientName: "LUCY SALAZAR",
          amount: 34800,
          balance: 0,
          status: "applied",
          date: "2026-12-03",
          bankAccountId: "bank-bbva",
          applications: [],
          score: 80,
          isExactAmount: true,
          reasons: [],
        },
      ],
      payments: [],
      evidences: [],
    },
    txAbsAmount: 34800,
    txIsoDate: "2026-12-03",
    bankAccountId: "bank-bbva",
    mode: "direct",
  });
  assert.equal(withAnticipo?.kind, "anticipo");
  assert.equal(withAnticipo?.targetId, "ant-ok");

  const withEvidence = findPreexistenceConflict({
    preexistences: {
      anticipos: [],
      payments: [],
      evidences: [
        {
          id: "ev-1",
          clientId: "cli-x",
          clientName: "Cliente X",
          amount: 1500,
          date: "2026-12-05",
          status: "available",
          canApplyDirectly: false,
          score: 60,
          isExactAmount: true,
          reasons: [],
        },
      ],
    },
    txAbsAmount: 1500,
    txIsoDate: "2026-12-05",
    bankAccountId: "bank-bbva",
    mode: "direct",
  });
  assert.equal(withEvidence?.kind, "evidence");
  assert.match(withEvidence?.message || "", /convertirse primero en Anticipo/i);
});
