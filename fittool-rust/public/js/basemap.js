import { gcj02ToWgs84, wgs84ToGcj02 } from "./geo.js";

const BASEMAP_STORE_KEY = "fit_basemap_cfg";
const THEME_KEY = "fit_tool_theme";
const AMAP_SUBS = ["1", "2", "3", "4"];
const TDT_SUBS = ["0", "1", "2", "3", "4", "5", "6", "7"];

export const BASEMAP_PRESETS = [
  {
    id: "amap-vector",
    name: "高德矢量 · 中文路网（免 key）",
    url: "https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}",
    subdomains: AMAP_SUBS,
    maxZoom: 19,
    maxNativeZoom: 18,
    attribution: "© 高德地图",
  },
  {
    id: "tdt-img",
    name: "天地图影像 · 卫星（原版，内置 key）",
    url: "/api/tile-proxy?layer=img&x={x}&y={y}&z={z}",
    overlayUrl: "/api/tile-proxy?layer=cia&x={x}&y={y}&z={z}",
    subdomains: TDT_SUBS,
    needKey: false,
    builtinKey: "",
    overlayKey: "",
    maxZoom: 20,
    maxNativeZoom: 18,
    attribution: "© 天地图",
  },
  {
    id: "tdt-vec",
    name: "天地图矢量 · 中文（原版，内置 key）",
    url: "/api/tile-proxy?layer=vec&x={x}&y={y}&z={z}",
    overlayUrl: "/api/tile-proxy?layer=cva&x={x}&y={y}&z={z}",
    subdomains: TDT_SUBS,
    needKey: false,
    builtinKey: "",
    overlayKey: "",
    maxZoom: 20,
    maxNativeZoom: 18,
    attribution: "© 天地图",
  },
  {
    id: "amap-image",
    name: "高德卫星 · 仅地名（无杂乱路网，免 key）",
    url: "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}",
    overlayUrl: "https://webst0{s}.is.autonavi.com/appmaptile?style=8&ltype=4&x={x}&y={y}&z={z}",
    subdomains: AMAP_SUBS,
    maxZoom: 19,
    maxNativeZoom: 18,
    attribution: "© 高德地图",
  },
  {
    id: "amap-image-pure",
    name: "高德纯卫星 · 无叠加（最干净，免 key）",
    url: "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}",
    subdomains: AMAP_SUBS,
    maxZoom: 19,
    maxNativeZoom: 18,
    attribution: "© 高德地图",
  },
  {
    id: "amap-image-road",
    name: "高德卫星 · 影像+路网（含路网线，免 key）",
    url: "https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}",
    overlayUrl: "https://webst0{s}.is.autonavi.com/appmaptile?style=8&x={x}&y={y}&z={z}",
    subdomains: AMAP_SUBS,
    maxZoom: 19,
    maxNativeZoom: 18,
    attribution: "© 高德地图",
  },
  {
    id: "esri-imagery",
    name: "Esri 卫星影像 · 较新（国外源，可能慢）",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    maxZoom: 19,
    maxNativeZoom: 18,
    attribution: "© Esri, Maxar, Earthstar Geographics",
  },
  {
    id: "osm",
    name: "OpenStreetMap 标准（国外源，可能慢）",
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    maxZoom: 19,
    maxNativeZoom: 19,
    attribution: "© OpenStreetMap contributors",
  },
  {
    id: "carto-light",
    name: "CartoDB 浅色 · 英文（国外源，可能慢）",
    url: "https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png",
    subdomains: ["a", "b", "c", "d"],
    maxZoom: 19,
    maxNativeZoom: 19,
    attribution: "© OpenStreetMap contributors © CARTO",
  },
  {
    id: "carto-dark",
    name: "CartoDB 暗色 · 英文（国外源，可能慢）",
    url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png",
    subdomains: ["a", "b", "c", "d"],
    dark: true,
    maxZoom: 19,
    maxNativeZoom: 19,
    attribution: "© OpenStreetMap contributors © CARTO",
  },
  {
    id: "opentopo",
    name: "OpenTopoMap 地形（国外源，可能慢）",
    url: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
    subdomains: ["a", "b", "c"],
    maxZoom: 17,
    maxNativeZoom: 17,
    attribution: "© OpenTopoMap (CC-BY-SA)",
  },
  {
    id: "custom",
    name: "自定义瓦片地址（自己填 URL）",
    url: "",
    custom: true,
    maxZoom: 19,
    maxNativeZoom: 18,
    attribution: "",
  },
];

let currentBasemap = "tdt-img";
let currentCustomUrl = "";
let baseLayer = null;

export function basemapIsGcj() {
  if (typeof currentBasemap === "string" && currentBasemap.startsWith("amap")) return true;
  if (currentBasemap === "custom" && /autonavi\.com|amap\.com/i.test(currentCustomUrl || "")) {
    return true;
  }
  return false;
}

function readBasemapCfg() {
  try {
    const raw = localStorage.getItem(BASEMAP_STORE_KEY);
    if (raw) {
      const cfg = JSON.parse(raw);
      if (cfg && typeof cfg === "object" && cfg.v === 2) {
        return {
          v: 2,
          id: typeof cfg.id === "string" && cfg.id ? cfg.id : "tdt-img",
          key: typeof cfg.key === "string" ? cfg.key : "",
          customUrl: typeof cfg.customUrl === "string" ? cfg.customUrl : "",
          viaProxy: cfg.viaProxy !== false,
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { v: 2, id: "tdt-img", key: "", customUrl: "", viaProxy: true };
}

function findPreset(id) {
  return BASEMAP_PRESETS.find((p) => p.id === id) || BASEMAP_PRESETS[0];
}

function buildTileLayer(url, options, viaProxy) {
  const layer = L.tileLayer(url, options);
  if (viaProxy && !String(url).startsWith("/")) {
    const proto = L.TileLayer.prototype;
    layer.getTileUrl = function (coords) {
      return `/api/tile?u=${encodeURIComponent(proto.getTileUrl.call(this, coords))}`;
    };
  }
  return layer;
}

function setTip(text) {
  const el = document.getElementById("basemapTip");
  if (el) el.textContent = text || "";
}

export function initBasemapAndTheme(map, onRouteColorChange, onCoordSystemChange) {
  let cfg = readBasemapCfg();
  let initializedBasemap = false;

  function syncUI() {
    const sel = document.getElementById("basemapSel");
    if (!sel) return;
    if (!sel.options.length) {
      for (const preset of BASEMAP_PRESETS) {
        const opt = document.createElement("option");
        opt.value = preset.id;
        opt.textContent = preset.name;
        sel.appendChild(opt);
      }
    }
    sel.value = cfg.id;
    const preset = findPreset(cfg.id);
    const keyRow = document.getElementById("basemapKeyRow");
    const customRow = document.getElementById("basemapCustomRow");
    if (keyRow) keyRow.style.display = preset.needKey ? "block" : "none";
    if (customRow) customRow.style.display = preset.custom ? "block" : "none";

    const keyInput = document.getElementById("basemapKey");
    if (keyInput && document.activeElement !== keyInput) keyInput.value = cfg.key || "";
    const urlInput = document.getElementById("basemapCustomUrl");
    if (urlInput && document.activeElement !== urlInput) urlInput.value = cfg.customUrl || "";
    const proxyChk = document.getElementById("basemapViaProxy");
    if (proxyChk) proxyChk.checked = cfg.viaProxy !== false;
    const quickSel = document.getElementById("quickBasemapSel");
    if (quickSel) {
      if (!quickSel.options.length) {
        const quickIds = [
          "amap-image",
          "amap-image-pure",
          "amap-image-road",
          "amap-vector",
          "tdt-img",
          "tdt-vec",
          "esri-imagery",
          "osm",
        ];
        for (const qid of quickIds) {
          const p = findPreset(qid);
          const opt = document.createElement("option");
          opt.value = p.id;
          opt.textContent = p.name.split("（")[0].trim();
          quickSel.appendChild(opt);
        }
      }
      if (Array.from(quickSel.options).some((o) => o.value === cfg.id)) {
        quickSel.value = cfg.id;
      }
    }
  }

  function applyBasemap(patch, silent = false) {
    cfg = { ...cfg, ...(patch || {}) };
    const preset = findPreset(cfg.id);
    const userKey = String(cfg.key || "").trim();
    let url = preset.custom ? String(cfg.customUrl || "").trim() : String(preset.url || "");

    if (!url) {
      setTip("还没填瓦片地址：把 {z}/{x}/{y} 这种地址填到下面，再点「应用底图」");
      if (!silent) syncUI();
      return;
    }

    if (preset.needKey) {
      const effectiveKey = userKey || String(preset.builtinKey || "");
      if (!effectiveKey) {
        setTip("这个底图要 key：把你申请的 key 填到下面，再点「应用底图」");
        if (!silent) syncUI();
        return;
      }
      url = url.replace("{key}", encodeURIComponent(effectiveKey));
    }

    if (baseLayer && map.hasLayer(baseLayer)) {
      map.removeLayer(baseLayer);
    }

    const mapEl = document.getElementById("map");
    if (mapEl) mapEl.classList.toggle("map-dark", Boolean(preset.dark));

    const viaProxy = cfg.viaProxy !== false;
    const opts = {
      subdomains: preset.subdomains || ["a", "b", "c"],
      minZoom: 3,
      maxZoom: preset.maxZoom || 19,
      maxNativeZoom: preset.maxNativeZoom || 18,
      attribution: preset.attribution || "",
    };

    const mainTile = buildTileLayer(url, opts, viaProxy);
    let errCount = 0;
    const onTileError = () => {
      errCount++;
      if (errCount === 3) {
        setTip("这个底图在当前网络一直加载不出来，换「高德矢量」或「天地图影像」试试");
      }
    };
    mainTile.on("tileerror", onTileError);

    const layers = [mainTile];
    if (preset.overlayUrl) {
      const ovKey = userKey || String(preset.overlayKey || preset.builtinKey || "");
      const ovTile = buildTileLayer(
        String(preset.overlayUrl).replace("{key}", encodeURIComponent(ovKey)),
        { ...opts, zIndex: 2, opacity: 1 },
        viaProxy
      );
      ovTile.on("tileerror", onTileError);
      layers.push(ovTile);
    }

    const prevIsGcj = basemapIsGcj();
    const wasInitialized = initializedBasemap;

    baseLayer = L.layerGroup(layers).addTo(map);
    currentBasemap = preset.id;
    currentCustomUrl = preset.custom ? url : "";
    initializedBasemap = true;
    const nextIsGcj = basemapIsGcj();
    const coordTag = nextIsGcj ? "GCJ-02 自动纠偏" : "WGS-84 标准坐标";

    if (wasInitialized && prevIsGcj !== nextIsGcj) {
      const center = map.getCenter();
      const converted = nextIsGcj
        ? wgs84ToGcj02(center.lat, center.lng)
        : gcj02ToWgs84(center.lat, center.lng);
      map.setView([converted.lat, converted.lng], map.getZoom(), { animate: false });
      if (typeof onCoordSystemChange === "function") {
        onCoordSystemChange(prevIsGcj, nextIsGcj);
      }
    } else if (!wasInitialized && nextIsGcj) {
      const center = map.getCenter();
      const converted = wgs84ToGcj02(center.lat, center.lng);
      map.setView([converted.lat, converted.lng], map.getZoom(), { animate: false });
    }

    mainTile.on("load", () => {
      errCount = 0;
      setTip(`已应用：${preset.name}${viaProxy ? "（走本机代理）" : "（直连）"} · ${coordTag}`);
    });

    cfg.v = 2;
    try {
      localStorage.setItem(BASEMAP_STORE_KEY, JSON.stringify(cfg));
    } catch {
      // ignore
    }
    setTip(`正在加载：${preset.name}${viaProxy ? "（走本机代理）" : "（直连）"} · ${coordTag} …`);
    if (!silent) syncUI();
  }

  const sel = document.getElementById("basemapSel");
  if (sel) {
    syncUI();
    sel.addEventListener("change", () => {
      cfg.id = sel.value;
      const preset = findPreset(cfg.id);
      if (preset.needKey && !String(cfg.key || "").trim() && !preset.builtinKey) {
        syncUI();
        setTip("这个底图要 key：填在下面的输入框里，再点「应用底图」");
        return;
      }
      if (preset.custom && !String(cfg.customUrl || "").trim()) {
        syncUI();
        setTip("把自定义瓦片地址填到下面，再点「应用底图」");
        return;
      }
      applyBasemap({});
    });
    const keyInput = document.getElementById("basemapKey");
    if (keyInput) keyInput.addEventListener("input", () => (cfg.key = keyInput.value));
    const urlInput = document.getElementById("basemapCustomUrl");
    if (urlInput) urlInput.addEventListener("input", () => (cfg.customUrl = urlInput.value));
    const proxyChk = document.getElementById("basemapViaProxy");
    if (proxyChk) proxyChk.addEventListener("change", () => (cfg.viaProxy = Boolean(proxyChk.checked)));
    const applyBtn = document.getElementById("basemapApply");
    if (applyBtn) applyBtn.addEventListener("click", () => applyBasemap({}));
    const quickSel = document.getElementById("quickBasemapSel");
    if (quickSel) {
      quickSel.addEventListener("change", () => {
        cfg.id = quickSel.value;
        applyBasemap({});
      });
    }
    applyBasemap(readBasemapCfg(), true);
  } else {
    applyBasemap({}, true);
  }

  // Theme management (Style D Day / Night + optional Sci-fi)
  let routeColorUserSet = false;
  let activeTheme = "day";
  function themeRouteColor(theme) {
    return theme === "day" ? "#2563eb" : "#38bdf8";
  }

  function normalizeTheme(theme) {
    if (theme === "day" || theme === "night" || theme === "lingdong") return theme;
    if (theme === "zhongjian" || theme === "simple") return "day";
    return "day";
  }

  function applyTheme(theme, announce = false) {
    const link = document.getElementById("themeCss");
    if (!link) return;
    const valid = normalizeTheme(theme);
    activeTheme = valid;
    const hrefMap = {
      day: "./theme-soft-day.css",
      night: "./theme-soft-night.css",
      lingdong: "./theme-lingdong.css",
    };
    link.href = hrefMap[valid];
    link.disabled = false;
    document.body.dataset.theme = valid;
    try {
      localStorage.setItem(THEME_KEY, valid);
      localStorage.setItem("ft_mobile_theme_v1", valid === "day" ? "day" : "night");
    } catch {
      // ignore
    }
    document.querySelectorAll('input[name="uitheme"]').forEach((r) => {
      r.checked = r.value === valid;
    });
    const toggleBtn = document.getElementById("themeToggleBtn");
    if (toggleBtn) {
      toggleBtn.title = valid === "day" ? "当前日间模式，点击切换夜间模式" : "当前夜间模式，点击切换日间模式";
      if (announce) {
        toggleBtn.classList.remove("theme-spin");
        void toggleBtn.offsetWidth;
        toggleBtn.classList.add("theme-spin");
      }
    }
    if (!routeColorUserSet) {
      const color = themeRouteColor(valid);
      document.querySelectorAll(".color-dot").forEach((dot) => {
        dot.classList.toggle("selected", (dot.dataset.color || "").toLowerCase() === color);
      });
      onRouteColorChange(color);
    }
  }

  document.querySelectorAll('input[name="uitheme"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      if (radio.checked) applyTheme(radio.value, true);
    });
  });

  document.getElementById("themeToggleBtn")?.addEventListener("click", () => {
    const next = activeTheme === "day" ? "night" : "day";
    applyTheme(next, true);
  });

  document.querySelectorAll(".color-dot").forEach((dot) => {
    dot.addEventListener("click", () => {
      const color = dot.dataset.color || "#2563eb";
      routeColorUserSet = true;
      document.querySelectorAll(".color-dot").forEach((d) => d.classList.toggle("selected", d === dot));
      onRouteColorChange(color);
    });
  });

  applyTheme(localStorage.getItem(THEME_KEY) || "day");

  window.addEventListener("storage", (ev) => {
    if (ev.key === THEME_KEY && ev.newValue) {
      applyTheme(ev.newValue, false);
    }
  });

  return {
    markColorUserSet() {
      routeColorUserSet = true;
    },
  };
}
