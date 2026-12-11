import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDate, formatDateDDMMYY } from "../bankTransactionMatcher.ts";

test("normalizeDate parses Spanish long weekday dates without truncating to weekday", () => {
  assert.equal(normalizeDate("viernes, 11 de diciembre de 2026"), "2026-12-11");
  assert.equal(normalizeDate("viernes, 4 de diciembre de 2026"), "2026-12-04");
  assert.equal(normalizeDate("miércoles, 5 de febrero de 2026"), "2026-02-05");
  assert.equal(normalizeDate("18-jun-26"), "2026-06-18");
  assert.equal(normalizeDate("04/12/2026 14:35:00"), "2026-12-04");
  assert.equal(normalizeDate("04/12/26"), "2026-12-04");
  assert.equal(normalizeDate("2026-12-11T09:00:00Z"), "2026-12-11");
});

test("formatDateDDMMYY formats valid dates as DD/MM/AA and preserves corrupted raw strings safely", () => {
  assert.equal(formatDateDDMMYY("2026-12-11"), "11/12/26");
  assert.equal(formatDateDDMMYY("viernes, 4 de diciembre de 2026"), "04/12/26");
  assert.equal(formatDateDDMMYY("05-may-26"), "05/05/26");
  assert.equal(formatDateDDMMYY("04/12/2026"), "04/12/26");
  assert.equal(formatDateDDMMYY("viernes,"), "viernes,");
  assert.equal(formatDateDDMMYY(""), "—");
});
