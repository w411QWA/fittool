import { METERS_PER_DEG_LAT, computeDistanceMeters, metersPerDegLng } from "./geo.js";

function shapePoint(center, xMeters, yMeters, angleDeg) {
  const rad = ((angleDeg || 0) * Math.PI) / 180;
  const rx = xMeters * Math.cos(rad) - yMeters * Math.sin(rad);
  const ry = xMeters * Math.sin(rad) + yMeters * Math.cos(rad);
  return {
    lat: center.lat + ry / METERS_PER_DEG_LAT,
    lng: center.lng + rx / metersPerDegLng(center.lat),
  };
}

function pushLine(out, x1, y1, x2, y2, step, center, angle) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  const segs = Math.max(1, Math.round(len / step));
  for (let i = 1; i <= segs; i++) {
    const t = i / segs;
    out.push(shapePoint(center, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, angle));
  }
}

function pushArc(out, cx, cy, r, aStart, aEnd, step, center, angle) {
  const arcLen = Math.abs(aEnd - aStart) * r;
  const segs = Math.max(2, Math.round(arcLen / step));
  const dir = aEnd >= aStart ? 1 : -1;
  for (let i = 1; i <= segs; i++) {
    const a = aStart + (Math.abs(aEnd - aStart) * dir * i) / segs;
    out.push(shapePoint(center, cx + r * Math.cos(a), cy + r * Math.sin(a), angle));
  }
}

export function buildTrackPoints(center, straight, radius, step, angle) {
  const half = Math.max(0, straight) / 2;
  const pts = [shapePoint(center, half, -radius, angle)];
  pushLine(pts, half, -radius, -half, -radius, step, center, angle);
  pushArc(pts, -half, 0, radius, (Math.PI * 3) / 2, Math.PI / 2, step, center, angle);
  pushLine(pts, -half, radius, half, radius, step, center, angle);
  pushArc(pts, half, 0, radius, Math.PI / 2, -Math.PI / 2, step, center, angle);
  return pts;
}

export function buildCirclePoints(center, radius, step, angle) {
  const count = Math.max(16, Math.round((Math.PI * 2 * radius) / step));
  const pts = [];
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2;
    pts.push(shapePoint(center, radius * Math.cos(a), radius * Math.sin(a), angle));
  }
  pts.push({ lat: pts[0].lat, lng: pts[0].lng });
  return pts;
}

export function buildEllipsePoints(center, a, b, step, angle) {
  const safeB = Number.isFinite(b) && b > 0 ? b : 50;
  const perim =
    Math.PI * ((a + safeB) * 3 - Math.sqrt((3 * a + safeB) * (a + 3 * safeB)));
  const count = Math.max(16, Math.round(perim / step));
  const pts = [];
  for (let i = 0; i < count; i++) {
    const t = (i / count) * Math.PI * 2;
    pts.push(shapePoint(center, a * Math.cos(t), safeB * Math.sin(t), angle));
  }
  pts.push({ lat: pts[0].lat, lng: pts[0].lng });
  return pts;
}

export function readShapeParams() {
  const num = (id, fb) => {
    const v = parseFloat(document.getElementById(id)?.value);
    return Number.isFinite(v) && v > 0 ? v : fb;
  };
  return {
    type: document.getElementById("shapeType")?.value || "track",
    straight: num("shapeStraight", 84.4),
    radius: num("shapeRadius", 36.5),
    circleR: num("shapeCircleR", 60),
    ellipseA: num("shapeEllipseA", 80),
    ellipseB: num("shapeEllipseB", 50),
    angle: parseFloat(document.getElementById("shapeAngle")?.value) || 0,
    step: Math.max(1, num("shapeStep", 5)),
  };
}

export function shapePerimeter(p) {
  if (p.type === "circle") return Math.PI * 2 * p.circleR;
  if (p.type === "ellipse") {
    return (
      Math.PI *
      ((p.ellipseA + p.ellipseB) * 3 -
        Math.sqrt((3 * p.ellipseA + p.ellipseB) * (p.ellipseA + 3 * p.ellipseB)))
    );
  }
  return p.straight * 2 + Math.PI * 2 * p.radius;
}

export function buildPointsForShape(params, center, angle) {
  if (params.type === "circle") {
    return buildCirclePoints(center, params.circleR, params.step, angle);
  }
  if (params.type === "ellipse") {
    return buildEllipsePoints(center, params.ellipseA, params.ellipseB, params.step, angle);
  }
  return buildTrackPoints(center, params.straight, params.radius, params.step, angle);
}

export function initShapes(ctx) {
  const { map, editor, updateMessage } = ctx;

  function updateShapeInfo() {
    const infoEl = document.getElementById("shapeInfo");
    if (!infoEl) return;
    const params = readShapeParams();
    const perim = shapePerimeter(params);
    const lapsPerKm = perim > 0 ? Math.round((1000 / perim) * 10) / 10 : 0;
    const label =
      params.type === "circle" ? "圆形" : params.type === "ellipse" ? "椭圆" : "标准跑道";
    infoEl.textContent = `${label}：单圈约 ${Math.round(perim)} 米（1 公里约 ${lapsPerKm} 圈），点间距 ${params.step} 米`;
  }

  function applyShape() {
    const params = readShapeParams();
    const atCenter = document.getElementById("shapeAtCenter")?.checked !== false;
    const pts = editor.getPoints();
    const anchor =
      atCenter || pts.length === 0
        ? { lat: map.getCenter().lat, lng: map.getCenter().lng }
        : { lat: pts[pts.length - 1].lat, lng: pts[pts.length - 1].lng };

    const generated = buildPointsForShape(params, anchor, params.angle);
    if (generated.length < 2) {
      updateMessage("形状参数太小，生成失败", true);
      return;
    }

    editor.applyGeneratedShape(generated, params, anchor, atCenter);
    const distM = computeDistanceMeters(editor.getPoints());
    map.fitBounds(L.latLngBounds(editor.getPoints()).pad(0.25));

    const panel = document.getElementById("shapePanel");
    if (panel) panel.style.display = "none";
    const label =
      params.type === "circle" ? "圆形" : params.type === "ellipse" ? "椭圆" : "标准跑道";
    updateMessage(
      `已生成${label}：${editor.getPoints().length} 个点，单圈约 ${(distM / 1000).toFixed(2)} 公里`
    );
  }

  const shapeBtn = document.getElementById("shapeBtn");
  const shapePanel = document.getElementById("shapePanel");
  if (shapeBtn && shapePanel) {
    shapeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = shapePanel.style.display === "none";
      shapePanel.style.display = willOpen ? "block" : "none";
      if (willOpen) updateShapeInfo();
      ["settingsPanel", "savedPanel", "savePathPanel"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = "none";
      });
    });
  }

  [
    "shapeType",
    "shapeStraight",
    "shapeRadius",
    "shapeCircleR",
    "shapeEllipseA",
    "shapeEllipseB",
    "shapeStep",
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("input", updateShapeInfo);
    el.addEventListener("change", () => {
      updateShapeInfo();
      if (id === "shapeType") {
        const v = el.value;
        const tRow = document.getElementById("shapeTrackRow");
        const cRow = document.getElementById("shapeCircleRow");
        const eRow = document.getElementById("shapeEllipseRow");
        if (tRow) tRow.style.display = v === "track" ? "block" : "none";
        if (cRow) cRow.style.display = v === "circle" ? "block" : "none";
        if (eRow) eRow.style.display = v === "ellipse" ? "block" : "none";
      }
    });
  });

  const applyBtn = document.getElementById("shapeApply");
  if (applyBtn) applyBtn.addEventListener("click", applyShape);

  updateShapeInfo();
}
