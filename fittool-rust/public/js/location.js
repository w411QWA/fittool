import { escapeHtml, gcj02ToWgs84, wgs84ToGcj02 } from "./geo.js";
import { basemapIsGcj } from "./basemap.js";

const POS_SOURCE_LABELS = {
  Satellite: "卫星 GPS 定位",
  WiFi: "Wi-Fi 混合定位",
  Cellular: "基站定位",
  IPAddress: "IP 粗略定位",
  Default: "系统默认定位",
  Unknown: "Windows 系统定位",
};

export function initLocation(ctx) {
  const { map, updateMessage } = ctx;
  let currentLocationMarker = null;
  let accuracyCircle = null;
  let lastLocationWgs = null;
  let lastLocationAcc = null;
  let coordMarker = null;
  let lastFocusWgs = null;
  let lastWinDiag = null;

  const getLocationBtn = document.getElementById("getLocationBtn");
  const phoneLocateBtn = document.getElementById("phoneLocateBtn");
  const locateDiagEl = document.getElementById("locateDiag");

  function wgsToMapLatLng(wgsLat, wgsLng) {
    if (!basemapIsGcj()) return [wgsLat, wgsLng];
    const g = wgs84ToGcj02(wgsLat, wgsLng);
    return [g.lat, g.lng];
  }

  function setLocating(loading) {
    if (!getLocationBtn) return;
    getLocationBtn.disabled = loading;
    const span = getLocationBtn.querySelector("span");
    if (span) span.textContent = loading ? "扫描定位中..." : "本机定位";
    else getLocationBtn.textContent = loading ? "扫描定位中..." : "本机定位";
  }

  function showLocationMarker(wgsLat, wgsLon, popupHtml, zoom, accMeters = null) {
    lastLocationWgs = { lat: wgsLat, lng: wgsLon };
    lastLocationAcc = Number.isFinite(accMeters) && accMeters > 0 ? accMeters : null;
    const mapPt = wgsToMapLatLng(wgsLat, wgsLon);

    if (currentLocationMarker) map.removeLayer(currentLocationMarker);
    if (accuracyCircle) {
      map.removeLayer(accuracyCircle);
      accuracyCircle = null;
    }

    if (lastLocationAcc && lastLocationAcc <= 3000) {
      accuracyCircle = L.circle(mapPt, {
        radius: lastLocationAcc,
        color: lastLocationAcc <= 50 ? "#10b981" : "#3b82f6",
        weight: 1.5,
        opacity: 0.55,
        fillColor: lastLocationAcc <= 50 ? "#10b981" : "#3b82f6",
        fillOpacity: 0.1,
        interactive: false,
      }).addTo(map);
    }

    currentLocationMarker = L.marker(mapPt, {
      icon: L.divIcon({
        className: "current-location-marker",
        html: '<div class="location-pulse"></div>',
        iconSize: [20, 20],
      }),
    }).addTo(map);
    currentLocationMarker.bindPopup(popupHtml).openPopup();
    map.setView(mapPt, zoom);
  }

  async function openWinSettings(target) {
    try {
      const resp = await fetch("/api/locate-windows/open-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target }),
      });
      if (!resp.ok) throw new Error("failed");
      updateMessage(
        target === "location"
          ? "已打开 Windows「位置隐私设置」，开启定位权限后可再次点击定位"
          : "已打开 Windows「Wi-Fi 设置」，开启无线网卡（无需连上路由器）即可大幅提升室内定位精度"
      );
    } catch {
      updateMessage("无法自动拉起系统设置，请手动在 Windows 设置中开启位置服务与 Wi-Fi", true);
    }
  }

  function renderLocateDiag({ level = "info", title, detail, showSettings = false, showPhone = false }) {
    if (!locateDiagEl) return;
    locateDiagEl.className = `locate-diag${level === "warn" ? " warn" : level === "ok" ? " ok" : ""}`;
    const btns = [];
    if (showSettings) {
      btns.push('<button type="button" data-ld-act="location">⚙ 开启位置权限</button>');
      btns.push('<button type="button" data-ld-act="wifi">📶 开启 Wi-Fi 扫描</button>');
    }
    if (showPhone) {
      btns.push('<button type="button" data-ld-act="phone">📱 手机扫码精准定位</button>');
    }
    locateDiagEl.innerHTML =
      `<div class="ld-head"><span>${escapeHtml(title)}</span><b class="ld-close" data-ld-act="close" title="隐藏提示">✕</b></div>` +
      `<div>${escapeHtml(detail)}</div>` +
      (btns.length ? `<div class="ld-btns">${btns.join("")}</div>` : "");
    locateDiagEl.style.display = "block";
  }

  if (locateDiagEl) {
    locateDiagEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ld-act]");
      if (!btn) return;
      const act = btn.getAttribute("data-ld-act");
      if (act === "close") {
        locateDiagEl.style.display = "none";
      } else if (act === "location" || act === "wifi") {
        openWinSettings(act);
      } else if (act === "phone") {
        openPhoneModal();
      }
    });
  }

  function buildCoordNote() {
    return basemapIsGcj()
      ? '<br><span style="font-size:11px;color:#059669">坐标已自动纠偏至高德 GCJ-02 底图</span>'
      : "";
  }

  function locateByIP() {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12000);
    fetch("/api/locate-ip", { signal: ac.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        clearTimeout(timer);
        if (d && typeof d.lat === "number" && typeof d.lon === "number") {
          const city = d.city || "当前城市";
          showLocationMarker(
            d.lat,
            d.lon,
            `<b>IP 粗略定位（城市级）</b><br>位置: ${escapeHtml(city)}<br>WGS-84: ${d.lat.toFixed(6)}, ${d.lon.toFixed(6)}${buildCoordNote()}`,
            13,
            null
          );
          setLocating(false);
          updateMessage(`IP 定位成功：${city}（城市级粗略位置）`);
          const permDenied = lastWinDiag && lastWinDiag.reason === "permission_denied";
          const noWifi = lastWinDiag && lastWinDiag.wifiAdapters === 0;
          renderLocateDiag({
            level: "warn",
            title: "当前为 IP 城市级粗略定位（误差数公里）",
            detail: permDenied
              ? "检测到 Windows 位置权限被关闭，建议开启系统定位与 Wi-Fi，或直接用「手机扫码定位」借用手机真 GPS（±3~5米）。"
              : noWifi
                ? "当前台式机未检测到 Wi-Fi 无线网卡，电脑无法扫描周边热点定位；强烈建议点击下方「手机扫码精准定位」。"
                : "系统高精度定位未返回结果，可检查 Windows 位置服务与 Wi-Fi 开关，或用「手机扫码定位」获取米级 GPS。",
            showSettings: true,
            showPhone: true,
          });
        } else {
          throw new Error("IP定位无结果");
        }
      })
      .catch(() => {
        clearTimeout(timer);
        setLocating(false);
        updateMessage("自动定位不可用，建议用「手机扫码定位」或右上角搜索框定位", true);
        renderLocateDiag({
          level: "warn",
          title: "电脑自动定位失败",
          detail: "Windows 系统定位与 IP 定位均未成功。您可以开启系统位置权限，或用「手机扫码定位」直接获取手机 GPS 坐标。",
          showSettings: true,
          showPhone: true,
        });
      });
  }

  function locateByBrowser() {
    if (!navigator.geolocation) {
      updateMessage("正在回退至 IP 定位…", true);
      locateByIP();
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude: lat, longitude: lon, accuracy: acc } = pos.coords;
        const isCoarse = acc > 300;
        showLocationMarker(
          lat,
          lon,
          `<b>浏览器定位${isCoarse ? "（粗略）" : "（高精度）"}</b><br>WGS-84: ${lat.toFixed(6)}, ${lon.toFixed(6)}<br>精度: ±${acc.toFixed(0)} 米${buildCoordNote()}`,
          isCoarse ? 14 : 17,
          acc
        );
        setLocating(false);
        updateMessage(`浏览器定位成功！精度约 ±${acc.toFixed(0)} 米`);
        renderLocateDiag({
          level: isCoarse ? "warn" : "ok",
          title: `浏览器定位完成（±${acc.toFixed(0)} 米）`,
          detail: isCoarse
            ? "当前精度偏低（可能仅基于网络 IP），开启电脑 Wi-Fi 或使用「手机扫码定位」可提升至 ±3~5 米。"
            : "已根据当前底图坐标系自动对齐位置。",
          showSettings: isCoarse,
          showPhone: isCoarse,
        });
      },
      () => {
        updateMessage("浏览器定位未就绪，正在尝试 IP 定位…", true);
        locateByIP();
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
    );
  }

  function locateByWindows() {
    lastWinDiag = null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 22000);
    fetch("/api/locate-windows", { signal: ac.signal })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          lastWinDiag = data;
          throw new Error(data.error || `HTTP ${r.status}`);
        }
        return data;
      })
      .then((d) => {
        clearTimeout(timer);
        if (d && typeof d.lat === "number" && typeof d.lon === "number") {
          const acc = typeof d.acc === "number" ? d.acc : null;
          const accText = acc != null ? acc.toFixed(0) : "未知";
          const srcKey = d.positionSource || "Unknown";
          const srcLabel = POS_SOURCE_LABELS[srcKey] || `系统定位 (${srcKey})`;
          const isCoarse = srcKey === "IPAddress" || (acc != null && acc > 300);

          showLocationMarker(
            d.lat,
            d.lon,
            `<b>${escapeHtml(srcLabel)}</b><br>WGS-84: ${d.lat.toFixed(6)}, ${d.lon.toFixed(6)}<br>精度: ±${escapeHtml(accText)} 米${buildCoordNote()}`,
            isCoarse ? 14 : acc != null && acc <= 60 ? 17 : 16,
            acc
          );
          setLocating(false);
          updateMessage(`${srcLabel}成功！精度约 ±${accText} 米`);

          if (isCoarse) {
            renderLocateDiag({
              level: "warn",
              title: `${srcLabel}（±${accText} 米，精度偏低）`,
              detail:
                d.wifiAdapters === 0
                  ? "未检测到电脑无线网卡，Windows 只能按宽带 IP 估算位置。建议点击「手机扫码精准定位」借用手机 GPS（±3~5米）。"
                  : "Windows 当前仅返回了粗略位置。请确认电脑已打开 Wi-Fi 开关（无需连接热点即可扫描周边路由器定位），或用「手机扫码精准定位」。",
              showSettings: true,
              showPhone: true,
            });
          } else {
            renderLocateDiag({
              level: "ok",
              title: `${srcLabel}（精度 ±${accText} 米）`,
              detail:
                d.wifiScanned > 0
                  ? "已完成周边 Wi-Fi 热点实时扫描并自动对齐当前地图坐标系。若在操场/户外需 3 米内精度，可用「手机扫码定位」。"
                  : "已获取高精度系统坐标并自动对齐当前底图坐标系。",
              showSettings: false,
              showPhone: acc != null && acc > 50,
            });
          }
        } else {
          throw new Error("系统定位无结果");
        }
      })
      .catch(() => {
        clearTimeout(timer);
        updateMessage("Windows 系统定位不可用，正在尝试浏览器定位…", true);
        locateByBrowser();
      });
  }

  if (getLocationBtn) {
    getLocationBtn.addEventListener("click", () => {
      setLocating(true);
      updateMessage("正在主动扫描周边 Wi-Fi 并获取 Windows 高精度定位…");
      locateByWindows();
    });
  }
  const tbLocateBtn = document.getElementById("tbLocateBtn");
  if (tbLocateBtn) {
    tbLocateBtn.addEventListener("click", () => {
      setLocating(true);
      updateMessage("正在主动扫描周边 Wi-Fi 并获取 Windows 高精度定位…");
      locateByWindows();
    });
  }

  // ---------- 地址搜索与坐标跳转 ----------
  function focusLatLng(lat, lng, label) {
    if (!isFinite(lat) || !isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      updateMessage("搜索结果坐标无效，换个关键词试试");
      return;
    }
    lastFocusWgs = { lat, lng };
    const target = wgsToMapLatLng(lat, lng);
    map.flyTo(target, 17, { duration: 1.2 });
    const html =
      (label ? `<b>${escapeHtml(label)}</b><br>` : "") +
      `WGS-84：${lat.toFixed(6)}, ${lng.toFixed(6)}` +
      buildCoordNote() +
      "<br>" +
      '<button type="button" class="coord-close-btn" id="coordCloseBtn">✕ 关闭标记</button>';

    if (coordMarker) {
      coordMarker.setLatLng(target).setPopupContent(html).openPopup();
    } else {
      coordMarker = L.marker(target, { title: "定位点" }).addTo(map);
      coordMarker.bindPopup(html).openPopup();
    }
    updateMessage(`已定位：${label ? `${label} ` : ""}${lat.toFixed(6)}, ${lng.toFixed(6)}`);
  }

  map.getContainer().addEventListener("click", (e) => {
    if (e.target && e.target.id === "coordCloseBtn") {
      if (coordMarker) {
        map.removeLayer(coordMarker);
        coordMarker = null;
        lastFocusWgs = null;
      }
      updateMessage("定位标记已关闭");
    }
  });

  async function searchAddress() {
    const input = document.getElementById("addrSearch");
    const resultsEl = document.getElementById("addrResults");
    const query = input?.value.trim();
    if (!query || !resultsEl) return;

    // Support direct lat,lng or lng,lat paste in search box
    const coordMatch = query.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,，\s]+\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (coordMatch) {
      let a = Number(coordMatch[1]);
      let b = Number(coordMatch[2]);
      let lat = a;
      let lng = b;
      if (Math.abs(a) > 65 && Math.abs(b) <= 65) {
        lat = b;
        lng = a;
      }
      if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
        resultsEl.innerHTML = "";
        focusLatLng(lat, lng, "自定义坐标");
        return;
      }
    }

    resultsEl.innerHTML = '<div class="addr-item addr-loading">搜索中…</div>';
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);

    try {
      const resp = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`, {
        signal: ac.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const features = data.features || [];
      if (!features.length) {
        resultsEl.innerHTML = '<div class="addr-item">没有找到结果，换个关键词试试</div>';
        return;
      }
      resultsEl.innerHTML = "";
      for (const f of features) {
        const props = f.properties || {};
        const coords = f.geometry?.coordinates || [];
        if (coords.length < 2) continue;
        const lat = coords[1];
        const lng = coords[0];
        const name = props.name || "未知地点";
        const state = props.state || "";
        const item = document.createElement("div");
        item.className = "addr-item";
        item.innerHTML =
          `<div class="addr-name">${escapeHtml(name)}</div>` +
          `<div class="addr-coord">${lat.toFixed(6)}, ${lng.toFixed(6)}${state ? ` · ${escapeHtml(state)}` : ""}</div>`;
        item.addEventListener("click", () => {
          resultsEl.innerHTML = "";
          focusLatLng(lat, lng, name);
        });
        resultsEl.appendChild(item);
      }
    } catch {
      resultsEl.innerHTML = '<div class="addr-item">地址搜索服务暂不可用</div>';
    } finally {
      clearTimeout(timer);
    }
  }

  const addrSearchBtn = document.getElementById("addrSearchBtn");
  if (addrSearchBtn) {
    addrSearchBtn.addEventListener("click", searchAddress);
    document.getElementById("addrSearch")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") searchAddress();
    });
  }

  // ---------- 手机扫码 GPS 定位（局域网 HTTPS 实时回传 + 手动坐标兜底） ----------
  const plModal = document.getElementById("phoneLocateModal");
  const plModalTitle = document.getElementById("plModalTitle");
  const plDesc = document.getElementById("plDesc");
  const plModeGpsBtn = document.getElementById("plModeGpsBtn");
  const plModePwaBtn = document.getElementById("plModePwaBtn");
  const plCloseBtn = document.getElementById("plCloseBtn");
  const plQrBox = document.getElementById("plQrBox");
  const plIpRow = document.getElementById("plIpRow");
  const plIpSelect = document.getElementById("plIpSelect");
  const plUrlText = document.getElementById("plUrlText");
  const plCopyBtn = document.getElementById("plCopyBtn");
  const plStatus = document.getElementById("plStatus");
  const plCoordInput = document.getElementById("plCoordInput");
  const plCoordType = document.getElementById("plCoordType");
  const plCoordApplyBtn = document.getElementById("plCoordApplyBtn");

  let activeSession = null;
  let modalMode = "gps"; // "gps" | "pwa"
  let pollTimer = null;
  let lastAppliedSeq = 0;

  function stopPhonePoll() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function closePhoneModal() {
    stopPhonePoll();
    if (plModal) plModal.style.display = "none";
  }

  async function refreshQrForIp(ip) {
    if (!activeSession) return;
    const url =
      modalMode === "pwa"
        ? `https://${ip}:${activeSession.httpsPort}/draw`
        : `https://${ip}:${activeSession.httpsPort}/p?s=${encodeURIComponent(activeSession.sid)}`;
    if (plUrlText) plUrlText.value = url;
    try {
      const resp = await fetch(`/api/phone-locate/qr?u=${encodeURIComponent(url)}`);
      const data = await resp.json();
      if (plQrBox && data.qrSvg) plQrBox.innerHTML = data.qrSvg;
    } catch {
      // ignore QR refresh error
    }
  }

  function applyPhonePosition(lat, lon, acc, srcType) {
    const accNum = typeof acc === "number" && acc > 0 ? acc : null;
    const accStr = accNum != null ? `±${accNum.toFixed(1)} 米` : "高精度";
    const title = srcType === "manual" ? "手机手动坐标定位" : "手机硬件 GPS 实时定位";
    showLocationMarker(
      lat,
      lon,
      `<b>${title}</b><br>WGS-84: ${lat.toFixed(6)}, ${lon.toFixed(6)}<br>精度: ${accStr}${buildCoordNote()}`,
      17,
      accNum
    );
    renderLocateDiag({
      level: "ok",
      title: `${title}成功（${accStr}）`,
      detail: "已接收手机端高精度坐标，并根据当前底图坐标系完成精准纠偏。",
      showSettings: false,
      showPhone: false,
    });
    updateMessage(`${title}已同步到地图：${lat.toFixed(6)}, ${lon.toFixed(6)}（${accStr}）`);
  }

  function startPhonePoll(sid) {
    stopPhonePoll();
    pollTimer = setInterval(async () => {
      try {
        const resp = await fetch(`/api/phone-locate/session/${encodeURIComponent(sid)}`);
        if (!resp.ok) return;
        const d = await resp.json();
        if (d.ready && typeof d.lat === "number" && typeof d.lon === "number" && d.seq > lastAppliedSeq) {
          lastAppliedSeq = d.seq;
          const accText = typeof d.acc === "number" ? `±${d.acc.toFixed(1)} 米` : "高精度";
          if (plStatus) {
            plStatus.className = "pl-status ok";
            plStatus.textContent = `✅ 已同步手机定位（精度 ${accText}），手机移动会持续更新，可直接关闭窗口开始画线`;
          }
          applyPhonePosition(d.lat, d.lon, d.acc, d.source || "gps");
        } else if (d.connected && !d.ready && plStatus) {
          plStatus.className = "pl-status";
          plStatus.textContent = "📲 手机已打开定位页面，请在手机上点击「允许访问位置信息」…";
        }
      } catch {
        // ignore transient poll errors
      }
    }, 1200);
  }

  async function openPhoneModal(mode = "gps") {
    if (!plModal) return;
    modalMode = mode === "pwa" ? "pwa" : "gps";
    plModal.style.display = "flex";
    stopPhonePoll();

    if (plModeGpsBtn) plModeGpsBtn.style.opacity = modalMode === "gps" ? "1" : "0.6";
    if (plModePwaBtn) plModePwaBtn.style.opacity = modalMode === "pwa" ? "1" : "0.6";
    if (plModalTitle) {
      plModalTitle.textContent =
        modalMode === "pwa" ? "🍎 苹果 / 手机扫码全屏使用 (PWA)" : "📱 手机扫码高精度 GPS 定位";
    }
    if (plDesc) {
      plDesc.innerHTML =
        modalMode === "pwa"
          ? "让 iPhone / iPad 与电脑处于<b>同一 Wi-Fi</b>（或电脑连手机热点），用系统相机扫码并在 <b>Safari</b> 打开后，点底部 <b>「分享 ↑ → 添加到主屏幕」</b>，即可免签名全屏画路线、用真 GPS 定位与直传 Keep / 咕咚！"
          : "让手机与电脑处于<b>同一 Wi-Fi</b>（或电脑连手机热点），用手机系统相机或浏览器扫码，即可借用手机硬件 GPS 将 1~5 米级坐标实时回传至电脑地图。";
    }
    if (plQrBox) plQrBox.textContent = "正在启动局域网 HTTPS 通道…";
    if (plStatus) {
      plStatus.className = "pl-status";
      plStatus.textContent =
        modalMode === "pwa"
          ? "请用 iPhone 相机扫码，在 Safari 打开并「添加到主屏幕」"
          : "等待手机扫码连接…";
    }
    lastAppliedSeq = 0;

    try {
      const endpoint = modalMode === "pwa" ? "/api/ios-pwa/qr" : "/api/phone-locate/session";
      const resp = await fetch(endpoint, { method: modalMode === "pwa" ? "GET" : "POST" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      activeSession = data;

      if (plQrBox) {
        plQrBox.innerHTML = data.qrSvg || "二维码生成失败";
      }
      if (plUrlText) {
        plUrlText.value = data.url || "";
      }
      if (plIpRow && plIpSelect) {
        const ips = Array.isArray(data.ips) ? data.ips : [];
        plIpSelect.innerHTML = "";
        for (const item of ips) {
          const opt = document.createElement("option");
          opt.value = item.ip;
          opt.textContent = item.label || item.ip;
          plIpSelect.appendChild(opt);
        }
        plIpRow.style.display = ips.length > 1 ? "flex" : "none";
      }
      if (modalMode === "gps" && data.sid) {
        startPhonePoll(data.sid);
      }
    } catch {
      if (plQrBox) {
        plQrBox.textContent = "局域网服务启动失败，可使用下方手动坐标输入功能";
      }
      if (plStatus) {
        plStatus.textContent = "无法创建局域网扫码会话，请检查本机网络设置";
      }
    }
  }

  if (phoneLocateBtn) {
    phoneLocateBtn.addEventListener("click", () => openPhoneModal("gps"));
  }
  if (plModeGpsBtn) {
    plModeGpsBtn.addEventListener("click", () => openPhoneModal("gps"));
  }
  if (plModePwaBtn) {
    plModePwaBtn.addEventListener("click", () => openPhoneModal("pwa"));
  }
  const openIosPwaBtn = document.getElementById("openIosPwaBtn");
  if (openIosPwaBtn) {
    openIosPwaBtn.addEventListener("click", () => {
      const sp = document.getElementById("settingsPanel");
      if (sp) sp.style.display = "none";
      openPhoneModal("pwa");
    });
  }
  if (plCloseBtn) {
    plCloseBtn.addEventListener("click", closePhoneModal);
  }
  if (plModal) {
    plModal.addEventListener("click", (e) => {
      if (e.target === plModal) closePhoneModal();
    });
  }
  if (plIpSelect) {
    plIpSelect.addEventListener("change", () => {
      if (plIpSelect.value) refreshQrForIp(plIpSelect.value);
    });
  }
  if (plCopyBtn && plUrlText) {
    plCopyBtn.addEventListener("click", async () => {
      const val = plUrlText.value.trim();
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        plCopyBtn.textContent = "已复制";
        setTimeout(() => (plCopyBtn.textContent = "复制链接"), 1500);
      } catch {
        plUrlText.select();
        document.execCommand("copy");
      }
    });
  }
  if (plCoordApplyBtn && plCoordInput) {
    plCoordApplyBtn.addEventListener("click", () => {
      const raw = plCoordInput.value.trim();
      const nums = (raw.match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
      if (nums.length < 2) {
        updateMessage("请输入有效的经纬度数字，如 30.538122, 114.361540", true);
        return;
      }
      let [a, b] = nums;
      // 智能识别「经度,纬度」（如高德拾取器 114.36,30.53）与「纬度,经度」
      let lat = a;
      let lng = b;
      if (Math.abs(a) > 65 && Math.abs(b) <= 65) {
        lat = b;
        lng = a;
      }
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        updateMessage("经纬度超出合理范围，请检查输入", true);
        return;
      }
      const type = plCoordType?.value || "gcj02";
      const wgs = type === "gcj02" ? gcj02ToWgs84(lat, lng) : { lat, lng };
      applyPhonePosition(wgs.lat, wgs.lng, null, "manual");
      closePhoneModal();
    });
  }

  return {
    openPhoneModal,
    syncCoordSystem() {
      if (currentLocationMarker && lastLocationWgs) {
        const pt = wgsToMapLatLng(lastLocationWgs.lat, lastLocationWgs.lng);
        currentLocationMarker.setLatLng(pt);
        if (accuracyCircle) accuracyCircle.setLatLng(pt);
      }
      if (coordMarker && lastFocusWgs) {
        coordMarker.setLatLng(wgsToMapLatLng(lastFocusWgs.lat, lastFocusWgs.lng));
      }
    },
  };
}
