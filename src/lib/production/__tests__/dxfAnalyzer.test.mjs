import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeDxfContent,
  calculateSheetConsumption,
  snapNearWholeQuantity,
} from "../dxfAnalyzer.ts";
import { extractClientInitials, generateCustomProductSku } from "../customSku.ts";

function buildDxf(entitiesSection, insunits = 4) {
  return [
    "0", "SECTION",
    "2", "HEADER",
    "9", "$INSUNITS",
    "70", String(insunits),
    "0", "ENDSEC",
    "0", "SECTION",
    "2", "ENTITIES",
    entitiesSection.trim(),
    "0", "ENDSEC",
    "0", "EOF",
  ].join("\n");
}

test("LWPOLYLINE square 1000x1000 mm yields 1.0 m2 net and bounding area", () => {
  const dxf = buildDxf(`
0
LWPOLYLINE
8
CORTE
90
4
70
1
10
0
20
0
10
1000
20
0
10
1000
20
1000
10
0
20
1000
`);
  const res = analyzeDxfContent(dxf);
  assert.equal(res.detectedUnit, "mm");
  assert.equal(res.appliedUnit, "mm");
  assert.equal(res.closedLoopCount, 1);
  assert.equal(res.netAreaM2, 1);
  assert.equal(res.boundingAreaM2, 1);
  assert.equal(res.boundingWidthM, 1);
  assert.equal(res.boundingHeightM, 1);
});

test("Nested cutout subtracts hole area from outer plate", () => {
  const dxf = buildDxf(`
0
LWPOLYLINE
8
PLACA
70
1
10
0
20
0
10
2000
20
0
10
2000
20
1000
10
0
20
1000
0
LWPOLYLINE
8
PLACA
70
1
10
250
20
250
10
1250
20
250
10
1250
20
750
10
250
20
750
`);
  const res = analyzeDxfContent(dxf);
  assert.equal(res.closedLoopCount, 2);
  assert.equal(res.cutoutCount, 1);
  assert.equal(res.grossAreaM2, 2);
  assert.equal(res.netAreaM2, 1.5);
  assert.equal(res.boundingAreaM2, 2);
});

test("CIRCLE 500 mm radius yields pi * 0.25 m2", () => {
  const dxf = buildDxf(`
0
CIRCLE
8
CORTE
10
500
20
500
40
500
`);
  const res = analyzeDxfContent(dxf);
  const expected = Math.round(Math.PI * 0.25 * 1e6) / 1e6;
  assert.equal(res.netAreaM2, expected);
  assert.equal(res.boundingAreaM2, 1);
});

test("Exploded LINE segments reconstruct closed loop deterministically", () => {
  const dxf = buildDxf(`
0
LINE
8
0
10
0
20
0
11
100
21
0
0
LINE
8
0
10
100
20
0
11
100
21
50
0
LINE
8
0
10
100
20
50
11
0
21
50
0
LINE
8
0
10
0
20
50
11
0
21
0
`, 5);
  const res = analyzeDxfContent(dxf);
  assert.equal(res.detectedUnit, "cm");
  assert.equal(res.reconstructedLoopCount, 1);
  assert.equal(res.netAreaM2, 0.5);
  assert.equal(res.boundingAreaM2, 0.5);
});

test("Unit override and layer exclusion recompute area accurately", () => {
  const dxf = buildDxf(`
0
LWPOLYLINE
8
PIEZA
70
1
10
0
20
0
10
10
20
0
10
10
20
20
10
0
20
20
0
LWPOLYLINE
8
MARCO
70
1
10
0
20
0
10
100
20
0
10
100
20
100
10
0
20
100
`, 0);

  const resDefault = analyzeDxfContent(dxf, {
    unitOverride: "cm",
    excludedLayers: ["MARCO"],
  });
  assert.equal(resDefault.detectedUnit, "unitless");
  assert.equal(resDefault.appliedUnit, "cm");
  assert.equal(resDefault.netAreaM2, 0.02);
  assert.equal(resDefault.boundingAreaM2, 0.02);
});

test("Binary DXF is rejected with clear error", () => {
  assert.throws(
    () => analyzeDxfContent("AutoCAD Binary DXF\r\n\u001a\u0000"),
    /binario/i
  );
});

test("BLOCKS and INSERT expansion scales and translates geometry", () => {
  const dxf = [
    "0", "SECTION",
    "2", "HEADER",
    "9", "$INSUNITS",
    "70", "4",
    "0", "ENDSEC",
    "0", "SECTION",
    "2", "BLOCKS",
    "0", "BLOCK",
    "2", "PLATE",
    "10", "0",
    "20", "0",
    "0", "LWPOLYLINE",
    "8", "0",
    "70", "1",
    "10", "0",
    "20", "0",
    "10", "500",
    "20", "0",
    "10", "500",
    "20", "500",
    "10", "0",
    "20", "500",
    "0", "ENDBLK",
    "0", "ENDSEC",
    "0", "SECTION",
    "2", "ENTITIES",
    "0", "INSERT",
    "8", "ACERO",
    "2", "PLATE",
    "10", "100",
    "20", "100",
    "41", "2",
    "42", "2",
    "0", "ENDSEC",
    "0", "EOF",
  ].join("\n");

  const res = analyzeDxfContent(dxf);
  assert.equal(res.netAreaM2, 1);
  assert.deepEqual(res.activeLayers, ["ACERO"]);
});

test("Custom SKU extracts client initials ignoring corporate suffixes", () => {
  assert.equal(extractClientInitials("Humberto Vargas Aguilar"), "HVA");
  assert.equal(extractClientInitials("Aceros del Norte S.A. de C.V."), "AN");
  assert.equal(extractClientInitials("Metalúrgica"), "MET");
  assert.equal(extractClientInitials("   "), "CLI");
  assert.equal(
    generateCustomProductSku("Humberto Vargas Aguilar", "PROD-00012"),
    "HVA-PROD-00012"
  );
});

test("Sheet consumption converts design cm2 to fraction of 122x244 cm sheet", () => {
  const single = calculateSheetConsumption({
    designAreaM2: 1.5, // 15,000 cm²
    sheetWidthCm: 122,
    sheetHeightCm: 244,
    pieceQuantity: 1,
  });
  assert.equal(single.designAreaCm2, 15000);
  assert.equal(single.sheetAreaCm2, 29768);
  assert.equal(single.sheetFractionPerPiece, 0.5039);
  assert.equal(single.sheetPercentagePerPiece, 50.39);
  assert.equal(single.totalSheets, 0.5039);

  const twoPieces = calculateSheetConsumption({
    designAreaM2: 1.5,
    sheetWidthCm: 122,
    sheetHeightCm: 244,
    pieceQuantity: 2,
  });
  assert.equal(twoPieces.totalSheets, 1.0078);
});

test("snapNearWholeQuantity rounds near-integer consumption to exact sheets without affecting real fractions", () => {
  // 12 packages * 0.0833 sheets/package = 0.9996 -> snaps to 1 whole sheet
  assert.equal(snapNearWholeQuantity(0.0833 * 12), 1);
  // 24 packages * 0.0833 = 1.9992 -> snaps to 2 whole sheets
  assert.equal(snapNearWholeQuantity(0.0833 * 24), 2);
  // 6 packages * 0.1667 = 1.0002 -> snaps to 1 whole sheet
  assert.equal(snapNearWholeQuantity(0.1667 * 6), 1);
  // 11 packages * 0.0833 = 0.9163 -> stays 0.9163
  assert.equal(snapNearWholeQuantity(0.0833 * 11), 0.9163);
  // 1 custom piece = 0.5039 -> stays 0.5039
  assert.equal(snapNearWholeQuantity(0.5038968), 0.5039);
});
