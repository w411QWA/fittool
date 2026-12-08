import { initBasemapAndTheme } from "./basemap.js";
import { createMapEditor } from "./map-editor.js";
import { initShapes } from "./shapes.js";
import { initLocation } from "./location.js";
import { initGenerator } from "./generator.js";
import { initUiBg } from "./ui-bg.js";
import { initMotionAndWorkflow } from "./motion.js";

let motionCtrl = null;
function updateMessage(text, isError = false) {
  const el = document.getElementById("message");
  if (el) {
    el.textContent = text || "";
    el.className = `message${isError ? " error" : ""}`;
  }
  if (motionCtrl) motionCtrl.notifyMessage(text, isError);
}

// Initialize Leaflet map
const chinaBounds = L.latLngBounds(L.latLng(3.86, 73.66), L.latLng(53.55, 135.05));
const map = L.map("map", {
  maxBounds: chinaBounds,
  maxBoundsViscosity: 1,
  attributionControl: true,
  inertia: false,
  inertiaDeceleration: 0,
}).setView([26.083719, 119.246678], 13);

// Pause animations during pan/zoom/scroll for smoother rendering
["dragstart", "zoomstart", "movestart"].forEach((ev) =>
  map.on(ev, () => document.body.classList.add("paused-anim"))
);
["dragend", "zoomend", "moveend", "mouseup"].forEach((ev) =>
  map.on(ev, () => document.body.classList.remove("paused-anim"))
);

let scrollPauseTimer = null;
window.addEventListener(
  "scroll",
  () => {
    document.body.classList.add("paused-anim");
    clearTimeout(scrollPauseTimer);
    scrollPauseTimer = setTimeout(() => document.body.classList.remove("paused-anim"), 150);
  },
  { capture: true, passive: true }
);

// Wire modules
let basemapCtrl = null;
let locationCtrl = null;
const editor = createMapEditor(map, {
  updateMessage,
  markColorUserSet: () => basemapCtrl && basemapCtrl.markColorUserSet(),
});

basemapCtrl = initBasemapAndTheme(
  map,
  (color) => editor.setRouteColor(color),
  (fromGcj, toGcj) => {
    editor.syncCoordSystem(fromGcj, toGcj);
    if (locationCtrl) locationCtrl.syncCoordSystem();
  }
);
initShapes({ map, editor, updateMessage });
locationCtrl = initLocation({ map, updateMessage });
initGenerator({ map, editor, updateMessage });
initUiBg({ updateMessage });
motionCtrl = initMotionAndWorkflow({ map, editor, updateMessage });

// Settings popup & tabs
const settingsBtn = document.getElementById("settingsBtn");
const settingsPanel = document.getElementById("settingsPanel");
if (settingsBtn && settingsPanel) {
  settingsBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = settingsPanel.style.display === "none";
    settingsPanel.style.display = open ? "block" : "none";
    ["shapePanel", "savedPanel", "savePathPanel"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.style.display = "none";
    });
  });
}

map.on("click", () => {
  ["settingsPanel", "shapePanel", "savedPanel", "savePathPanel"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  });
});

document.querySelectorAll(".set-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    const targetId = tab.getAttribute("data-set-tab");
    document.querySelectorAll(".set-tab").forEach((t) => t.classList.toggle("active", t === tab));
    document.querySelectorAll(".set-tab-page").forEach((page) => {
      page.style.display = page.id === targetId ? "block" : "none";
    });
  });
});

// Sidebar collapse + floating re-open tab
const collapseBtn = document.getElementById("collapseBtn");
const sidebarExpandTab = document.getElementById("sidebarExpandTab");
const sidebar = document.getElementById("sidebar");
function syncSidebarCollapse() {
  if (!sidebar) return;
  const isCollapsed = sidebar.classList.contains("collapsed");
  if (collapseBtn) collapseBtn.textContent = isCollapsed ? "展开" : "收起";
  if (sidebarExpandTab) sidebarExpandTab.style.display = isCollapsed ? "flex" : "none";
  document.body.classList.toggle("sidebar-collapsed", isCollapsed);
}
if (collapseBtn && sidebar) {
  collapseBtn.addEventListener("click", () => {
    sidebar.classList.toggle("collapsed");
    syncSidebarCollapse();
  });
}
if (sidebarExpandTab && sidebar) {
  sidebarExpandTab.addEventListener("click", () => {
    sidebar.classList.remove("collapsed");
    syncSidebarCollapse();
  });
}
syncSidebarCollapse();

// Single-instance secondary tool window launcher (works in both Electron & web browsers)
const openedSubWindows = new Map();
function getSubWindowKey(url) {
  try {
    const u = new URL(url, window.location.origin);
    const p = (u.pathname || "/").replace(/\/+$/, "").toLowerCase();
    if (p === "/keep-upload.html") return "fittool_keep_upload";
    if (p === "/codoon-upload.html") return "fittool_codoon_upload";
    if (p === "/draw") return "fittool_draw";
    if (p === "/m.html") return "fittool_mobile_keep";
    return "fittool_sub_" + p.replace(/[^a-z0-9]/g, "_");
  } catch {
    return "fittool_sub_window";
  }
}
window.openSubToolWindow = function openSubToolWindow(url) {
  const key = getSubWindowKey(url);
  const existing = openedSubWindows.get(key);
  if (existing && !existing.closed) {
    try {
      const target = new URL(url, window.location.origin);
      if (target.search && existing.location && existing.location.search !== target.search) {
        existing.location.href = target.toString();
      }
      existing.focus();
      return existing;
    } catch {
      // fall through to window.open with named target
    }
  }
  const win = window.open(url, key);
  if (win) {
    openedSubWindows.set(key, win);
    try {
      win.focus();
    } catch {
      // ignore
    }
  }
  return win;
};

// Sub-tool launchers (sidebar quick pills + settings panel buttons)
["keepUploadBtn", "quickKeepBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    window.openSubToolWindow("/keep-upload.html");
  });
});
["codoonUploadBtn", "quickCodoonBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    window.openSubToolWindow("/codoon-upload.html");
  });
});
document.getElementById("openDrawBtn")?.addEventListener("click", () => {
  window.openSubToolWindow("/draw");
});
document.getElementById("openMobileBtn")?.addEventListener("click", () => {
  window.openSubToolWindow("/m.html");
});

setTimeout(() => {
  updateMessage("浏览模式：左键自由拖动找操场；按顶部「点选 / 画线 / 形状」开始绘制，按 1-4 快速切模式");
}, 600);
