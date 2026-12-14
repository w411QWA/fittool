import {
  clampNearChord,
  computeDistanceMeters,
  distToSegM,
  gcj02ToWgs84,
  gcjPointsToWgs84,
  haversineDistance,
  isCollinearTriple,
  lapsText,
  rdpIndices,
  shiftAlongNormal,
  wgs84PointsToGcj,
  wgs84ToGcj02,
} from "./geo.js";
import { basemapIsGcj } from "./basemap.js";
import { buildPointsForShape } from "./shapes.js";

const VTX_MAX = 16;
const SAVED_KEY = "fitSavedRoutes_v1";

export function createMapEditor(map, { updateMessage, markColorUserSet }) {
  let routePoints = [];
  let segmentStartIndex = [0];
  let routeColor = "#3b82f6";

  let lineHalo = null;
  let polyline = null;
  let lineDash = null;
  let lapPreviewLayer = null;
  let routeArrowLayer = null;
  let shapeHandle = null;
  let vtxMarkers = [];

  let isRightDragging = false;
  let isDrawingLeft = false;
  let lastDragPoint = null;
  let activeMode = "pan"; // "pan" | "pick" | "draw" | "edit"
  let drawMode = false;
  let editMode = false;
  let draggingVtx = false;
  let shapeState = null;
  let shapeRotating = null;
  let lastClearedRoute = null;

  function metersPerPx() {
    const center = map.getCenter();
    const pt = map.project(center, map.getZoom());
    return map.distance(center, map.unproject(pt.add([1, 0]), map.getZoom()));
  }

  function routeHitToleranceM() {
    return Math.max(5, metersPerPx() * 8);
  }

  function readLapCount() {
    const v = parseFloat(document.getElementById("lapCount")?.value);
    if (!Number.isFinite(v) || v <= 0) return 1;
    return Math.min(200, Math.max(0.1, Math.round(v * 10) / 10));
  }

  function pointsToWgs84(pts) {
    return basemapIsGcj() ? gcjPointsToWgs84(pts) : (pts || []).slice();
  }

  function keyPointIdx(pts, maxCount = VTX_MAX) {
    const n = pts.length;
    if (n <= 2) return n === 2 ? [0, 1] : [0];
    const limit = Math.max(4, maxCount);
    let eps = Math.max(2, metersPerPx() * 6);
    let idxs = rdpIndices(pts, eps);
    for (let i = 0; i < 8 && idxs.length > limit; i++) {
      eps *= 2;
      idxs = rdpIndices(pts, eps);
    }
    if (idxs.length > limit) {
      const step = (idxs.length - 1) / (limit - 1);
      idxs = Array.from({ length: limit }, (_, k) => idxs[Math.round(k * step)]);
    }
    if (idxs.length < Math.min(4, n)) {
      const count = Math.min(4, n);
      const step = (n - 1) / (count - 1);
      return Array.from({ length: count }, (_, k) => Math.round(k * step));
    }
    return idxs;
  }

  let cachedShownZoom = -1;
  let cachedShownPts = null;

  function shownLatLngs() {
    const n = routePoints.length;
    if (n < 3 || isRightDragging || isDrawingLeft) return routePoints;

    const zoom = map.getZoom();
    if (cachedShownPts && cachedShownZoom === zoom) {
      return cachedShownPts;
    }

    let src = routePoints;
    if (n > 1200) {
      const idxs = rdpIndices(routePoints, Math.max(0.4, metersPerPx() * 0.8));
      if (idxs.length >= Math.max(8, Math.floor(n / 40))) {
        src = idxs.map((i) => routePoints[i]);
      }
    }

    const isClosed =
      haversineDistance(
        routePoints[0].lat,
        routePoints[0].lng,
        routePoints[n - 1].lat,
        routePoints[n - 1].lng
      ) < 3;
    const base = isClosed ? src.slice(0, src.length - 1) : src;
    const m = base.length;
    if (m < 3) return src;

    const catmullRom = (p0, p1, p2, p3, u) => {
      const chord = (a, b) =>
        Math.max(1e-9, Math.sqrt(Math.hypot(b.lat - a.lat, b.lng - a.lng)));
      const t0 = 0;
      const t1 = t0 + chord(p0, p1);
      const t2 = t1 + chord(p1, p2);
      const t3 = t2 + chord(p2, p3);
      const t = t1 + (t2 - t1) * u;
      const lerp = (a, b, ta, tb) => {
        const f = tb - ta > 1e-12 ? (t - ta) / (tb - ta) : 0;
        return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
      };
      const a1 = lerp(p0, p1, t0, t1);
      const a2 = lerp(p1, p2, t1, t2);
      const a3 = lerp(p2, p3, t2, t3);
      const b1 = lerp(a1, a2, t0, t2);
      const b2 = lerp(a2, a3, t1, t3);
      return lerp(b1, b2, t1, t2);
    };

    const reflect = (a, b) => ({ lat: a.lat * 2 - b.lat, lng: a.lng * 2 - b.lng });
    const out = [];
    const segCount = isClosed ? m : m - 1;

    for (let i = 0; i < segCount; i++) {
      const p1 = base[i];
      const p2 = base[(i + 1) % m];
      const p0 = isClosed
        ? base[(i - 1 + m) % m]
        : i > 0
          ? base[i - 1]
          : reflect(p1, p2);
      const p3 = isClosed
        ? base[(i + 2) % m]
        : i + 2 < m
          ? base[i + 2]
          : reflect(p2, p1);

      if (isCollinearTriple(p0, p1, p2) && isCollinearTriple(p1, p2, p3)) {
        out.push({ lat: p1.lat, lng: p1.lng });
        continue;
      }

      const segLen = haversineDistance(p1.lat, p1.lng, p2.lat, p2.lng);
      const maxDev = Math.min(1, Math.max(0.2, segLen * 0.12));
      for (let step = 0; step < 6; step++) {
        out.push(clampNearChord(catmullRom(p0, p1, p2, p3, step / 6), p1, p2, maxDev));
      }
    }

    out.push(isClosed ? { lat: out[0].lat, lng: out[0].lng } : base[m - 1]);
    cachedShownZoom = zoom;
    cachedShownPts = out;
    return out;
  }

  function removeRouteLines() {
    [lineHalo, polyline, lineDash].forEach((l) => l && map.removeLayer(l));
    lineHalo = null;
    polyline = null;
    lineDash = null;
  }

  function removeLapPreviews() {
    if (lapPreviewLayer) {
      map.removeLayer(lapPreviewLayer);
      lapPreviewLayer = null;
    }
  }

  function renderLapPreviews(shownOverride = null) {
    removeLapPreviews();
    if (isRightDragging || isDrawingLeft || draggingVtx || shapeRotating) return;
    if (!routePoints || routePoints.length < 3) return;
    const laps = readLapCount();
    if (laps <= 1) return;

    const shown = shownOverride || shownLatLngs();
    const totalCeil = Math.min(Math.ceil(laps - 1e-9), 10);
    const step = Math.min(1.5, 1.2 / Math.max(1, totalCeil - 1));
    const color = routeColor || "#ff5722";
    const group = L.layerGroup();

    for (let i = 1; i < totalCeil; i++) {
      const rem = Math.min(1, laps - i);
      if (rem <= 0.02) break;
      const pts =
        rem >= 0.999 ? shown : shown.slice(0, Math.max(2, Math.round(shown.length * rem)));
      const offset = step * (i - (totalCeil - 1) / 2);
      group.addLayer(
        L.polyline(shiftAlongNormal(pts, offset, i * 0.35), {
          color,
          weight: 2,
          opacity: 0.55,
          dashArray: "4,4",
          interactive: false,
        })
      );
    }
    lapPreviewLayer = group.addTo(map);
  }

  function syncRouteLines() {
    cachedShownPts = null;
    if (routePoints.length < 2) {
      removeRouteLines();
      removeLapPreviews();
      return;
    }
    const shown = shownLatLngs();
    const color = routeColor || "#ff5722";

    if (!lineHalo) {
      lineHalo = L.polyline(shown, {
        color: "#ffffff",
        weight: 8,
        opacity: 0.95,
        interactive: false,
      }).addTo(map);
    } else {
      lineHalo.setLatLngs(shown);
    }

    if (!polyline) {
      polyline = L.polyline(shown, { color, weight: 4, opacity: 1, interactive: false }).addTo(map);
    } else {
      polyline.setLatLngs(shown);
      polyline.setStyle({ color });
    }

    if (!lineDash) {
      lineDash = L.polyline(shown, {
        color,
        weight: 3,
        opacity: 0.9,
        dashArray: "7,7",
        interactive: false,
        className: "route-dash",
      }).addTo(map);
    } else {
      lineDash.setLatLngs(shown);
      lineDash.setStyle({ color });
    }
    renderLapPreviews(shown);
  }

  function renderRouteArrows(shownOverride = null) {
    if (routeArrowLayer) {
      map.removeLayer(routeArrowLayer);
      routeArrowLayer = null;
    }
    const shown = shownOverride || shownLatLngs();
    if (shown.length < 3) return;

    const cum = [0];
    for (let i = 1; i < shown.length; i++) {
      cum.push(
        cum[i - 1] + haversineDistance(shown[i - 1].lat, shown[i - 1].lng, shown[i].lat, shown[i].lng)
      );
    }
    const total = cum[shown.length - 1];
    if (!(total > 0)) return;

    routeArrowLayer = L.layerGroup().addTo(map);
    const color = routeColor || "#ff5722";
    for (const frac of [0.25, 0.5, 0.75]) {
      const target = total * frac;
      let idx = 0;
      while (idx + 2 < shown.length && cum[idx + 1] < target) idx++;
      const seg = Math.max(1e-6, cum[idx + 1] - cum[idx]);
      const t = (target - cum[idx]) / seg;
      const a = shown[idx];
      const b = shown[idx + 1];
      const pt = { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
      const pa = map.latLngToContainerPoint([a.lat, a.lng]);
      const pb = map.latLngToContainerPoint([b.lat, b.lng]);
      const deg = (Math.atan2(pb.y - pa.y, pb.x - pa.x) * 180) / Math.PI;
      L.marker([pt.lat, pt.lng], {
        icon: L.divIcon({
          className: "",
          iconSize: [18, 18],
          iconAnchor: [9, 9],
          html: `<div style="width:18px;height:18px;transform:rotate(${deg.toFixed(1)}deg)"><svg viewBox="0 0 16 16" style="width:18px;height:18px;fill:none;stroke:${color};stroke-width:3;stroke-linecap:round;stroke-linejoin:round;filter:drop-shadow(0 0 2px rgba(255,255,255,.9))"><path d="M5.5 3.5 10 8l-4.5 4.5"></path></svg></div>`,
        }),
        interactive: false,
        keyboard: false,
        zIndexOffset: 300,
      }).addTo(routeArrowLayer);
    }
  }

  function vtxIcon(isEnd, isStart, offsetEnd) {
    const color = routeColor || "#ff5722";
    if (isStart || isEnd) {
      const text = isStart ? "起" : "终";
      const badge = `width:22px;height:22px;border-radius:50%;background:${color};color:#fff;font-size:11px;font-weight:700;line-height:22px;text-align:center;box-shadow:0 0 0 2px rgba(255,255,255,.92),0 1px 4px rgba(0,0,0,.35);box-sizing:border-box`;
      if (offsetEnd) {
        return L.divIcon({
          className: "",
          iconSize: [22, 22],
          iconAnchor: [11, 11],
          html: `<div style="position:relative;width:22px;height:22px"><div style="position:absolute;left:6px;top:6px;width:10px;height:10px;border-radius:50%;background:#fff;border:2px solid ${color};box-sizing:border-box"></div><div style="position:absolute;left:15px;top:-15px;${badge}">${text}</div></div>`,
        });
      }
      return L.divIcon({
        className: "",
        iconSize: [22, 22],
        iconAnchor: [11, 11],
        html: `<div style="${badge}">${text}</div>`,
      });
    }
    return L.divIcon({
      className: "",
      iconSize: [12, 12],
      iconAnchor: [6, 6],
      html: `<div style="width:12px;height:12px;border-radius:50%;background:#fff;border:2px solid ${color};box-shadow:0 0 0 1px rgba(15,23,42,.22);box-sizing:border-box"></div>`,
    });
  }

  function deleteVtx(index) {
    if (routePoints.length <= 1) {
      routePoints = [];
      segmentStartIndex = [0];
    } else {
      routePoints.splice(index, 1);
      segmentStartIndex = segmentStartIndex
        .map((s) => (s > index ? s - 1 : s))
        .filter((s, i, arr) => s >= 0 && s < routePoints.length && (i === 0 || s > arr[i - 1]));
      if (!segmentStartIndex.length) segmentStartIndex = [0];
    }
    syncRouteLines();
    updateMessage(`已删除 1 个点，剩 ${routePoints.length} 点`);
    updateDistanceInfo();
    updateDrawStatus();
  }

  function renderVtx() {
    vtxMarkers.forEach((m) => map.removeLayer(m));
    vtxMarkers = [];
    const n = routePoints.length;
    if (!n) return;

    const idxs = keyPointIdx(routePoints, VTX_MAX).filter((i) => routePoints[i]);
    idxs.forEach((ptIdx, listIdx) => {
      const pt = routePoints[ptIdx];
      if (!pt || !isFinite(pt.lat) || !isFinite(pt.lng)) return;
      const isStart = listIdx === 0;
      const isEnd = listIdx === idxs.length - 1 && ptIdx === n - 1;
      let offsetEnd = false;
      if (isEnd && !isStart && n > 2) {
        offsetEnd =
          haversineDistance(routePoints[0].lat, routePoints[0].lng, routePoints[n - 1].lat, routePoints[n - 1].lng) <
          12;
      }

      const marker = L.marker([pt.lat, pt.lng], {
        icon: vtxIcon(ptIdx === n - 1, isStart, offsetEnd),
        draggable: editMode,
        interactive: editMode,
        keyboard: false,
        zIndexOffset: 400,
      }).addTo(map);

      if (editMode) {
        let wasDragged = false;
        marker.on("dragstart", () => {
          if (mouseUpResetTimer) {
            clearTimeout(mouseUpResetTimer);
            mouseUpResetTimer = null;
          }
          wasDragged = true;
          draggingVtx = true;
        });
        marker.on("drag", (ev) => {
          const ll = ev.target.getLatLng();
          routePoints[ptIdx] = { lat: ll.lat, lng: ll.lng };
          syncRouteLines();
          updateDistanceInfo();
        });
        marker.on("dragend", () => {
          draggingVtx = false;
          setTimeout(() => {
            wasDragged = false;
            syncRouteLines();
            renderVtx();
            updateDistanceInfo();
          }, 60);
        });
        marker.on("click", (ev) => {
          if (ev.originalEvent) L.DomEvent.stopPropagation(ev.originalEvent);
          if (!wasDragged) deleteVtx(ptIdx);
        });
      }
      vtxMarkers.push(marker);
    });
  }

  function renderShapeHandle() {
    if (shapeHandle) {
      map.removeLayer(shapeHandle);
      shapeHandle = null;
    }
    if (!editMode || !routePoints || routePoints.length < 2) return;

    const center =
      shapeState && shapeState.active
        ? shapeState.center
        : L.latLngBounds(routePoints.map((p) => [p.lat, p.lng])).getCenter();
    const color = routeColor || "#ff5722";

    shapeHandle = L.marker([center.lat, center.lng], {
      icon: L.divIcon({
        className: "",
        iconSize: [34, 34],
        iconAnchor: [17, 17],
        html: `<div style="width:34px;height:34px;border-radius:50%;background:rgba(255,255,255,.94);border:2px solid ${color};box-shadow:0 2px 8px rgba(0,0,0,.3);display:flex;align-items:center;justify-content:center;cursor:move"><svg viewBox="0 0 24 24" style="width:20px;height:20px;fill:none;stroke:${color};stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/></svg></div>`,
      }),
      draggable: true,
      keyboard: false,
      zIndexOffset: 700,
    }).addTo(map);

    let lastPos = { lat: center.lat, lng: center.lng };
    shapeHandle.on("dragstart", () => {
      draggingVtx = true;
      lastPos = { lat: shapeHandle.getLatLng().lat, lng: shapeHandle.getLatLng().lng };
    });
    shapeHandle.on("drag", (ev) => {
      const cur = ev.target.getLatLng();
      const dLat = cur.lat - lastPos.lat;
      const dLng = cur.lng - lastPos.lng;
      lastPos = { lat: cur.lat, lng: cur.lng };
      routePoints = routePoints.map((p) => ({ lat: p.lat + dLat, lng: p.lng + dLng }));
      if (shapeState && shapeState.active) {
        shapeState.center = { lat: cur.lat, lng: cur.lng };
      }
      syncRouteLines();
      vtxMarkers.forEach((m) => {
        const ll = m.getLatLng();
        m.setLatLng([ll.lat + dLat, ll.lng + dLng]);
      });
      if (routeArrowLayer) {
        routeArrowLayer.eachLayer((l) => {
          const ll = l.getLatLng();
          l.setLatLng([ll.lat + dLat, ll.lng + dLng]);
        });
      }
      updateDistanceInfo();
    });
    shapeHandle.on("dragend", () => {
      draggingVtx = false;
      updateDrawStatus();
      updateMessage("路线已整体平移，圈数和形状没变。");
    });
    shapeHandle.on("click", (ev) => {
      if (ev.originalEvent) L.DomEvent.stopPropagation(ev.originalEvent);
    });
  }

  function updateDistanceInfo() {
    const infoEl = document.getElementById("distanceInfo");
    const kpiTotal = document.getElementById("kpiTotalKm");
    const kpiLap = document.getElementById("kpiLapKm");
    const kpiLaps = document.getElementById("kpiLaps");
    const kpiPts = document.getElementById("kpiPts");

    const laps = readLapCount();
    if (kpiLaps) kpiLaps.textContent = lapsText(laps);
    if (kpiPts) kpiPts.textContent = String(routePoints.length);

    if (!routePoints || routePoints.length < 2) {
      if (infoEl) infoEl.textContent = "总距离约：0.00 公里";
      if (kpiTotal) kpiTotal.textContent = "0.00";
      if (kpiLap) kpiLap.textContent = "0.00";
      return;
    }
    const baseM = computeDistanceMeters(routePoints);
    const baseKm = baseM / 1000;
    if (kpiLap) kpiLap.textContent = baseKm.toFixed(2);

    const tgtKm = parseFloat(document.getElementById("tgtDistance")?.value);
    if (Number.isFinite(tgtKm) && tgtKm > 0.2 && baseKm > 0) {
      const calcLaps = Math.min(200, Math.max(0.1, Math.ceil((((tgtKm * 1000) / baseM) - 1e-6) * 10) / 10));
      if (kpiTotal) kpiTotal.textContent = (baseKm * calcLaps).toFixed(2);
      if (kpiLaps) kpiLaps.textContent = lapsText(calcLaps);
      if (infoEl) {
        infoEl.textContent = `总距离约：${(baseKm * calcLaps).toFixed(2)} 公里（目标 ${tgtKm} 公里 · ${lapsText(calcLaps)} 圈）`;
      }
      return;
    }
    const totalKm = baseKm * laps;
    if (kpiTotal) kpiTotal.textContent = totalKm.toFixed(2);
    if (infoEl) {
      infoEl.textContent =
        laps !== 1
          ? `总距离约：${totalKm.toFixed(2)} 公里（单圈 ${baseKm.toFixed(2)} 公里 × ${lapsText(laps)} 圈）`
          : `总距离约：${baseKm.toFixed(2)} 公里`;
    }
  }

  function updateDrawStatus() {
    const distEl = document.getElementById("drawDist");
    const cntEl = document.getElementById("drawCount");
    const lastEl = document.getElementById("drawLast");

    if (!routePoints.length) {
      if (distEl) distEl.textContent = "0 米";
      if (cntEl) cntEl.textContent = "0";
      if (lastEl) lastEl.textContent = "—";
      vtxMarkers.forEach((m) => map.removeLayer(m));
      vtxMarkers = [];
      if (routeArrowLayer) {
        map.removeLayer(routeArrowLayer);
        routeArrowLayer = null;
      }
      removeLapPreviews();
      if (shapeHandle) {
        map.removeLayer(shapeHandle);
        shapeHandle = null;
      }
      return;
    }

    const d = computeDistanceMeters(routePoints);
    if (distEl) distEl.textContent = d >= 1000 ? `${(d / 1000).toFixed(2)} 公里` : `${Math.round(d)} 米`;
    if (cntEl) cntEl.textContent = String(routePoints.length);
    const tail = routePoints[routePoints.length - 1];
    if (lastEl && tail) lastEl.textContent = `${tail.lat.toFixed(5)}, ${tail.lng.toFixed(5)}`;

    if (!isRightDragging && !isDrawingLeft && !shapeRotating) {
      renderVtx();
      renderRouteArrows();
      renderShapeHandle();
    }
  }

  function beginSegment() {
    segmentStartIndex.push(routePoints.length);
  }

  function addRoutePoint(latlng, force = false) {
    if (!force && lastDragPoint) {
      if (haversineDistance(lastDragPoint.lat, lastDragPoint.lng, latlng.lat, latlng.lng) < 3) {
        return;
      }
    }
    lastClearedRoute = null;
    lastDragPoint = latlng;
    if (shapeState) shapeState.active = false;
    routePoints.push({ lat: latlng.lat, lng: latlng.lng });
    syncRouteLines();
    updateMessage(`已添加点数：${routePoints.length}`);
    updateDistanceInfo();
    updateDrawStatus();
    syncShapeTuneBar();
  }

  function nearAnyPoint(latlng, minMeters) {
    return routePoints.some(
      (p) => haversineDistance(latlng.lat, latlng.lng, p.lat, p.lng) < minMeters
    );
  }

  function nearestRouteDistM(latlng) {
    if (routePoints.length < 2) return Infinity;
    let best = Infinity;
    for (let i = 0; i + 1 < routePoints.length; i++) {
      const d = distToSegM(latlng, routePoints[i], routePoints[i + 1]);
      if (d < best) best = d;
    }
    return best;
  }

  function angleToCenter(latlng, center) {
    const p = map.latLngToContainerPoint(latlng);
    const c = map.latLngToContainerPoint([center.lat, center.lng]);
    return (Math.atan2(p.y - c.y, p.x - c.x) * 180) / Math.PI;
  }

  function rebuildShape(angle) {
    if (!shapeState) return;
    const pts = buildPointsForShape(shapeState.params, shapeState.center, angle);
    if (pts.length < 2) return;
    shapeState.angle = angle;
    routePoints = pts;
    segmentStartIndex = [0];
    lastDragPoint = routePoints[routePoints.length - 1];
    syncRouteLines();
    const angleEl = document.getElementById("shapeAngle");
    if (angleEl) angleEl.value = String(((Math.round(angle) % 360) + 360) % 360);
    updateDistanceInfo();
    updateDrawStatus();
  }

  function syncShapeTuneBar() {
    const bar = document.getElementById("shapeTuneBar");
    if (!bar) return;
    const visible = Boolean(editMode && shapeState && shapeState.active && routePoints.length >= 2);
    bar.style.display = visible ? "flex" : "none";
  }

  // Map mouse interactions
  map.on("click", (e) => {
    if (draggingVtx) return;
    if (activeMode !== "pick") return;
    if (nearAnyPoint(e.latlng, 2.5)) return;
    const nearLine = routePoints.length >= 2 && nearestRouteDistM(e.latlng) <= routeHitToleranceM();
    beginSegment();
    addRoutePoint(e.latlng, true);
    if (nearLine) {
      updateMessage(`已接上下一个点（共 ${routePoints.length} 点）；要拖动调整请切到「编辑」模式`);
    }
  });

  map.on("contextmenu", (e) => {
    if (e.originalEvent) e.originalEvent.preventDefault();
  });

  let mouseUpResetTimer = null;

  map.on("mousedown", (e) => {
    if (mouseUpResetTimer) {
      clearTimeout(mouseUpResetTimer);
      mouseUpResetTimer = null;
    }
    if (!e.originalEvent) return;
    const btn = e.originalEvent.button;
    if (btn === 2) {
      if (editMode && shapeState && shapeState.active) {
        shapeRotating = {
          startAngle: shapeState.angle,
          startRad: angleToCenter(e.latlng, shapeState.center),
        };
        updateMessage("按住右键绕中心拖动，可以转动形状角度；松开结束。");
        return;
      }
      shapeState = null;
      isRightDragging = true;
      lastDragPoint = null;
      beginSegment();
      addRoutePoint(e.latlng);
    } else if (btn === 0 && drawMode) {
      isDrawingLeft = true;
      lastDragPoint = null;
      beginSegment();
      addRoutePoint(e.latlng, true);
    }
  });

  map.on("mousemove", (e) => {
    if (shapeRotating && shapeState) {
      const curRad = angleToCenter(e.latlng, shapeState.center);
      let delta = curRad - shapeRotating.startRad;
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;
      rebuildShape(shapeRotating.startAngle - delta);
      return;
    }
    if (isRightDragging || (isDrawingLeft && drawMode)) {
      addRoutePoint(e.latlng);
    }
  });

  document.addEventListener("mouseup", () => {
    const wasDrawing = isRightDragging || isDrawingLeft;
    isRightDragging = false;
    isDrawingLeft = false;
    if (shapeRotating) {
      shapeRotating = null;
      updateDrawStatus();
      updateMessage("形状角度已调整，可继续微调或直接生成。");
    }
    if (wasDrawing) {
      syncRouteLines();
      updateDrawStatus();
    }
  });

  window.addEventListener("mouseup", () => {
    if (mouseUpResetTimer) clearTimeout(mouseUpResetTimer);
    mouseUpResetTimer = setTimeout(() => {
      mouseUpResetTimer = null;
      draggingVtx = false;
      isDrawingLeft = false;
    }, 260);
  });

  // Four-state unified toolbar mode: pan | pick | draw | edit
  function setMode(nextMode, silent = false) {
    const valid = ["pan", "pick", "draw", "edit"].includes(nextMode) ? nextMode : "pan";
    activeMode = valid;
    drawMode = valid === "draw";
    editMode = valid === "edit";
    isDrawingLeft = false;

    document.querySelectorAll("[data-map-mode]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-map-mode") === valid);
    });

    const mapEl = document.getElementById("map");
    if (drawMode) {
      map.dragging.disable();
      if (mapEl) mapEl.style.cursor = "crosshair";
    } else {
      map.dragging.enable();
      if (mapEl) mapEl.style.cursor = valid === "pick" ? "cell" : "";
    }

    updateDrawStatus();
    syncShapeTuneBar();

    if (!silent) {
      const hints = {
        pan: "浏览模式：左键自由拖动地图、滚轮缩放（绝不误加点）；按 2 点选、3 画线、4 编辑",
        pick: "点选模式：左键单击地图精准加点，按住右键拖拽也可直接画线",
        draw: "画线模式：按住左键拖拽连续画路线，松手成段（按 Esc 切回浏览）",
        edit: "编辑模式：可拖动圆点调位、点圆点删除、拖中心十字柄整体平移",
      };
      updateMessage(hints[valid]);
    }
  }

  function setDrawMode(enabled) {
    setMode(enabled ? "draw" : "pan");
  }

  function setEditMode(enabled) {
    setMode(enabled ? "edit" : "pan");
  }

  function undoLastPoint() {
    if (!routePoints.length && lastClearedRoute && lastClearedRoute.points.length) {
      routePoints = lastClearedRoute.points.slice();
      segmentStartIndex = lastClearedRoute.segments.slice();
      shapeState = lastClearedRoute.shapeState ? { ...lastClearedRoute.shapeState } : null;
      lastClearedRoute = null;
      lastDragPoint = routePoints[routePoints.length - 1];
      syncRouteLines();
      updateDistanceInfo();
      updateDrawStatus();
      syncShapeTuneBar();
      updateMessage(`已恢复刚刚清除的路线（共 ${routePoints.length} 个点）`);
      return;
    }
    if (!routePoints.length) {
      updateMessage("没有可撤回的点");
      return;
    }
    while (
      segmentStartIndex.length > 1 &&
      segmentStartIndex[segmentStartIndex.length - 1] >= routePoints.length
    ) {
      segmentStartIndex.pop();
    }
    const rawStart = segmentStartIndex[segmentStartIndex.length - 1];
    const startIdx = Math.max(0, Math.min(rawStart ?? 0, routePoints.length - 1));
    const removed = routePoints.length - startIdx;
    routePoints.length = startIdx;
    segmentStartIndex.pop();
    if (segmentStartIndex.length === 0) segmentStartIndex = [0];
    if (!routePoints.length) shapeState = null;
    lastDragPoint = routePoints.length ? routePoints[routePoints.length - 1] : null;
    syncRouteLines();
    updateMessage(`已撤回${removed > 1 ? "整段线" : "上一点"}（共 ${removed} 个点），剩余点数：${routePoints.length}`);
    updateDistanceInfo();
    updateDrawStatus();
    syncShapeTuneBar();
  }

  function clearRoute() {
    if (!routePoints.length) {
      updateMessage("当前没有路线可清除");
      return;
    }
    if (routePoints.length >= 2 && !window.confirm("确定清除当前路线？（误删可立即按 Ctrl+Z 或点「撤回」恢复）")) {
      return;
    }
    lastClearedRoute = {
      points: routePoints.map((p) => ({ lat: p.lat, lng: p.lng })),
      segments: segmentStartIndex.slice(),
      shapeState: shapeState ? { ...shapeState, center: { ...shapeState.center } } : null,
    };
    routePoints = [];
    cachedShownPts = null;
    segmentStartIndex = [0];
    lastDragPoint = null;
    isRightDragging = false;
    shapeState = null;
    shapeRotating = null;
    removeRouteLines();
    removeLapPreviews();
    vtxMarkers.forEach((m) => map.removeLayer(m));
    vtxMarkers = [];
    if (routeArrowLayer) {
      map.removeLayer(routeArrowLayer);
      routeArrowLayer = null;
    }
    if (shapeHandle) {
      map.removeLayer(shapeHandle);
      shapeHandle = null;
    }
    syncShapeTuneBar();
    updateMessage("轨迹已清除（误触可按 Ctrl+Z 或点「撤回」立即恢复）");
    updateDistanceInfo();
    updateDrawStatus();
  }

  function reverseRoute() {
    if (routePoints.length < 2) return updateMessage("先画两个点以上再反向");
    routePoints.reverse();
    segmentStartIndex = [0];
    syncRouteLines();
    updateMessage("路线已反向（起点和终点互换）");
    updateDistanceInfo();
    updateDrawStatus();
  }

  function closeCurrentRoute() {
    if (routePoints.length < 2) {
      updateMessage("请先绘制路线，再点闭合", true);
      return;
    }
    const first = routePoints[0];
    const last = routePoints[routePoints.length - 1];
    const gap = haversineDistance(first.lat, first.lng, last.lat, last.lng);
    if (gap < 2) {
      updateMessage("路线已经是闭合的（首尾相差不到 2 米）");
      return;
    }
    routePoints.push({ lat: first.lat, lng: first.lng });
    lastDragPoint = routePoints[routePoints.length - 1];
    syncRouteLines();
    updateDistanceInfo();
    updateDrawStatus();
    updateMessage(
      `已闭合：补上 ${Math.round(gap)} 米的缺口，单圈约 ${(computeDistanceMeters(routePoints) / 1000).toFixed(2)} 公里`
    );
  }

  function addLaps(delta) {
    if (routePoints.length < 2) {
      updateMessage("请先在地图上绘制一段路线，再加圈", true);
      return;
    }
    const next = Math.min(200, Math.max(0.1, Math.round((readLapCount() + delta) * 10) / 10));
    const el = document.getElementById("lapCount");
    if (el) el.value = lapsText(next);
    syncRouteLines();
    updateDistanceInfo();
    renderLapPreviews();
    updateDrawStatus();
    updateMessage(`已加到 ${lapsText(next)} 圈（生成时每圈自动微幅偏移）`);
  }

  // Saved routes
  function loadSavedRoutes() {
    try {
      const list = JSON.parse(localStorage.getItem(SAVED_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function renderSavedRoutes() {
    const listEl = document.getElementById("savedList");
    if (!listEl) return;
    const routes = loadSavedRoutes();
    listEl.innerHTML = "";
    if (!routes.length) {
      const p = document.createElement("p");
      p.className = "saved-empty";
      p.textContent = "还没有收藏路径，点右上角「保存路径」收藏当前路线";
      listEl.appendChild(p);
      return;
    }
    routes.forEach((item, idx) => {
      const row = document.createElement("div");
      row.className = "saved-item";
      const info = document.createElement("div");
      info.className = "saved-info";
      const nameEl = document.createElement("div");
      nameEl.className = "saved-name";
      nameEl.textContent = item.name;
      const metaEl = document.createElement("div");
      metaEl.className = "saved-meta";
      metaEl.textContent =
        `${item.points ? item.points.length : 0} 点` +
        (Number(item.lapCount) !== 1 ? ` · ${lapsText(item.lapCount)} 圈` : "");
      info.append(nameEl, metaEl);

      const btns = document.createElement("div");
      btns.className = "saved-btns";
      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.textContent = "应用";
      applyBtn.addEventListener("click", () => applySavedRoute(idx));
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = "删除";
      delBtn.addEventListener("click", () => deleteSavedRoute(idx));
      btns.append(applyBtn, delBtn);

      row.append(info, btns);
      listEl.appendChild(row);
    });
  }

  function saveCurrentRoute() {
    if (routePoints.length < 2) {
      updateMessage("请先在地图上绘制路线", true);
      return;
    }
    const routes = loadSavedRoutes();
    const name = `路径 ${routes.length + 1}`;
    routes.push({
      name,
      points: routePoints.map((p) => ({ lat: p.lat, lng: p.lng })),
      color: routeColor || "#ff5722",
      segments: segmentStartIndex.slice(),
      lapCount: readLapCount(),
      savedAt: Date.now(),
      coord: basemapIsGcj() ? "gcj02" : "wgs84",
    });
    try {
      localStorage.setItem(SAVED_KEY, JSON.stringify(routes));
    } catch {
      updateMessage("保存失败：本地存储已满", true);
      return;
    }
    renderSavedRoutes();
    updateMessage(`已收藏路径「${name}」`);
  }

  function applySavedRoute(index) {
    const routes = loadSavedRoutes();
    const item = routes[index];
    if (!item || !Array.isArray(item.points) || item.points.length < 2) {
      updateMessage("该路径数据无效", true);
      return;
    }
    let pts = item.points.map((p) => ({ lat: p.lat, lng: p.lng }));
    const savedIsGcj = (item.coord || (basemapIsGcj() ? "gcj02" : "wgs84")) === "gcj02";
    if (basemapIsGcj() && !savedIsGcj) pts = wgs84PointsToGcj(pts);
    if (!basemapIsGcj() && savedIsGcj) pts = gcjPointsToWgs84(pts);

    routePoints = pts;
    segmentStartIndex =
      Array.isArray(item.segments) && item.segments.length ? item.segments.slice() : [0];
    if (item.lapCount) {
      const el = document.getElementById("lapCount");
      if (el) el.value = lapsText(Math.max(0.1, parseFloat(item.lapCount) || 1));
    }
    if (typeof item.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(item.color.trim())) {
      routeColor = item.color.trim();
      if (markColorUserSet) markColorUserSet();
      document.querySelectorAll(".color-dot").forEach((d) => {
        d.classList.toggle("selected", d.dataset.color === routeColor);
      });
    }
    syncRouteLines();
    updateDistanceInfo();
    updateDrawStatus();
    map.fitBounds(L.latLngBounds(routePoints).pad(0.2));
    updateMessage(`已应用路径「${item.name}」（${routePoints.length} 个点）`);
  }

  function deleteSavedRoute(index) {
    const routes = loadSavedRoutes();
    const removed = routes[index];
    if (!removed) return;
    routes.splice(index, 1);
    try {
      localStorage.setItem(SAVED_KEY, JSON.stringify(routes));
    } catch {
      // ignore
    }
    renderSavedRoutes();
    updateMessage(`已删除路径「${removed.name}」`);
  }

  // Bind buttons
  document.querySelectorAll("[data-map-mode]").forEach((btn) => {
    btn.addEventListener("click", () => setMode(btn.getAttribute("data-map-mode")));
  });
  document.getElementById("drawModeBtn")?.addEventListener("click", () => setDrawMode(!drawMode));
  document.getElementById("editBtn")?.addEventListener("click", () => setEditMode(!editMode));
  document.getElementById("undoBtn")?.addEventListener("click", undoLastPoint);
  document.getElementById("clearRoute")?.addEventListener("click", clearRoute);
  document.getElementById("closeRouteBtn")?.addEventListener("click", closeCurrentRoute);
  document.getElementById("reverseRouteBtn")?.addEventListener("click", reverseRoute);
  document.getElementById("lapAddBtn")?.addEventListener("click", () => addLaps(1));
  document.getElementById("lapHalfBtn")?.addEventListener("click", () => addLaps(0.5));
  document.getElementById("lapSubHalfBtn")?.addEventListener("click", () => addLaps(-0.5));
  document.getElementById("saveRouteBtn")?.addEventListener("click", saveCurrentRoute);

  // Shape live rotation bar
  document.querySelectorAll("#shapeTuneBar [data-rot]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!shapeState || !shapeState.active) return;
      const delta = parseFloat(btn.getAttribute("data-rot")) || 0;
      rebuildShape(shapeState.angle + delta);
      updateMessage(`已旋转形状至 ${((Math.round(shapeState.angle) % 360) + 360) % 360}°，拖中心柄可继续微调位置`);
    });
  });
  document.getElementById("shapeTuneDone")?.addEventListener("click", () => {
    setMode("pan");
    updateMessage("形状位置和角度已固定，可直接点左下角「生成 FIT 文件」");
  });

  document.getElementById("lapCount")?.addEventListener("input", () => {
    updateDistanceInfo();
    renderLapPreviews();
  });

  const savedBtn = document.getElementById("savedBtn");
  const savedPanel = document.getElementById("savedPanel");
  if (savedBtn && savedPanel) {
    savedBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = savedPanel.style.display === "none";
      savedPanel.style.display = open ? "block" : "none";
      if (open) renderSavedRoutes();
      ["settingsPanel", "shapePanel", "savePathPanel"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = "none";
      });
    });
  }

  document.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      if (inInput) return;
      e.preventDefault();
      undoLastPoint();
      return;
    }
    if (inInput) return;
    if (e.key === "Escape") {
      ["settingsPanel", "shapePanel", "savedPanel", "savePathPanel"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = "none";
      });
      if (activeMode !== "pan") setMode("pan");
    } else if (e.key === "1") {
      setMode("pan");
    } else if (e.key === "2") {
      setMode("pick");
    } else if (e.key === "3") {
      setMode("draw");
    } else if (e.key === "4") {
      setMode("edit");
    }
  });

  setMode("pan", true);
  updateDistanceInfo();

  return {
    getPoints: () => routePoints,
    pointsToWgs84,
    readLapCount,
    updateDistanceInfo,
    setRouteColor(color) {
      routeColor = color;
      syncRouteLines();
      renderVtx();
      renderRouteArrows();
      renderShapeHandle();
    },
    syncCoordSystem(fromGcj, toGcj) {
      if (Boolean(fromGcj) === Boolean(toGcj)) return;
      const convertPt = (p) => (toGcj ? wgs84ToGcj02(p.lat, p.lng) : gcj02ToWgs84(p.lat, p.lng));
      if (routePoints.length > 0) {
        routePoints = toGcj ? wgs84PointsToGcj(routePoints) : gcjPointsToWgs84(routePoints);
        if (lastDragPoint) {
          lastDragPoint = convertPt(lastDragPoint);
        }
      }
      if (shapeState && shapeState.center) {
        shapeState.center = convertPt(shapeState.center);
      }
      syncRouteLines();
      updateDistanceInfo();
      updateDrawStatus();
    },
    applyGeneratedShape(generatedPts, params, center, atCenter) {
      if (atCenter || routePoints.length === 0) {
        routePoints = generatedPts;
        segmentStartIndex = [0];
        shapeState = {
          params: { ...params },
          center: { lat: center.lat, lng: center.lng },
          angle: params.angle,
          active: true,
        };
      } else {
        const tail = routePoints[routePoints.length - 1];
        const dLat = tail.lat - generatedPts[0].lat;
        const dLng = tail.lng - generatedPts[0].lng;
        beginSegment();
        routePoints.push(
          ...generatedPts.slice(1).map((p) => ({ lat: p.lat + dLat, lng: p.lng + dLng }))
        );
        shapeState = null;
      }
      lastClearedRoute = null;
      lastDragPoint = routePoints[routePoints.length - 1];
      shapeRotating = null;
      syncRouteLines();
      updateDistanceInfo();
      updateDrawStatus();
      if (shapeState && shapeState.active) {
        setMode("edit", true);
      } else {
        syncShapeTuneBar();
      }
    },
    setMode,
  };
}
