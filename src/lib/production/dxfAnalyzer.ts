export type DxfUnit = "mm" | "cm" | "m" | "in" | "ft";

export interface DxfLayerSummary {
  name: string;
  entityCount: number;
  closedLoopCount: number;
  reconstructedLoopCount: number;
  openEntityCount: number;
  netAreaM2: number;
  grossAreaM2: number;
  boundingAreaM2: number;
  widthInUnit: number;
  heightInUnit: number;
}

export interface DxfAnalysisResult {
  detectedUnit: DxfUnit | "unitless";
  appliedUnit: DxfUnit;
  scaleToMeters: number;
  netAreaM2: number;
  grossAreaM2: number;
  boundingAreaM2: number;
  boundingWidthM: number;
  boundingHeightM: number;
  boundingWidthInUnit: number;
  boundingHeightInUnit: number;
  entityCount: number;
  closedLoopCount: number;
  reconstructedLoopCount: number;
  cutoutCount: number;
  openEntityCount: number;
  entityBreakdown: Record<string, number>;
  layers: DxfLayerSummary[];
  activeLayers: string[];
  warnings: string[];
}

export interface DxfAnalyzeOptions {
  unitOverride?: DxfUnit;
  excludedLayers?: string[];
}

interface Point2D {
  x: number;
  y: number;
}

interface DxfPair {
  code: number;
  value: string;
}

interface RawEntity {
  type: string;
  layer: string;
  closed?: boolean;
  points?: Point2D[];
  bulges?: number[];
  center?: Point2D;
  radius?: number;
  majorEndpoint?: Point2D;
  minorRatio?: number;
  startParam?: number;
  endParam?: number;
  startPoint?: Point2D;
  endPoint?: Point2D;
  startAngleDeg?: number;
  endAngleDeg?: number;
  degree?: number;
  knots?: number[];
  controlPoints?: Point2D[];
  fitPoints?: Point2D[];
  blockName?: string;
  insertPoint?: Point2D;
  scaleX?: number;
  scaleY?: number;
  rotationDeg?: number;
  columnCount?: number;
  rowCount?: number;
  columnSpacing?: number;
  rowSpacing?: number;
}

interface BlockDef {
  name: string;
  basePoint: Point2D;
  entities: RawEntity[];
}

interface ClosedShape {
  layer: string;
  polygon: Point2D[];
  areaUnits2: number;
  bbox: BBox;
  reconstructed: boolean;
}

interface OpenChain {
  layer: string;
  points: Point2D[];
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface ParsedDxfDocument {
  detectedUnit: DxfUnit | "unitless";
  blocks: Record<string, BlockDef>;
  entities: RawEntity[];
  warnings: string[];
}

const INSUNITS_TO_UNIT: Record<number, DxfUnit | "unitless"> = {
  0: "unitless",
  1: "in",
  2: "ft",
  4: "mm",
  5: "cm",
  6: "m",
};

export const UNIT_TO_METERS: Record<DxfUnit, number> = {
  mm: 0.001,
  cm: 0.01,
  m: 1,
  in: 0.0254,
  ft: 0.3048,
};

export const DXF_UNIT_LABELS: Record<DxfUnit, string> = {
  mm: "Milímetros (mm)",
  cm: "Centímetros (cm)",
  m: "Metros (m)",
  in: "Pulgadas (in)",
  ft: "Pies (ft)",
};

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function round6(n: number): number {
  return Math.round(n * 1000000) / 1000000;
}

function toNum(val: string, fallback = 0): number {
  const n = Number(val.trim());
  return Number.isFinite(n) ? n : fallback;
}

function toInt(val: string, fallback = 0): number {
  const n = parseInt(val.trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function tokenizeDxf(content: string): DxfPair[] {
  if (!content || !content.trim()) {
    throw new Error("El archivo DXF está vacío.");
  }
  if (content.startsWith("AutoCAD Binary DXF") || content.includes("\u0000")) {
    throw new Error(
      "El archivo está en formato DXF binario. Por favor expórtalo como DXF ASCII (texto)."
    );
  }

  const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const pairs: DxfPair[] = [];

  for (let i = 0; i + 1 < lines.length; i += 2) {
    const codeStr = lines[i].trim();
    if (!codeStr && i + 2 >= lines.length) break;
    const code = parseInt(codeStr, 10);
    if (!Number.isFinite(code)) continue;
    pairs.push({ code, value: lines[i + 1] ?? "" });
  }

  if (pairs.length === 0) {
    throw new Error("No se encontraron códigos DXF válidos en el archivo.");
  }

  return pairs;
}

function parseEntityPairs(type: string, pairs: DxfPair[]): RawEntity {
  const ent: RawEntity = {
    type,
    layer: "0",
  };

  if (type === "LWPOLYLINE") {
    const pts: Point2D[] = [];
    const bulges: number[] = [];
    let currentPt: Partial<Point2D> | null = null;

    const flushPt = () => {
      if (currentPt && currentPt.x !== undefined && currentPt.y !== undefined) {
        pts.push({ x: currentPt.x, y: currentPt.y });
        bulges.push(0);
      }
      currentPt = null;
    };

    for (const p of pairs) {
      if (p.code === 8) ent.layer = p.value.trim() || "0";
      else if (p.code === 70) ent.closed = (toInt(p.value) & 1) === 1;
      else if (p.code === 10) {
        flushPt();
        currentPt = { x: toNum(p.value) };
      } else if (p.code === 20) {
        if (!currentPt) currentPt = { x: 0 };
        currentPt.y = toNum(p.value);
      } else if (p.code === 42) {
        if (currentPt && currentPt.x !== undefined && currentPt.y !== undefined) {
          pts.push({ x: currentPt.x, y: currentPt.y });
          bulges.push(toNum(p.value));
          currentPt = null;
        } else if (bulges.length > 0) {
          bulges[bulges.length - 1] = toNum(p.value);
        }
      }
    }
    flushPt();
    ent.points = pts;
    ent.bulges = bulges;
    return ent;
  }

  if (type === "SPLINE") {
    const knots: number[] = [];
    const ctrl: Point2D[] = [];
    const fit: Point2D[] = [];
    let curCtrl: Partial<Point2D> = {};
    let curFit: Partial<Point2D> = {};

    for (const p of pairs) {
      if (p.code === 8) ent.layer = p.value.trim() || "0";
      else if (p.code === 70) ent.closed = (toInt(p.value) & 1) === 1;
      else if (p.code === 71) ent.degree = toInt(p.value, 3);
      else if (p.code === 40) knots.push(toNum(p.value));
      else if (p.code === 10) {
        if (curCtrl.x !== undefined && curCtrl.y !== undefined) {
          ctrl.push({ x: curCtrl.x, y: curCtrl.y });
          curCtrl = {};
        }
        curCtrl.x = toNum(p.value);
      } else if (p.code === 20) {
        curCtrl.y = toNum(p.value);
        if (curCtrl.x !== undefined) {
          ctrl.push({ x: curCtrl.x, y: curCtrl.y });
          curCtrl = {};
        }
      } else if (p.code === 11) {
        if (curFit.x !== undefined && curFit.y !== undefined) {
          fit.push({ x: curFit.x, y: curFit.y });
          curFit = {};
        }
        curFit.x = toNum(p.value);
      } else if (p.code === 21) {
        curFit.y = toNum(p.value);
        if (curFit.x !== undefined) {
          fit.push({ x: curFit.x, y: curFit.y });
          curFit = {};
        }
      }
    }
    if (curCtrl.x !== undefined && curCtrl.y !== undefined) {
      ctrl.push({ x: curCtrl.x, y: curCtrl.y });
    }
    if (curFit.x !== undefined && curFit.y !== undefined) {
      fit.push({ x: curFit.x, y: curFit.y });
    }
    ent.knots = knots;
    ent.controlPoints = ctrl;
    ent.fitPoints = fit;
    return ent;
  }

  let x10 = 0;
  let y20 = 0;
  let x11 = 0;
  let y21 = 0;

  for (const p of pairs) {
    switch (p.code) {
      case 8:
        ent.layer = p.value.trim() || "0";
        break;
      case 2:
        ent.blockName = p.value.trim();
        break;
      case 10:
        x10 = toNum(p.value);
        break;
      case 20:
        y20 = toNum(p.value);
        break;
      case 11:
        x11 = toNum(p.value);
        break;
      case 21:
        y21 = toNum(p.value);
        break;
      case 40:
        ent.radius = toNum(p.value);
        ent.minorRatio = toNum(p.value, 1);
        break;
      case 41:
        ent.startParam = toNum(p.value);
        ent.scaleX = toNum(p.value, 1);
        break;
      case 42:
        ent.endParam = toNum(p.value, Math.PI * 2);
        ent.scaleY = toNum(p.value, 1);
        break;
      case 44:
        ent.columnSpacing = toNum(p.value);
        break;
      case 45:
        ent.rowSpacing = toNum(p.value);
        break;
      case 50:
        ent.startAngleDeg = toNum(p.value);
        ent.rotationDeg = toNum(p.value);
        break;
      case 51:
        ent.endAngleDeg = toNum(p.value);
        break;
      case 70: {
        const flag = toInt(p.value);
        ent.closed = (flag & 1) === 1;
        ent.columnCount = flag;
        break;
      }
      case 71:
        ent.rowCount = toInt(p.value, 1);
        break;
    }
  }

  if (type === "CIRCLE" || type === "ARC") {
    ent.center = { x: x10, y: y20 };
  } else if (type === "ELLIPSE") {
    ent.center = { x: x10, y: y20 };
    ent.majorEndpoint = { x: x11, y: y21 };
    if (ent.minorRatio === undefined) ent.minorRatio = 1;
    if (ent.startParam === undefined) ent.startParam = 0;
    if (ent.endParam === undefined) ent.endParam = Math.PI * 2;
  } else if (type === "LINE") {
    ent.startPoint = { x: x10, y: y20 };
    ent.endPoint = { x: x11, y: y21 };
  } else if (type === "INSERT") {
    ent.insertPoint = { x: x10, y: y20 };
  }

  return ent;
}

export function parseDxfDocument(content: string): ParsedDxfDocument {
  const pairs = tokenizeDxf(content);
  const warnings: string[] = [];
  let detectedUnit: DxfUnit | "unitless" = "unitless";
  const blocks: Record<string, BlockDef> = {};
  const entities: RawEntity[] = [];

  let i = 0;
  let currentSection = "";

  const parseEntitiesStream = (
    stopCheck: (pair: DxfPair) => boolean
  ): RawEntity[] => {
    const out: RawEntity[] = [];
    let currentType: string | null = null;
    let currentPairs: DxfPair[] = [];
    let activePolyline: {
      layer: string;
      closed: boolean;
      ignore: boolean;
      points: Point2D[];
      bulges: number[];
    } | null = null;

    const flushEntity = () => {
      if (!currentType) return;
      if (currentType === "POLYLINE") {
        let layer = "0";
        let flags = 0;
        for (const p of currentPairs) {
          if (p.code === 8) layer = p.value.trim() || "0";
          else if (p.code === 70) flags = toInt(p.value);
        }
        const ignore = (flags & 16) !== 0 || (flags & 64) !== 0; // polygon/polyface mesh
        activePolyline = {
          layer,
          closed: (flags & 1) === 1,
          ignore,
          points: [],
          bulges: [],
        };
      } else if (currentType === "VERTEX" && activePolyline) {
        let x = 0;
        let y = 0;
        let bulge = 0;
        let flags = 0;
        for (const p of currentPairs) {
          if (p.code === 10) x = toNum(p.value);
          else if (p.code === 20) y = toNum(p.value);
          else if (p.code === 42) bulge = toNum(p.value);
          else if (p.code === 70) flags = toInt(p.value);
        }
        // Ignore spline frame control vertices unless standard
        if ((flags & 16) === 0 && !activePolyline.ignore) {
          activePolyline.points.push({ x, y });
          activePolyline.bulges.push(bulge);
        }
      } else if (currentType === "SEQEND") {
        if (activePolyline && !activePolyline.ignore && activePolyline.points.length >= 2) {
          out.push({
            type: "LWPOLYLINE",
            layer: activePolyline.layer,
            closed: activePolyline.closed,
            points: activePolyline.points,
            bulges: activePolyline.bulges,
          });
        }
        activePolyline = null;
      } else {
        out.push(parseEntityPairs(currentType, currentPairs));
      }
      currentType = null;
      currentPairs = [];
    };

    while (i < pairs.length) {
      const p = pairs[i];
      if (p.code === 0 && stopCheck(p)) {
        flushEntity();
        break;
      }
      if (p.code === 0) {
        flushEntity();
        currentType = p.value.trim().toUpperCase();
        currentPairs = [];
      } else if (currentType) {
        currentPairs.push(p);
      }
      i++;
    }
    flushEntity();
    return out;
  };

  while (i < pairs.length) {
    const p = pairs[i];
    if (p.code === 0 && p.value.trim().toUpperCase() === "SECTION") {
      i++;
      if (i < pairs.length && pairs[i].code === 2) {
        currentSection = pairs[i].value.trim().toUpperCase();
        i++;
      }

      if (currentSection === "HEADER") {
        let currentVar = "";
        while (i < pairs.length) {
          const hp = pairs[i];
          if (hp.code === 0 && hp.value.trim().toUpperCase() === "ENDSEC") {
            i++;
            break;
          }
          if (hp.code === 9) {
            currentVar = hp.value.trim().toUpperCase();
          } else if (currentVar === "$INSUNITS" && hp.code === 70) {
            const unitCode = toInt(hp.value, 0);
            detectedUnit = INSUNITS_TO_UNIT[unitCode] ?? "unitless";
          }
          i++;
        }
      } else if (currentSection === "BLOCKS") {
        while (i < pairs.length) {
          const bp = pairs[i];
          if (bp.code === 0 && bp.value.trim().toUpperCase() === "ENDSEC") {
            i++;
            break;
          }
          if (bp.code === 0 && bp.value.trim().toUpperCase() === "BLOCK") {
            i++;
            let name = "";
            let bx = 0;
            let by = 0;
            while (i < pairs.length && pairs[i].code !== 0) {
              const hp = pairs[i];
              if (hp.code === 2) name = hp.value.trim();
              else if (hp.code === 10) bx = toNum(hp.value);
              else if (hp.code === 20) by = toNum(hp.value);
              i++;
            }
            const blockEntities = parseEntitiesStream(
              (pair) =>
                pair.value.trim().toUpperCase() === "ENDBLK" ||
                pair.value.trim().toUpperCase() === "ENDSEC"
            );
            if (i < pairs.length && pairs[i].code === 0 && pairs[i].value.trim().toUpperCase() === "ENDBLK") {
              i++;
              while (i < pairs.length && pairs[i].code !== 0) i++;
            }
            if (name) {
              blocks[name] = {
                name,
                basePoint: { x: bx, y: by },
                entities: blockEntities,
              };
            }
            continue;
          }
          i++;
        }
      } else if (currentSection === "ENTITIES") {
        const topEntities = parseEntitiesStream(
          (pair) => pair.value.trim().toUpperCase() === "ENDSEC"
        );
        entities.push(...topEntities);
        if (i < pairs.length && pairs[i].code === 0 && pairs[i].value.trim().toUpperCase() === "ENDSEC") {
          i++;
        }
      } else {
        while (i < pairs.length) {
          const sp = pairs[i];
          if (sp.code === 0 && sp.value.trim().toUpperCase() === "ENDSEC") {
            i++;
            break;
          }
          i++;
        }
      }
      continue;
    }
    i++;
  }

  if (entities.length === 0) {
    warnings.push("No se encontraron entidades geométricas en la sección ENTITIES.");
  }
  if (detectedUnit === "unitless") {
    warnings.push(
      "El archivo no especifica $INSUNITS (aparece sin unidades); se asumió milímetros (mm). Verifica o cambia la unidad si corresponde."
    );
  }

  return { detectedUnit, blocks, entities, warnings };
}

function applyTransform(
  pt: Point2D,
  insertPoint: Point2D,
  basePoint: Point2D,
  scaleX: number,
  scaleY: number,
  rotationDeg: number
): Point2D {
  const lx = (pt.x - basePoint.x) * scaleX;
  const ly = (pt.y - basePoint.y) * scaleY;
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: insertPoint.x + lx * cos - ly * sin,
    y: insertPoint.y + lx * sin + ly * cos,
  };
}

function pointsClose(a: Point2D, b: Point2D, tol = 1e-4): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= tol;
}

function tessellateBulgeSegment(p1: Point2D, p2: Point2D, bulge: number): Point2D[] {
  if (Math.abs(bulge) < 1e-7 || pointsClose(p1, p2, 1e-9)) {
    return [p2];
  }
  const theta = 4 * Math.atan(bulge);
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-9) return [p2];

  const radius = (chord * (1 + bulge * bulge)) / (4 * Math.abs(bulge));
  const midX = (p1.x + p2.x) / 2;
  const midY = (p1.y + p2.y) / 2;
  const offset = Math.sqrt(Math.max(0, radius * radius - (chord * chord) / 4));

  // Perpendicular unit vector pointing toward center
  const dir = bulge > 0 ? 1 : -1;
  const nx = -dy / chord;
  const ny = dx / chord;
  // When |theta| > pi, center is on the opposite side of chord
  const sign = Math.abs(theta) > Math.PI ? -dir : dir;
  const cx = midX + nx * offset * sign;
  const cy = midY + ny * offset * sign;

  const startAngle = Math.atan2(p1.y - cy, p1.x - cx);
  const steps = Math.max(8, Math.ceil((Math.abs(theta) / (Math.PI * 2)) * 72));
  const result: Point2D[] = [];
  for (let s = 1; s <= steps; s++) {
    const a = startAngle + (theta * s) / steps;
    result.push({
      x: cx + radius * Math.cos(a),
      y: cy + radius * Math.sin(a),
    });
  }
  result[result.length - 1] = p2;
  return result;
}

function sampleCircle(center: Point2D, radius: number, segments = 72): Point2D[] {
  const pts: Point2D[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pts.push({
      x: center.x + radius * Math.cos(a),
      y: center.y + radius * Math.sin(a),
    });
  }
  return pts;
}

function sampleArc(
  center: Point2D,
  radius: number,
  startDeg: number,
  endDeg: number
): Point2D[] {
  const start = startDeg;
  let end = endDeg;
  if (end <= start) end += 360;
  const span = end - start;
  const steps = Math.max(8, Math.ceil((span / 360) * 64));
  const pts: Point2D[] = [];
  for (let i = 0; i <= steps; i++) {
    const rad = ((start + (span * i) / steps) * Math.PI) / 180;
    pts.push({
      x: center.x + radius * Math.cos(rad),
      y: center.y + radius * Math.sin(rad),
    });
  }
  return pts;
}

function sampleEllipse(
  center: Point2D,
  majorEndpoint: Point2D,
  minorRatio: number,
  startParam: number,
  endParam: number,
  isFull: boolean
): Point2D[] {
  const majorLen = Math.hypot(majorEndpoint.x, majorEndpoint.y);
  const minorLen = majorLen * Math.abs(minorRatio);
  const rot = Math.atan2(majorEndpoint.y, majorEndpoint.x);
  const cosR = Math.cos(rot);
  const sinR = Math.sin(rot);

  const s = startParam;
  let e = endParam;
  if (e <= s) e += Math.PI * 2;
  const span = isFull ? Math.PI * 2 : e - s;
  const steps = Math.max(12, Math.ceil((span / (Math.PI * 2)) * 72));
  const count = isFull ? steps - 1 : steps;
  const pts: Point2D[] = [];

  for (let i = 0; i <= count; i++) {
    const t = s + (span * i) / steps;
    const lx = majorLen * Math.cos(t);
    const ly = minorLen * Math.sin(t);
    pts.push({
      x: center.x + lx * cosR - ly * sinR,
      y: center.y + lx * sinR + ly * cosR,
    });
  }
  return pts;
}

function evaluateBSpline(
  controlPoints: Point2D[],
  degree: number,
  knots: number[]
): Point2D[] {
  const n = controlPoints.length - 1;
  if (n < 1) return controlPoints;
  const p = Math.min(degree, n);
  if (knots.length !== n + p + 2) {
    return controlPoints;
  }

  const tMin = knots[p];
  const tMax = knots[n + 1];
  if (!(tMax > tMin)) return controlPoints;

  const samples = Math.max(24, controlPoints.length * 6);
  const out: Point2D[] = [];

  for (let s = 0; s <= samples; s++) {
    const u = s === samples ? tMax - 1e-9 : tMin + ((tMax - tMin) * s) / samples;
    // Find knot span
    let span = p;
    for (let k = p; k <= n; k++) {
      if (u >= knots[k] && u < knots[k + 1]) {
        span = k;
        break;
      }
    }

    const d: Point2D[] = [];
    for (let j = 0; j <= p; j++) {
      const pt = controlPoints[span - p + j];
      d.push({ x: pt.x, y: pt.y });
    }

    for (let r = 1; r <= p; r++) {
      for (let j = p; j >= r; j--) {
        const denom = knots[span + 1 + j - r] - knots[span - p + j];
        const alpha = denom > 1e-12 ? (u - knots[span - p + j]) / denom : 0;
        d[j] = {
          x: (1 - alpha) * d[j - 1].x + alpha * d[j].x,
          y: (1 - alpha) * d[j - 1].y + alpha * d[j].y,
        };
      }
    }
    out.push(d[p]);
  }
  return out;
}

function polygonSignedArea(poly: Point2D[]): number {
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

function computeBBox(points: Point2D[]): BBox | null {
  if (points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function mergeBBox(a: BBox | null, b: BBox | null): BBox | null {
  if (!a) return b;
  if (!b) return a;
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

function pointInPolygon(pt: Point2D, poly: Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;

    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function findInteriorPoint(poly: Point2D[]): Point2D {
  if (poly.length < 3) return poly[0] ?? { x: 0, y: 0 };
  // Try average of vertices first; if concave and outside, try midpoint of diagonal with ear vertices
  let cx = 0;
  let cy = 0;
  for (const p of poly) {
    cx += p.x;
    cy += p.y;
  }
  const centroid = { x: cx / poly.length, y: cy / poly.length };
  if (pointInPolygon(centroid, poly)) return centroid;

  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const c = poly[(i + 2) % poly.length];
    const mid = { x: (a.x + c.x) / 2, y: (a.y + c.y) / 2 };
    if (pointInPolygon(mid, poly)) return mid;
  }
  return poly[0];
}

function reconstructClosedLoopsFromChains(
  chains: Point2D[][],
  tolerance: number
): { closedLoops: Point2D[][]; remainingOpen: Point2D[][] } {
  if (chains.length === 0) return { closedLoops: [], remainingOpen: [] };

  const closedLoops: Point2D[][] = [];
  const unused = chains.map((c) => c.slice());

  // Fast endpoint-matching greedy loop stitcher
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < unused.length; i++) {
      const curr = unused[i];
      if (!curr || curr.length < 2) continue;

      if (curr.length >= 3 && pointsClose(curr[0], curr[curr.length - 1], tolerance)) {
        closedLoops.push(curr.slice(0, -1));
        unused.splice(i, 1);
        changed = true;
        break;
      }

      const tail = curr[curr.length - 1];
      let matchedIdx = -1;
      let reverseMatch = false;

      for (let j = 0; j < unused.length; j++) {
        if (i === j) continue;
        const cand = unused[j];
        if (cand.length < 2) continue;

        if (pointsClose(tail, cand[0], tolerance)) {
          matchedIdx = j;
          reverseMatch = false;
          break;
        }
        if (pointsClose(tail, cand[cand.length - 1], tolerance)) {
          matchedIdx = j;
          reverseMatch = true;
          break;
        }
      }

      if (matchedIdx !== -1) {
        const nextSeg = unused[matchedIdx].slice();
        if (reverseMatch) nextSeg.reverse();
        const combined = curr.concat(nextSeg.slice(1));
        unused[i] = combined;
        unused.splice(matchedIdx, 1);
        changed = true;
        break;
      }
    }
  }

  return {
    closedLoops,
    remainingOpen: unused.filter((c) => c.length >= 2),
  };
}

function computeNestingNetArea(shapes: ClosedShape[]): {
  netAreaUnits2: number;
  grossAreaUnits2: number;
  cutoutCount: number;
} {
  if (shapes.length === 0) {
    return { netAreaUnits2: 0, grossAreaUnits2: 0, cutoutCount: 0 };
  }

  // Sort descending by area so outer shapes always precede inner holes
  const sorted = [...shapes].sort((a, b) => b.areaUnits2 - a.areaUnits2);
  let net = 0;
  let gross = 0;
  let cutoutCount = 0;

  for (let i = 0; i < sorted.length; i++) {
    const shape = sorted[i];
    const probe = findInteriorPoint(shape.polygon);
    let nestingDepth = 0;

    for (let j = 0; j < i; j++) {
      const parent = sorted[j];
      if (parent.areaUnits2 <= shape.areaUnits2 * 1.0001) continue;
      if (
        probe.x < parent.bbox.minX ||
        probe.x > parent.bbox.maxX ||
        probe.y < parent.bbox.minY ||
        probe.y > parent.bbox.maxY
      ) {
        continue;
      }
      if (pointInPolygon(probe, parent.polygon)) {
        nestingDepth++;
      }
    }

    if (nestingDepth % 2 === 1) {
      net -= shape.areaUnits2;
      cutoutCount++;
    } else {
      net += shape.areaUnits2;
      if (nestingDepth === 0) {
        gross += shape.areaUnits2;
      }
    }
  }

  return {
    netAreaUnits2: Math.max(0, net),
    grossAreaUnits2: gross,
    cutoutCount,
  };
}

export function analyzeParsedDxf(
  doc: ParsedDxfDocument,
  options: DxfAnalyzeOptions = {}
): DxfAnalysisResult {
  const appliedUnit: DxfUnit =
    options.unitOverride ??
    (doc.detectedUnit === "unitless" ? "mm" : doc.detectedUnit);
  const scaleToMeters = UNIT_TO_METERS[appliedUnit];
  const areaScaleToM2 = scaleToMeters * scaleToMeters;

  const excludedSet = new Set(options.excludedLayers ?? []);
  const entityBreakdown: Record<string, number> = {};
  const closedShapes: ClosedShape[] = [];
  const openChains: OpenChain[] = [];
  const allLayers = new Set<string>();
  const layerEntityCounts: Record<string, number> = {};
  const layerBBoxes: Record<string, BBox | null> = {};
  const warnings = [...doc.warnings];

  const recordEntity = (
    type: string,
    layer: string,
    points: Point2D[],
    isClosedShape?: ClosedShape
  ) => {
    allLayers.add(layer);
    layerEntityCounts[layer] = (layerEntityCounts[layer] || 0) + 1;
    entityBreakdown[type] = (entityBreakdown[type] || 0) + 1;

    const bbox = computeBBox(points);
    layerBBoxes[layer] = mergeBBox(layerBBoxes[layer] ?? null, bbox);

    if (isClosedShape) {
      closedShapes.push(isClosedShape);
    } else if (points.length >= 2) {
      openChains.push({ layer, points });
    }
  };

  const expandEntity = (
    ent: RawEntity,
    inheritedLayer: string | null,
    transformFn: (pt: Point2D) => Point2D,
    uniformScaleEstimate: number,
    depth: number
  ) => {
    const layer =
      ent.layer === "0" && inheritedLayer ? inheritedLayer : ent.layer || "0";

    if (ent.type === "INSERT") {
      if (depth > 8 || !ent.blockName) return;
      const block = doc.blocks[ent.blockName];
      if (!block) return;

      const cols = Math.max(1, ent.columnCount ?? 1);
      const rows = Math.max(1, ent.rowCount ?? 1);
      const colSp = ent.columnSpacing ?? 0;
      const rowSp = ent.rowSpacing ?? 0;
      const sx = ent.scaleX ?? 1;
      const sy = ent.scaleY ?? 1;
      const rot = ent.rotationDeg ?? 0;
      const baseOrigin = ent.insertPoint ?? { x: 0, y: 0 };

      entityBreakdown["INSERT"] = (entityBreakdown["INSERT"] || 0) + 1;
      allLayers.add(layer);

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const offsetInsert = {
            x: baseOrigin.x + c * colSp,
            y: baseOrigin.y + r * rowSp,
          };
          const nestedTransform = (pt: Point2D) =>
            transformFn(
              applyTransform(pt, offsetInsert, block.basePoint, sx, sy, rot)
            );
          const nestedScale =
            uniformScaleEstimate * Math.sqrt(Math.abs(sx * sy));
          for (const child of block.entities) {
            expandEntity(child, layer, nestedTransform, nestedScale, depth + 1);
          }
        }
      }
      return;
    }

    if (ent.type === "LWPOLYLINE" && ent.points && ent.points.length >= 2) {
      const pts = ent.points;
      const bulges = ent.bulges ?? [];
      const rawIsClosed =
        Boolean(ent.closed) ||
        (pts.length >= 3 && pointsClose(pts[0], pts[pts.length - 1], 1e-4));

      const dense: Point2D[] = [transformFn(pts[0])];
      const segCount = rawIsClosed ? pts.length : pts.length - 1;
      for (let idx = 0; idx < segCount; idx++) {
        const p1 = pts[idx];
        const p2 = pts[(idx + 1) % pts.length];
        if (idx === pts.length - 1 && pointsClose(p1, p2, 1e-4)) continue;
        const bulge = bulges[idx] ?? 0;
        const arcPts = tessellateBulgeSegment(p1, p2, bulge).map(transformFn);
        dense.push(...arcPts);
      }

      if (rawIsClosed && dense.length >= 3) {
        if (pointsClose(dense[0], dense[dense.length - 1], 1e-4)) {
          dense.pop();
        }
        const area = Math.abs(polygonSignedArea(dense));
        const bbox = computeBBox(dense);
        if (bbox) {
          recordEntity("LWPOLYLINE", layer, dense, {
            layer,
            polygon: dense,
            areaUnits2: area,
            bbox,
            reconstructed: false,
          });
        }
      } else {
        recordEntity("LWPOLYLINE", layer, dense);
      }
      return;
    }

    if (ent.type === "CIRCLE" && ent.center && (ent.radius ?? 0) > 0) {
      const r = ent.radius!;
      const sampledLocal = sampleCircle(ent.center, r, 72);
      const sampled = sampledLocal.map(transformFn);
      const area = Math.abs(polygonSignedArea(sampled));
      // When uniformly scaled, exact pi * (r * scale)^2 matches 72-gon within 0.1%; preserve exactness for pure uniform transforms
      const exactScaledArea =
        Math.PI * r * r * uniformScaleEstimate * uniformScaleEstimate;
      const finalArea =
        Math.abs(area - exactScaledArea) / (exactScaledArea || 1) < 0.02
          ? exactScaledArea
          : area;
      const bbox = computeBBox(sampled);
      if (bbox) {
        recordEntity("CIRCLE", layer, sampled, {
          layer,
          polygon: sampled,
          areaUnits2: finalArea,
          bbox,
          reconstructed: false,
        });
      }
      return;
    }

    if (
      ent.type === "ELLIPSE" &&
      ent.center &&
      ent.majorEndpoint &&
      (ent.minorRatio ?? 0) > 0
    ) {
      const start = ent.startParam ?? 0;
      const end = ent.endParam ?? Math.PI * 2;
      const isFull = Math.abs(end - start) >= Math.PI * 2 - 1e-3;
      const sampled = sampleEllipse(
        ent.center,
        ent.majorEndpoint,
        ent.minorRatio!,
        start,
        end,
        isFull
      ).map(transformFn);

      if (isFull && sampled.length >= 3) {
        const majorLen = Math.hypot(ent.majorEndpoint.x, ent.majorEndpoint.y);
        const minorLen = majorLen * ent.minorRatio!;
        const exactArea =
          Math.PI *
          majorLen *
          minorLen *
          uniformScaleEstimate *
          uniformScaleEstimate;
        const polyArea = Math.abs(polygonSignedArea(sampled));
        const finalArea =
          Math.abs(polyArea - exactArea) / (exactArea || 1) < 0.02
            ? exactArea
            : polyArea;
        const bbox = computeBBox(sampled);
        if (bbox) {
          recordEntity("ELLIPSE", layer, sampled, {
            layer,
            polygon: sampled,
            areaUnits2: finalArea,
            bbox,
            reconstructed: false,
          });
        }
      } else {
        recordEntity("ELLIPSE", layer, sampled);
      }
      return;
    }

    if (ent.type === "LINE" && ent.startPoint && ent.endPoint) {
      const pts = [transformFn(ent.startPoint), transformFn(ent.endPoint)];
      recordEntity("LINE", layer, pts);
      return;
    }

    if (
      ent.type === "ARC" &&
      ent.center &&
      (ent.radius ?? 0) > 0 &&
      ent.startAngleDeg !== undefined &&
      ent.endAngleDeg !== undefined
    ) {
      const pts = sampleArc(
        ent.center,
        ent.radius!,
        ent.startAngleDeg,
        ent.endAngleDeg
      ).map(transformFn);
      recordEntity("ARC", layer, pts);
      return;
    }

    if (ent.type === "SPLINE") {
      const ctrl = ent.controlPoints ?? [];
      const fit = ent.fitPoints ?? [];
      const knots = ent.knots ?? [];
      let pts: Point2D[] = [];
      if (ctrl.length >= 2 && knots.length > 0) {
        pts = evaluateBSpline(ctrl, ent.degree ?? 3, knots).map(transformFn);
      } else if (fit.length >= 2) {
        pts = fit.map(transformFn);
      } else if (ctrl.length >= 2) {
        pts = ctrl.map(transformFn);
      }
      if (pts.length >= 2) {
        const isClosed =
          Boolean(ent.closed) ||
          (pts.length >= 3 && pointsClose(pts[0], pts[pts.length - 1], 1e-4));
        if (isClosed && pts.length >= 3) {
          if (pointsClose(pts[0], pts[pts.length - 1], 1e-4)) pts.pop();
          const area = Math.abs(polygonSignedArea(pts));
          const bbox = computeBBox(pts);
          if (bbox) {
            recordEntity("SPLINE", layer, pts, {
              layer,
              polygon: pts,
              areaUnits2: area,
              bbox,
              reconstructed: false,
            });
            return;
          }
        }
        recordEntity("SPLINE", layer, pts);
      }
    }
  };

  for (const ent of doc.entities) {
    expandEntity(ent, null, (p) => p, 1, 0);
  }

  // Reconstruct closed loops per layer from exploded LINE / ARC / open polyline entities
  const loopTolerance =
    appliedUnit === "m" || appliedUnit === "ft" ? 1e-4 : 1e-2;
  const layerOpenCount: Record<string, number> = {};
  const layerReconstructedCount: Record<string, number> = {};

  const chainsByLayer = new Map<string, Point2D[][]>();
  for (const ch of openChains) {
    const list = chainsByLayer.get(ch.layer) ?? [];
    list.push(ch.points);
    chainsByLayer.set(ch.layer, list);
  }

  for (const [layer, chains] of chainsByLayer.entries()) {
    const { closedLoops, remainingOpen } = reconstructClosedLoopsFromChains(
      chains,
      loopTolerance
    );
    layerOpenCount[layer] = remainingOpen.length;
    layerReconstructedCount[layer] = closedLoops.length;
    for (const loop of closedLoops) {
      const area = Math.abs(polygonSignedArea(loop));
      const bbox = computeBBox(loop);
      if (bbox && area > 1e-9) {
        closedShapes.push({
          layer,
          polygon: loop,
          areaUnits2: area,
          bbox,
          reconstructed: true,
        });
      }
    }
  }

  const activeShapes = closedShapes.filter((s) => !excludedSet.has(s.layer));
  const activeLayerNames = Array.from(allLayers).filter(
    (name) => !excludedSet.has(name)
  );

  let overallBBox: BBox | null = null;
  for (const layerName of activeLayerNames) {
    overallBBox = mergeBBox(overallBBox, layerBBoxes[layerName] ?? null);
  }

  const boundingWidthInUnit = overallBBox
    ? Math.max(0, overallBBox.maxX - overallBBox.minX)
    : 0;
  const boundingHeightInUnit = overallBBox
    ? Math.max(0, overallBBox.maxY - overallBBox.minY)
    : 0;
  const boundingAreaM2 =
    boundingWidthInUnit * boundingHeightInUnit * areaScaleToM2;

  const { netAreaUnits2, grossAreaUnits2, cutoutCount } =
    computeNestingNetArea(activeShapes);
  const netAreaM2 = netAreaUnits2 * areaScaleToM2;
  const grossAreaM2 = grossAreaUnits2 * areaScaleToM2;

  const layers: DxfLayerSummary[] = Array.from(allLayers)
    .sort()
    .map((name) => {
      const shapesInLayer = closedShapes.filter((s) => s.layer === name);
      const layerStats = computeNestingNetArea(shapesInLayer);
      const lb = layerBBoxes[name] ?? null;
      const w = lb ? Math.max(0, lb.maxX - lb.minX) : 0;
      const h = lb ? Math.max(0, lb.maxY - lb.minY) : 0;
      return {
        name,
        entityCount: layerEntityCounts[name] || 0,
        closedLoopCount: shapesInLayer.length,
        reconstructedLoopCount: layerReconstructedCount[name] || 0,
        openEntityCount: layerOpenCount[name] || 0,
        netAreaM2: round6(layerStats.netAreaUnits2 * areaScaleToM2),
        grossAreaM2: round6(layerStats.grossAreaUnits2 * areaScaleToM2),
        boundingAreaM2: round6(w * h * areaScaleToM2),
        widthInUnit: round4(w),
        heightInUnit: round4(h),
      };
    });

  const totalOpenActive = activeLayerNames.reduce(
    (sum, name) => sum + (layerOpenCount[name] || 0),
    0
  );
  const totalReconstructedActive = activeShapes.filter(
    (s) => s.reconstructed
  ).length;
  const totalActiveEntities = activeLayerNames.reduce(
    (sum, name) => sum + (layerEntityCounts[name] || 0),
    0
  );

  if (activeShapes.length === 0 && totalActiveEntities > 0) {
    warnings.push(
      "No se detectaron contornos cerrados; puedes usar el área envolvente (ancho × alto) o revisar las capas activas."
    );
  }

  return {
    detectedUnit: doc.detectedUnit,
    appliedUnit,
    scaleToMeters,
    netAreaM2: round6(netAreaM2),
    grossAreaM2: round6(grossAreaM2),
    boundingAreaM2: round6(boundingAreaM2),
    boundingWidthM: round4(boundingWidthInUnit * scaleToMeters),
    boundingHeightM: round4(boundingHeightInUnit * scaleToMeters),
    boundingWidthInUnit: round4(boundingWidthInUnit),
    boundingHeightInUnit: round4(boundingHeightInUnit),
    entityCount: totalActiveEntities,
    closedLoopCount: activeShapes.length,
    reconstructedLoopCount: totalReconstructedActive,
    cutoutCount,
    openEntityCount: totalOpenActive,
    entityBreakdown,
    layers,
    activeLayers: activeLayerNames,
    warnings,
  };
}

export function analyzeDxfContent(
  content: string,
  options: DxfAnalyzeOptions = {}
): DxfAnalysisResult {
  const parsed = parseDxfDocument(content);
  return analyzeParsedDxf(parsed, options);
}

export const DEFAULT_SHEET_WIDTH_CM = 122;
export const DEFAULT_SHEET_HEIGHT_CM = 244;

export interface SheetConsumptionResult {
  designAreaM2: number;
  designAreaCm2: number;
  sheetWidthCm: number;
  sheetHeightCm: number;
  sheetAreaCm2: number;
  sheetFractionPerPiece: number;
  sheetPercentagePerPiece: number;
  totalSheets: number;
}

export function m2ToCm2(areaM2: number): number {
  return Math.round(areaM2 * 10000 * 100) / 100;
}

export const WHOLE_UNIT_SNAP_TOLERANCE = 0.005;

/**
 * Rounds a material consumption quantity to 4 decimals and snaps values
 * within `tolerance` (default ±0.005) of any positive integer (>= 1) to that
 * exact integer so recurring fraction artifacts (e.g. 0.0833 * 12 = 0.9996)
 * do not leave phantom residual inventory.
 */
export function snapNearWholeQuantity(
  value: number,
  tolerance = WHOLE_UNIT_SNAP_TOLERANCE
): number {
  const clean = Math.max(0, value);
  const nearest = Math.round(clean);
  if (nearest >= 1 && Math.abs(clean - nearest) <= tolerance) {
    return nearest;
  }
  return round4(clean);
}

/**
 * Computes exact sheet fraction required from a standard sheet (e.g. 122x244 cm = 29,768 cm²)
 * given the DXF area for 1 piece (in m²) and the number of pieces to produce.
 */
export function calculateSheetConsumption(params: {
  designAreaM2: number;
  sheetWidthCm: number;
  sheetHeightCm: number;
  pieceQuantity: number;
}): SheetConsumptionResult {
  const designAreaM2 = Math.max(0, params.designAreaM2);
  const designAreaCm2 = m2ToCm2(designAreaM2);
  const sheetWidthCm = Math.max(0, params.sheetWidthCm);
  const sheetHeightCm = Math.max(0, params.sheetHeightCm);
  const sheetAreaCm2 = Math.round(sheetWidthCm * sheetHeightCm * 100) / 100;
  const qty = Math.max(1, params.pieceQuantity);

  if (sheetAreaCm2 <= 0 || designAreaCm2 <= 0) {
    return {
      designAreaM2: round6(designAreaM2),
      designAreaCm2,
      sheetWidthCm,
      sheetHeightCm,
      sheetAreaCm2,
      sheetFractionPerPiece: 0,
      sheetPercentagePerPiece: 0,
      totalSheets: 0,
    };
  }

  const exactFraction = designAreaCm2 / sheetAreaCm2;
  return {
    designAreaM2: round6(designAreaM2),
    designAreaCm2,
    sheetWidthCm,
    sheetHeightCm,
    sheetAreaCm2,
    sheetFractionPerPiece: snapNearWholeQuantity(exactFraction),
    sheetPercentagePerPiece: Math.round(exactFraction * 100 * 100) / 100,
    totalSheets: snapNearWholeQuantity(exactFraction * qty),
  };
}
