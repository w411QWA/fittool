export const METERS_PER_DEG_LAT = 111320;
const GCJ_A = 6378245;
const GCJ_EE = 0.006693421622965943;

export function metersPerDegLng(lat) {
  return METERS_PER_DEG_LAT * Math.max(0.2, Math.cos((lat * Math.PI) / 180));
}

export function outOfChina(lat, lng) {
  return !(lng > 73.66 && lng < 135.05 && lat > 3.86 && lat < 53.55);
}

function gcjTransformLat(x, y) {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
  r += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
  return r;
}

function gcjTransformLng(x, y) {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
  r += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
  r += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
  return r;
}

export function wgs84ToGcj02(lat, lng) {
  if (outOfChina(lat, lng)) return { lat, lng };
  let dLat = gcjTransformLat(lng - 105, lat - 35);
  let dLng = gcjTransformLng(lng - 105, lat - 35);
  const radLat = (lat / 180) * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * Math.PI);
  dLng = (dLng * 180) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
  return { lat: lat + dLat, lng: lng + dLng };
}

export function gcj02ToWgs84(lat, lng) {
  if (outOfChina(lat, lng)) return { lat, lng };
  let wLat = lat;
  let wLng = lng;
  for (let i = 0; i < 3; i++) {
    const g = wgs84ToGcj02(wLat, wLng);
    const dLat = lat - g.lat;
    const dLng = lng - g.lng;
    wLat += dLat;
    wLng += dLng;
    if (Math.abs(dLat) < 1e-9 && Math.abs(dLng) < 1e-9) break;
  }
  return { lat: wLat, lng: wLng };
}

export function gcjPointsToWgs84(pts) {
  return (pts || []).map((p) => gcj02ToWgs84(p.lat, p.lng));
}

export function wgs84PointsToGcj(pts) {
  return (pts || []).map((p) => wgs84ToGcj02(p.lat, p.lng));
}

export function haversineDistance(lat1, lng1, lat2, lng2) {
  const toRad = (v) => (v * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function computeDistanceMeters(pts) {
  if (!pts || pts.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += haversineDistance(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
  }
  return total;
}

export function distToSegM(p, a, b) {
  const midLat = (a.lat + b.lat) / 2;
  const kx = metersPerDegLng(midLat);
  const ky = METERS_PER_DEG_LAT;
  const ax = (a.lng - p.lng) * kx;
  const ay = (a.lat - p.lat) * ky;
  const bx = (b.lng - p.lng) * kx;
  const by = (b.lat - p.lat) * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq ? -(ax * dx + ay * dy) / lenSq : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  return Math.sqrt(cx * cx + cy * cy);
}

export function rdpIndices(pts, epsilonM) {
  const n = pts.length;
  if (n <= 2) return n === 2 ? [0, 1] : [0];
  const keep = new Array(n).fill(false);
  keep[0] = true;
  keep[n - 1] = true;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b <= a + 1) continue;
    let maxD = -1;
    let maxI = -1;
    for (let i = a + 1; i < b; i++) {
      const d = distToSegM(pts[i], pts[a], pts[b]);
      if (d > maxD) {
        maxD = d;
        maxI = i;
      }
    }
    if (maxD > epsilonM) {
      keep[maxI] = true;
      stack.push([a, maxI], [maxI, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}

export function isCollinearTriple(p0, p1, p2) {
  if (!p0 || !p1 || !p2) return false;
  const kx = METERS_PER_DEG_LAT * Math.cos((p1.lat * Math.PI) / 180);
  const v1x = (p1.lng - p0.lng) * kx;
  const v1y = (p1.lat - p0.lat) * METERS_PER_DEG_LAT;
  const v2x = (p2.lng - p1.lng) * kx;
  const v2y = (p2.lat - p1.lat) * METERS_PER_DEG_LAT;
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (l1 < 1e-6 || l2 < 1e-6) return true;
  return Math.abs((v1x * v2x + v1y * v2y) / (l1 * l2)) > 0.985;
}

export function clampNearChord(pt, a, b, maxDistM) {
  const kx = METERS_PER_DEG_LAT * Math.cos((a.lat * Math.PI) / 180);
  const ax = a.lng * kx;
  const ay = a.lat * METERS_PER_DEG_LAT;
  const bx = b.lng * kx;
  const by = b.lat * METERS_PER_DEG_LAT;
  const px = pt.lng * kx;
  const py = pt.lat * METERS_PER_DEG_LAT;
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0) return pt;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  const ox = px - cx;
  const oy = py - cy;
  const dist = Math.hypot(ox, oy);
  if (dist <= maxDistM || dist < 1e-9) return pt;
  const ratio = maxDistM / dist;
  return {
    lat: (cy + oy * ratio) / METERS_PER_DEG_LAT,
    lng: (cx + ox * ratio) / kx,
  };
}

export function shiftAlongNormal(pts, offsetM, wavePhase) {
  const n = pts.length;
  const kx = Math.cos((pts[0].lat * Math.PI) / 180) * METERS_PER_DEG_LAT;
  const out = [];
  for (let i = 0; i < n; i++) {
    const cur = pts[i];
    const prev = pts[i > 0 ? i - 1 : n - 2];
    const next = pts[i < n - 1 ? i + 1 : 1];
    const dx = (next.lng - prev.lng) * kx;
    const dy = (next.lat - prev.lat) * METERS_PER_DEG_LAT;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const wave = wavePhase === undefined ? 0 : Math.sin((i / n) * Math.PI * 2 + wavePhase) * 0.25;
    const m = offsetM + wave;
    out.push(L.latLng(cur.lat + (ny * m) / METERS_PER_DEG_LAT, cur.lng + (nx * m) / kx));
  }
  return out;
}

export function shiftAlongPath(pts, shiftMeters) {
  if (!pts || pts.length < 3) return pts ? pts.slice() : [];
  if (!(Math.abs(shiftMeters) > 0)) return pts.slice();

  const distBetween = (a, b) => haversineDistance(a.lat, a.lng, b.lat, b.lng);
  const isClosed = distBetween(pts[0], pts[pts.length - 1]) < 30;
  const base = isClosed ? pts.slice(0, pts.length - 1) : pts.slice();
  const n = base.length;
  if (n < 3) return pts.slice();

  const cum = [0];
  for (let i = 1; i < n; i++) {
    cum.push(cum[i - 1] + distBetween(base[i - 1], base[i]));
  }
  const totalLen = isClosed ? cum[n - 1] + distBetween(base[n - 1], base[0]) : cum[n - 1];
  if (!(totalLen > 0)) return pts.slice();

  let offset = shiftMeters % totalLen;
  if (offset < 0) offset += totalLen;

  let idx = 0;
  while (idx + 1 < n && cum[idx + 1] < offset) idx++;

  const a = base[idx];
  const b = idx + 1 < n ? base[idx + 1] : base[0];
  const nextDist = idx + 1 < n ? cum[idx + 1] : totalLen;
  const segLen = Math.max(1e-6, nextDist - cum[idx]);
  const frac = (offset - cum[idx]) / segLen;
  const startPt = {
    lat: a.lat + (b.lat - a.lat) * frac,
    lng: a.lng + (b.lng - a.lng) * frac,
  };

  const shifted = [startPt];
  for (let k = 1; k < n; k++) {
    shifted.push(base[(idx + k) % n]);
  }
  if (isClosed) {
    shifted.push({ lat: startPt.lat, lng: startPt.lng });
  } else {
    const tail = base[n - 1];
    const prev = base[n - 2];
    const dy = (tail.lat - prev.lat) * METERS_PER_DEG_LAT;
    const dx = (tail.lng - prev.lng) * metersPerDegLng(tail.lat);
    const len = Math.hypot(dy, dx) || 1;
    shifted.push({
      lat: tail.lat + (dy / len) * (offset / METERS_PER_DEG_LAT),
      lng: tail.lng + (dx / len) * (offset / metersPerDegLng(tail.lat)),
    });
  }
  return shifted;
}

export function wavePointsOnce(pts, ampMeters, freqMode) {
  if (!pts || pts.length < 3 || !ampMeters || ampMeters <= 0) {
    return pts ? pts.slice() : [];
  }
  const freqMap = { low: 1, mid: 2.5, high: 5 };
  const freq = freqMap[freqMode] || 2.5;
  const phase = Math.random() * Math.PI * 2;
  const out = pts.map((p) => ({ lat: p.lat, lng: p.lng }));

  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const next = pts[i + 1];
    const dLat = next.lat - prev.lat;
    const dLng = next.lng - prev.lng;
    const len = Math.hypot(dLat, dLng);
    if (len < 1e-9) continue;
    const nx = -dLng / len;
    const ny = dLat / len;
    const t = i / (pts.length - 1);
    const delta = ampMeters * (Math.sin(t * freq * Math.PI * 2 + phase) * 0.6 + (Math.random() * 2 - 1) * 0.4);
    out[i].lat += (nx * delta) / METERS_PER_DEG_LAT;
    out[i].lng += (ny * delta) / (METERS_PER_DEG_LAT * Math.cos((pts[i].lat * Math.PI) / 180));
  }
  return out;
}

export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function dateToLocalInputValue(date) {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return shifted.toISOString().slice(0, 16);
}

export function lapsText(n) {
  const snapped = Math.round((Number(n) || 0) * 10) / 10;
  return Number.isInteger(snapped) ? String(snapped) : snapped.toFixed(1);
}
