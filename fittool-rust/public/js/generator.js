import {
  dateToLocalInputValue,
  escapeHtml,
  lapsText,
  shiftAlongPath,
  wgs84ToGcj02,
} from "./geo.js";
import { basemapIsGcj } from "./basemap.js";

const ADV_DATA_KEY = "fit_adv_data";
const BATCH_OPEN_KEY = "fit_batch_open";
const PACE_MODE_KEY = "ft_pace_mode";
const OPT_SWITCH_KEY = "fit_opt_switches_v1";
const SAVE_CFG_KEY = "fit_save_cfg_v1";
const SWITCH_IDS = ["optHr", "optAscent", "optPower", "optDynamics", "optRandomStart"];
const ADV_FIELD_IDS = [
  "tgtDistance",
  "tgtDistanceJit",
  "tgtAvgHr",
  "tgtAvgHrJit",
  "tgtCadence",
  "tgtCadenceJit",
  "tgtAscent",
  "tgtAscentJit",
  "tgtPower",
  "tgtPowerJit",
  "tgtCalories",
  "tgtCaloriesJit",
];

export function initGenerator(ctx) {
  const { map, editor, updateMessage } = ctx;

  let paceChart = null;
  let hrChart = null;
  let previewData = null;
  let previewTimer = null;
  let previewMarker = null;
  let lastRealData = null;

  // Weight & height persistence
  const weightInput = document.getElementById("weightInput");
  if (weightInput) {
    const saved = localStorage.getItem("fit_weight");
    if (saved) weightInput.value = saved;
    weightInput.addEventListener("change", () => {
      localStorage.setItem("fit_weight", weightInput.value);
    });
  }
  const heightInput = document.getElementById("heightCm");
  if (heightInput) {
    const savedH = localStorage.getItem("fit_height_cm");
    if (savedH) heightInput.value = savedH;
    heightInput.addEventListener("change", () => {
      localStorage.setItem("fit_height_cm", heightInput.value.trim());
    });
  }

  // Data switches persistence
  function loadSwitches() {
    try {
      const raw = localStorage.getItem(OPT_SWITCH_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      for (const id of SWITCH_IDS) {
        const el = document.getElementById(id);
        if (el && obj && typeof obj[id] === "boolean") el.checked = obj[id];
      }
    } catch {
      // ignore
    }
  }
  function saveSwitches() {
    try {
      const obj = {};
      for (const id of SWITCH_IDS) {
        const el = document.getElementById(id);
        if (el) obj[id] = Boolean(el.checked);
      }
      localStorage.setItem(OPT_SWITCH_KEY, JSON.stringify(obj));
    } catch {
      // ignore
    }
  }
  loadSwitches();
  for (const id of SWITCH_IDS) {
    document.getElementById(id)?.addEventListener("change", saveSwitches);
  }

  // Save location & ZIP archive config
  function readSaveCfg() {
    try {
      const raw = localStorage.getItem(SAVE_CFG_KEY);
      if (raw) {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === "object") {
          return {
            saveRoot: typeof obj.saveRoot === "string" ? obj.saveRoot.trim() : "",
            saveMode: obj.saveMode === "zip" ? "zip" : "folder",
          };
        }
      }
    } catch {
      // ignore
    }
    return { saveRoot: "", saveMode: "folder" };
  }

  function renderSaveCfgUI() {
    const cfg = readSaveCfg();
    const rootEl = document.getElementById("saveRootInput");
    if (rootEl) rootEl.value = cfg.saveRoot;
    document.querySelectorAll('input[name="savemode"]').forEach((r) => {
      r.checked = r.value === cfg.saveMode;
    });
    const tipEl = document.getElementById("saveCfgTip");
    if (tipEl) {
      const dirText = cfg.saveRoot || "桌面\\跑步文件夹（默认）";
      const modeText = cfg.saveMode === "zip" ? "打包 ZIP（PaceLab-导出.zip）" : "文件夹分类";
      tipEl.textContent = `当前：${dirText} · 方式：${modeText}`;
    }
  }

  const saveCfgBtn = document.getElementById("saveCfgBtn");
  const savePathPanel = document.getElementById("savePathPanel");
  if (saveCfgBtn && savePathPanel) {
    saveCfgBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = savePathPanel.style.display === "none";
      savePathPanel.style.display = open ? "block" : "none";
      if (open) renderSaveCfgUI();
      ["settingsPanel", "shapePanel", "savedPanel"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = "none";
      });
    });
  }
  document.getElementById("saveRootClear")?.addEventListener("click", () => {
    const rootEl = document.getElementById("saveRootInput");
    if (rootEl) rootEl.value = "";
    const tipEl = document.getElementById("saveCfgTip");
    if (tipEl) tipEl.textContent = "已清空路径，点「保存设置」恢复默认（桌面\\跑步文件夹）";
  });
  document.getElementById("saveCfgOk")?.addEventListener("click", () => {
    const saveRoot = String(document.getElementById("saveRootInput")?.value || "").trim();
    const checkedMode = document.querySelector('input[name="savemode"]:checked')?.value;
    const saveMode = checkedMode === "zip" ? "zip" : "folder";
    try {
      localStorage.setItem(SAVE_CFG_KEY, JSON.stringify({ saveRoot, saveMode }));
    } catch {
      updateMessage("保存设置失败：本地存储不可用", true);
      return;
    }
    renderSaveCfgUI();
    if (savePathPanel) savePathPanel.style.display = "none";
    updateMessage(
      `保存设置已生效：${saveRoot || "默认目录"} · ${saveMode === "zip" ? "打包 ZIP" : "文件夹分层"}`
    );
  });
  renderSaveCfgUI();

  // Pace curve mode toggle
  const paceCurveBtn = document.getElementById("paceCurveBtn");
  function paintPaceCurveBtn() {
    if (!paceCurveBtn) return;
    let mode = "step";
    try {
      mode = localStorage.getItem(PACE_MODE_KEY) === "smooth" ? "smooth" : "step";
    } catch {
      // ignore
    }
    paceCurveBtn.textContent = `曲线：${mode === "smooth" ? "平滑" : "棱角"}`;
  }
  if (paceCurveBtn) {
    paceCurveBtn.addEventListener("click", () => {
      let mode = "step";
      try {
        mode = localStorage.getItem(PACE_MODE_KEY) === "smooth" ? "smooth" : "step";
        localStorage.setItem(PACE_MODE_KEY, mode === "step" ? "smooth" : "step");
      } catch {
        // ignore
      }
      paintPaceCurveBtn();
    });
    paintPaceCurveBtn();
  }

  function showSavedFiles(paths) {
    const box = document.getElementById("savedFiles");
    if (!box) return;
    const body = box.querySelector(".sf-body");
    if (!paths || !paths.length) {
      box.style.display = "none";
      if (body) body.innerHTML = "";
      return;
    }
    if (body) {
      body.innerHTML =
        paths
          .map((p) => {
            const parts = p.split(/[\\/]/);
            const name = parts[parts.length - 1];
            const dir = parts.slice(0, -1).join("\\");
            return `<div class="sf-item"><b>${escapeHtml(name)}</b><span>${escapeHtml(dir)}</span></div>`;
          })
          .join("") +
        '<div class="sf-actions">' +
        '<button type="button" data-sf-open="/keep-upload.html" class="pill-keep"><svg class="ft-ic ft-ic-sm" viewBox="0 0 24 24"><path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>去 Keep 上传</button>' +
        '<button type="button" data-sf-open="/codoon-upload.html" class="pill-codoon"><svg class="ft-ic ft-ic-sm" viewBox="0 0 24 24"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>去咕咚上传</button>' +
        "</div>";
      body.querySelectorAll("[data-sf-open]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = btn.getAttribute("data-sf-open");
          if (typeof window.openSubToolWindow === "function") window.openSubToolWindow(target);
          else window.open(target, "fittool_sub");
        });
      });
    }
    box.style.display = "block";
    box.classList.remove("ft-pop-in");
    void box.offsetWidth;
    box.classList.add("ft-pop-in");
    const closeBtn = document.getElementById("sfClose");
    if (closeBtn && !closeBtn.dataset.bound) {
      closeBtn.dataset.bound = "1";
      closeBtn.addEventListener("click", () => (box.style.display = "none"));
    }
  }

  function rebuildExportTimes() {
    const container = document.getElementById("exportTimes");
    const countInput = document.getElementById("exportCount");
    if (!container || !countInput) return;

    const count = Math.max(1, Math.min(20, parseInt(countInput.value, 10) || 1));
    const now = new Date();
    container.innerHTML = "";

    const hintRow = document.createElement("div");
    hintRow.className = "export-times-hint";
    const hintLabel = document.createElement("span");
    hintLabel.textContent = "每份设置说明";
    const hintBtn = document.createElement("button");
    hintBtn.type = "button";
    hintBtn.className = "export-hint-btn";
    hintBtn.textContent = "？";
    const hintDetail = document.createElement("div");
    hintDetail.className = "export-hint-detail";
    hintDetail.style.display = "none";
    hintDetail.textContent =
      "每份：开始时间 | 配速(分/公里) | 波动(±秒/公里)——如 6 / 30 = 基础 6'00\"/km，每份在此范围内随机";
    hintBtn.addEventListener("click", () => {
      hintDetail.style.display = hintDetail.style.display === "none" ? "block" : "none";
    });
    hintRow.append(hintLabel, hintBtn, hintDetail);
    container.appendChild(hintRow);

    for (let i = 0; i < count; i++) {
      const row = document.createElement("div");
      row.className = "export-time-row";

      const top = document.createElement("div");
      top.className = "export-row-top";
      const label = document.createElement("span");
      label.textContent = `第 ${i + 1} 份`;
      const timeInput = document.createElement("input");
      timeInput.type = "datetime-local";
      timeInput.className = "export-time-input";
      timeInput.dataset.index = String(i);
      timeInput.value = dateToLocalInputValue(new Date(now.getTime() + i * 86400000));
      top.append(label, timeInput);

      const bottom = document.createElement("div");
      bottom.className = "export-row-bottom";
      bottom.innerHTML = `
        <span class="export-pace-tag">配速</span>
        <input type="number" class="export-pace-min" min="1" max="30" step="1" value="7" title="配速分钟数" />
        <span class="export-unit">分</span>
        <input type="number" class="export-pace-sec-val" min="0" max="59" step="1" value="0" title="配速秒数(0-59)" />
        <span class="export-unit">秒</span>
        <span class="export-pace-tag">波动</span>
        <input type="number" class="export-pace-sec" min="0" max="120" step="5" value="30" title="配速波动(±秒/公里)" />
        <span class="export-unit">±秒</span>
      `;
      row.append(top, bottom);
      container.appendChild(row);
    }
  }

  function applyBatchVariants() {
    const count = Math.max(1, Math.min(20, parseInt(document.getElementById("batchCount")?.value, 10) || 5));
    const dayGap = Math.max(0, Math.min(7, parseInt(document.getElementById("batchDayGap")?.value, 10) || 0));
    const paceJit = Math.max(0, Math.min(120, parseInt(document.getElementById("batchPaceJit")?.value, 10) || 0));

    const exportCountEl = document.getElementById("exportCount");
    if (!exportCountEl) return;
    exportCountEl.value = String(count);
    rebuildExportTimes();

    const container = document.getElementById("exportTimes");
    if (!container) return;
    const timeInputs = Array.from(container.querySelectorAll(".export-time-input"));
    const jitInputs = Array.from(container.querySelectorAll(".export-pace-sec"));

    let baseDay = null;
    const startDateInput = document.getElementById("batchStartDate");
    if (startDateInput && startDateInput.value) {
      const d = new Date(`${startDateInput.value}T00:00:00`);
      if (!Number.isNaN(d.getTime())) baseDay = d;
    }
    if (!baseDay) {
      const ref = timeInputs[0]?.value ? new Date(timeInputs[0].value) : new Date();
      const valid = Number.isNaN(ref.getTime()) ? new Date() : ref;
      baseDay = new Date(valid.getFullYear(), valid.getMonth(), valid.getDate());
    }

    const baseMs = baseDay.getTime();
    let prevMs = 0;
    timeInputs.forEach((input, idx) => {
      let dayMs = baseMs;
      if (dayGap > 0) {
        const jitterDays = (Math.random() * 0.5 - 0.25) * dayGap;
        dayMs = baseMs + (idx * dayGap + jitterDays) * 86400000;
      }
      const d = new Date(dayMs);
      d.setHours(0, 0, 0, 0);
      const randHour = 5.5 + Math.random() * 16;
      const offsetMs =
        Math.floor(randHour) * 3600000 + Math.floor((randHour % 1) * 60) * 60000;
      let ts = d.getTime() + offsetMs;

      if (dayGap === 0 && idx > 0) {
        const minStep = (1.5 + Math.random() * 2) * 3600000;
        if (ts < prevMs + minStep) ts = prevMs + minStep;
      } else if (idx > 0 && ts < prevMs + 1800000) {
        ts = prevMs + 1800000;
      }
      prevMs = ts;
      input.value = dateToLocalInputValue(new Date(ts));
    });

    jitInputs.forEach((el) => (el.value = String(paceJit)));
    const firstStr = timeInputs[0] ? timeInputs[0].value.replace("T", " ") : "";
    updateMessage(
      `批量变体已排好：${count} 份，从 ${firstStr} 开始，配速波动 ±${paceJit} 秒/公里。点「生成 FIT 文件」开始。`
    );
  }

  function collectExtraParams() {
    const posNum = (id) => {
      const v = parseFloat(document.getElementById(id)?.value);
      return Number.isFinite(v) && v > 0 ? v : undefined;
    };
    let paceMode = "step";
    try {
      paceMode = localStorage.getItem(PACE_MODE_KEY) === "smooth" ? "smooth" : "step";
    } catch {
      // ignore
    }
    const isOn = (id) => {
      const el = document.getElementById(id);
      return el ? Boolean(el.checked) : true;
    };
    const saveCfg = readSaveCfg();
    const heightCm = posNum("heightCm");
    return {
      targetDistanceKm: posNum("tgtDistance"),
      targetDistanceKmJitter: posNum("tgtDistanceJit"),
      targetAvgHr: posNum("tgtAvgHr"),
      targetAvgHrJitter: posNum("tgtAvgHrJit"),
      targetCadence: posNum("tgtCadence"),
      targetCadenceJitter: posNum("tgtCadenceJit"),
      ascentMeters: posNum("tgtAscent"),
      ascentMetersJitter: posNum("tgtAscentJit"),
      avgPowerW: posNum("tgtPower"),
      avgPowerWJitter: posNum("tgtPowerJit"),
      targetCalories: posNum("tgtCalories"),
      targetCaloriesJitter: posNum("tgtCaloriesJit"),
      heightCm: heightCm && heightCm >= 120 && heightCm <= 220 ? heightCm : undefined,
      includeHr: isOn("optHr"),
      includeAscent: isOn("optAscent"),
      includePower: isOn("optPower"),
      includeDynamics: isOn("optDynamics"),
      randomStart: isOn("optRandomStart"),
      saveRoot: saveCfg.saveRoot,
      saveMode: saveCfg.saveMode,
      paceMode,
    };
  }

  function saveAdvData() {
    try {
      const obj = {};
      for (const id of ADV_FIELD_IDS) {
        const el = document.getElementById(id);
        if (el && String(el.value || "").trim()) obj[id] = el.value;
      }
      localStorage.setItem(ADV_DATA_KEY, JSON.stringify(obj));
    } catch {
      // ignore
    }
  }

  function loadAdvData() {
    try {
      const raw = localStorage.getItem(ADV_DATA_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      let loaded = 0;
      for (const id of ADV_FIELD_IDS) {
        const el = document.getElementById(id);
        if (el && obj && obj[id] !== undefined) {
          el.value = obj[id];
          loaded++;
        }
      }
      if (loaded) {
        const box = document.getElementById("advDataBox");
        if (box) box.open = true;
        editor.updateDistanceInfo();
      }
    } catch {
      // ignore
    }
  }

  function sanitizeDataInputs() {
    const tgtKmRaw = parseFloat(document.getElementById("tgtDistance")?.value);
    const tgtKm = Number.isFinite(tgtKmRaw) && tgtKmRaw > 0 ? tgtKmRaw : null;
    const weightKg = Number(document.getElementById("weightInput")?.value) || 65;
    const cleared = [];

    const check = (id, label, pred) => {
      const el = document.getElementById(id);
      if (!el) return;
      const str = String(el.value || "").trim();
      if (!str) return;
      const n = parseFloat(str);
      if (!Number.isFinite(n) || n <= 0 || !pred(n)) {
        el.value = "";
        cleared.push(label);
      }
    };

    check("tgtAvgHr", "平均心率", (v) => v >= 60 && v <= 220);
    check("tgtCadence", "平均步频", (v) => v >= 80 && v <= 260);
    check("tgtAscent", "爬升高度", (v) => v <= Math.min(8000, Math.max(300, (tgtKm || 0) * 150 || 8000)));
    check("tgtPower", "平均功率", (v) => v >= 30 && v <= 900);
    check("tgtCalories", "消耗", (v) => (tgtKm ? v <= tgtKm * weightKg * 3 + 300 : v <= 8000));

    if (cleared.length) saveAdvData();
    return cleared;
  }

  function renderDataSummary(data) {
    const el = document.getElementById("dataSummary");
    if (!el || !data) return;
    const km = (data.totalDistanceMeters || 0) / 1000;
    const dur = Math.round(data.totalDurationSec || 0);
    const paceRounded = km > 0 ? Math.round(dur / km) : 0;
    const paceStr =
      paceRounded > 0
        ? `${Math.floor(paceRounded / 60)}'${String(paceRounded % 60).padStart(2, "0")}"`
        : "--";
    const h = Math.floor(dur / 3600);
    const m = Math.floor((dur % 3600) / 60);
    const s = dur % 60;
    const durStr =
      h > 0
        ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
        : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;

    const items = [
      ["里程", `${km.toFixed(2)} km`],
      ["时长", durStr],
      ["平均配速", `${paceStr} /km`],
      ["平均心率", data.includeHr === false ? "已关闭" : `${data.avgHeartRate || 0} bpm`],
      ["平均步频", `${data.avgCadence || 0} spm`],
      ["爬升高度", data.includeAscent === false ? "0 m (已关)" : `${data.totalAscent || 0} m`],
      ["消耗", `${data.calories || 0} kcal`],
      ["平均功率", data.includePower === false ? "已关闭" : `${data.avgPower || 0} W`],
    ];
    el.innerHTML =
      '<div class="ds-title">本次数据（可回到上方修改后重新预览）</div><div class="ds-grid">' +
      items.map(([k, v]) => `<div class="ds-item"><span>${k}</span><b>${v}</b></div>`).join("") +
      "</div>";
    el.style.display = "block";
  }

  function renderPreviewCharts(data) {
    if (!data || !Array.isArray(data.samples) || !data.samples.length) {
      updateMessage("预览数据为空", true);
      return;
    }
    const labels = data.samples.map((s) => (s.timeSec / 60).toFixed(1));
    const paceValues = data.samples.map((s) => 1000 / (s.speed > 0 ? s.speed : 0.01) / 60);
    const hrValues = data.samples.map((s) => s.heartRate);

    if (paceChart) paceChart.destroy();
    if (hrChart) hrChart.destroy();

    paceChart = new Chart(document.getElementById("paceChart").getContext("2d"), {
      type: "line",
      data: {
        labels,
        datasets: [
          { label: "配速 (min/km)", data: paceValues, borderColor: "#1976d2", tension: 0.2, pointRadius: 0 },
        ],
      },
      options: {
        responsive: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { title: { display: true, text: "时间 (分钟)" } },
          y: { reverse: true, title: { display: true, text: "min/km" } },
        },
      },
    });

    hrChart = new Chart(document.getElementById("hrChart").getContext("2d"), {
      type: "line",
      data: {
        labels,
        datasets: [
          { label: "心率 (bpm)", data: hrValues, borderColor: "#e53935", tension: 0.2, pointRadius: 0 },
        ],
      },
      options: {
        responsive: true,
        plugins: { legend: { display: false } },
        scales: {
          x: { title: { display: true, text: "时间 (分钟)" } },
          y: { title: { display: true, text: "bpm" } },
        },
      },
    });
  }

  function updateLiveInfo(sample) {
    const el = document.getElementById("liveInfo");
    if (!el || !sample) return;
    const t = Math.max(0, sample.timeSec || 0);
    const min = Math.floor(t / 60);
    const sec = Math.floor(t % 60);
    const paceRounded = Math.round(1000 / (sample.speed > 0 ? sample.speed : 0.01));
    const pMin = Math.floor(paceRounded / 60);
    const pSec = paceRounded % 60;
    el.textContent = `时间 ${min}:${String(sec).padStart(2, "0")}  配速 ${pMin}'${String(pSec).padStart(2, "0")}"/km  心率 ${Math.round(sample.heartRate || 0)} bpm`;
  }

  function toMapLatLng(lat, lng) {
    if (!basemapIsGcj()) return [lat, lng];
    const g = wgs84ToGcj02(lat, lng);
    return [g.lat, g.lng];
  }

  function startPreviewPlayback() {
    const samples = previewData?.samples || [];
    if (samples.length < 2) return;
    const n = samples.length;
    const totalSec = samples[n - 1].timeSec || 1;
    const playSec = Math.max(15, Math.min(45, totalSec / 30));

    if (previewTimer) {
      cancelAnimationFrame(previewTimer);
      previewTimer = null;
    }
    const startWall = performance.now();
    let idx = 1;

    const tick = (now) => {
      if (!editor.getPoints().length) {
        previewTimer = null;
        if (previewMarker) {
          map.removeLayer(previewMarker);
          previewMarker = null;
        }
        return;
      }
      const elapsed = (now - startWall) / 1000;
      if (elapsed >= playSec) {
        const last = samples[n - 1];
        if (previewMarker && last.lat != null && last.lng != null) {
          previewMarker.setLatLng(toMapLatLng(last.lat, last.lng));
        }
        updateLiveInfo(last);
        previewTimer = null;
        return;
      }
      const simT = (elapsed / playSec) * totalSec;
      while (idx < n - 1 && samples[idx].timeSec < simT) idx++;
      const a = samples[idx - 1];
      const b = samples[idx];
      const dt = Math.max(1e-4, b.timeSec - a.timeSec);
      const f = Math.min(1, Math.max(0, (simT - a.timeSec) / dt));
      const lat = a.lat + (b.lat - a.lat) * f;
      const lng = a.lng + (b.lng - a.lng) * f;
      if (previewMarker) previewMarker.setLatLng(toMapLatLng(lat, lng));
      updateLiveInfo({
        timeSec: a.timeSec + (b.timeSec - a.timeSec) * f,
        speed: a.speed + (b.speed - a.speed) * f,
        heartRate: a.heartRate + (b.heartRate - a.heartRate) * f,
      });
      previewTimer = requestAnimationFrame(tick);
    };
    previewTimer = requestAnimationFrame(tick);
  }

  function readFirstExportRow() {
    const container = document.getElementById("exportTimes");
    const times = container ? Array.from(container.querySelectorAll(".export-time-input")) : [];
    const mins = container ? Array.from(container.querySelectorAll(".export-pace-min")) : [];
    const secs = container ? Array.from(container.querySelectorAll(".export-pace-sec-val")) : [];
    const jits = container ? Array.from(container.querySelectorAll(".export-pace-sec")) : [];
    if (!times.length || !mins.length) return { error: "请先设置导出时间和配速" };
    if (!times[0].value) times[0].value = dateToLocalInputValue(new Date());
    const startDate = new Date(times[0].value);
    if (Number.isNaN(startDate.getTime())) return { error: "开始时间无效" };
    const pMin = parseInt(mins[0].value, 10);
    const pSec = secs[0] ? parseInt(secs[0].value, 10) || 0 : 0;
    if (!Number.isFinite(pMin) || pMin <= 0 || pSec < 0 || pSec > 59) {
      return { error: "配速无效（分钟 1-30，秒 0-59）" };
    }
    return {
      startDate,
      paceSecondsPerKm: pMin * 60 + pSec,
      paceJitterSec: jits[0] ? parseFloat(jits[0].value) || 0 : 0,
    };
  }

  let previewReqSeq = 0;
  let previewAbort = null;

  async function previewActivity() {
    const pts = editor.getPoints();
    if (pts.length < 2) return updateMessage("请至少在地图上选择两个点形成轨迹", true);
    const row = readFirstExportRow();
    if (row.error) return updateMessage(row.error, true);

    if (previewAbort) previewAbort.abort();
    const mySeq = ++previewReqSeq;
    const ac = new AbortController();
    previewAbort = ac;

    updateMessage("正在生成预览，请稍候...");
    try {
      const resp = await fetch("/api/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({
          startTime: row.startDate.toISOString(),
          points: editor.pointsToWgs84(pts),
          paceSecondsPerKm: row.paceSecondsPerKm,
          paceJitterSec: row.paceJitterSec,
          hrRest: parseInt(document.getElementById("hrRest").value, 10) || 60,
          hrMax: parseInt(document.getElementById("hrMax").value, 10) || 180,
          lapCount: editor.readLapCount(),
          weightKg: Number(document.getElementById("weightInput").value) || 65,
          ...collectExtraParams(),
        }),
      });
      if (mySeq !== previewReqSeq) return;
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        return updateMessage(err.error || "预览失败", true);
      }
      const data = await resp.json();
      if (mySeq !== previewReqSeq) return;
      renderPreviewCharts(data);
      renderDataSummary(data);
      updateMessage(
        `预览已生成，总距离约 ${(data.totalDistanceMeters / 1000).toFixed(2)} 公里，总时间约 ${(data.totalDurationSec / 60).toFixed(1)} 分钟`
      );
      previewData = data;
      if (previewTimer) {
        cancelAnimationFrame(previewTimer);
        previewTimer = null;
      }
      if (previewMarker) {
        map.removeLayer(previewMarker);
        previewMarker = null;
      }
      if (data.samples && data.samples.length > 0) {
        previewMarker = L.circleMarker(
          toMapLatLng(data.samples[0].lat, data.samples[0].lng),
          {
            radius: 6,
            color: "#1976d2",
          }
        ).addTo(map);
        startPreviewPlayback();
      }
    } catch (err) {
      if (mySeq !== previewReqSeq || (err && err.name === "AbortError")) return;
      console.error(err);
      updateMessage("预览请求失败，请稍后重试", true);
    }
  }

  async function previewValues() {
    const pts = editor.getPoints();
    if (pts.length < 2) return updateMessage("请先在地图上画出路线", true);
    const row = readFirstExportRow();
    if (row.error) return updateMessage(row.error, true);

    const cleared = sanitizeDataInputs();
    try {
      const resp = await fetch("/api/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          startTime: row.startDate.toISOString(),
          points: editor.pointsToWgs84(pts),
          paceSecondsPerKm: row.paceSecondsPerKm,
          paceJitterSec: row.paceJitterSec,
          hrRest: parseInt(document.getElementById("hrRest").value, 10) || 60,
          hrMax: parseInt(document.getElementById("hrMax").value, 10) || 180,
          lapCount: editor.readLapCount(),
          weightKg: Number(document.getElementById("weightInput").value) || 65,
          ...collectExtraParams(),
        }),
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        return updateMessage(err.error || "预览失败", true);
      }
      const data = await resp.json();
      const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el && Number.isFinite(Number(val))) el.value = Math.round(Number(val));
      };
      setVal("tgtAvgHr", data.avgHeartRate);
      setVal("tgtCadence", data.avgCadence);
      setVal("tgtAscent", data.totalAscent);
      setVal("tgtPower", data.avgPower);
      setVal("tgtCalories", data.calories);
      const box = document.getElementById("advDataBox");
      if (box) box.open = true;
      renderDataSummary(data);
      const clearedNote = cleared.length
        ? `；已自动清空不合理项：${cleared.join("、")}（改回自动计算）`
        : "";
      updateMessage(
        `已填入本次数据：${(data.totalDistanceMeters / 1000).toFixed(2)} 公里 / ${data.lapsUsed} 圈（单圈 ${data.lapMeters} 米），可直接改${clearedNote}`
      );
    } catch (err) {
      console.error(err);
      updateMessage("预览请求失败，请稍后重试", true);
    }
  }

  async function generateFit() {
    const pts = editor.getPoints();
    if (pts.length < 2) return updateMessage("请至少在地图上选择两个点形成轨迹", true);

    const hrRest = parseInt(document.getElementById("hrRest").value, 10) || 60;
    const hrMax = parseInt(document.getElementById("hrMax").value, 10) || 180;
    const lapCount = editor.readLapCount();
    const count = Math.max(
      1,
      Math.min(20, parseInt(document.getElementById("exportCount")?.value, 10) || 1)
    );
    const weightKg = Number(document.getElementById("weightInput").value) || 65;

    const container = document.getElementById("exportTimes");
    const times = container ? Array.from(container.querySelectorAll(".export-time-input")) : [];
    const mins = container ? Array.from(container.querySelectorAll(".export-pace-min")) : [];
    const secs = container ? Array.from(container.querySelectorAll(".export-pace-sec-val")) : [];
    const jits = container ? Array.from(container.querySelectorAll(".export-pace-sec")) : [];
    if (times.length < count || mins.length < count || secs.length < count || jits.length < count) {
      return updateMessage("导出份数与时间/配速行数不一致", true);
    }

    const extra = collectExtraParams();

    // Pre-validate all batch rows before starting any export
    const validatedRows = [];
    for (let i = 0; i < count; i++) {
      if (!times[i]?.value) return updateMessage(`请为第 ${i + 1} 份设置开始日期时间`, true);
      const startDate = new Date(times[i].value);
      if (Number.isNaN(startDate.getTime())) {
        return updateMessage(`第 ${i + 1} 份的开始时间无效`, true);
      }
      const pMin = parseInt(mins[i].value, 10);
      const pSec = parseInt(secs[i].value, 10) || 0;
      if (!Number.isFinite(pMin) || pMin <= 0 || pSec < 0 || pSec > 59) {
        return updateMessage(`第 ${i + 1} 份的配速无效（分钟 1-30，秒 0-59）`, true);
      }
      validatedRows.push({
        startDate,
        paceSec: pMin * 60 + pSec,
        paceJit: parseFloat(jits[i].value) || 0,
      });
    }

    const savedPaths = [];
    const distancesKm = [];
    const usedLapsList = [];
    const genBtn = document.getElementById("generateFit");
    if (genBtn) {
      genBtn.classList.add("is-busy");
      genBtn.disabled = true;
    }

    try {
      for (let i = 0; i < count; i++) {
        updateMessage(`正在生成第 ${i + 1}/${count} 个 FIT 文件，请稍候...`);
        const { startDate, paceSec, paceJit } = validatedRows[i];

        let variantPts = pts;
        let startFraction;
        if (count > 1) {
          if (extra.randomStart) {
            // 闭合环批量导出：把起点均匀分布到整圈不同位置
            startFraction = ((i + Math.random() * 0.4) / count) % 1;
          }
          const offsetM = Math.max(0, parseFloat(document.getElementById("batchOffset")?.value) || 0);
          if (offsetM > 0) {
            const dir = i % 2 === 0 ? 1 : -1;
            const shiftM = offsetM * (0.35 + Math.random() * 0.65) * dir;
            variantPts = shiftAlongPath(pts, shiftM);
          }
        }

        const resp = await fetch("/api/generate-fit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            startTime: startDate.toISOString(),
            points: editor.pointsToWgs84(variantPts),
            paceSecondsPerKm: paceSec,
            paceJitterSec: paceJit,
            hrRest,
            hrMax,
            lapCount,
            variantIndex: i + 1,
            weightKg,
            startFraction,
            ...extra,
          }),
        });

        if (!resp.ok) {
          const err = await resp.json().catch(() => ({}));
          return updateMessage(err.error || "生成失败", true);
        }

        const blob = await resp.blob();
        if (!blob || blob.size === 0) {
          return updateMessage("生成的文件为空，请重试", true);
        }

        const hdrNum = (k) => {
          const v = resp.headers.get(k);
          return v != null && v !== "" ? Number(v) : undefined;
        };

        const realDist = hdrNum("X-Real-Distance");
        if (realDist != null) distancesKm.push(realDist / 1000);
        const usedLaps = hdrNum("X-Used-Laps");
        if (usedLaps != null) usedLapsList.push(usedLaps);

        const summary = {
          totalDistanceMeters: realDist,
          totalDurationSec: hdrNum("X-Duration"),
          avgHeartRate: hdrNum("X-Avg-Hr"),
          avgCadence: hdrNum("X-Avg-Cadence"),
          totalAscent: hdrNum("X-Ascent"),
          avgPower: hdrNum("X-Avg-Power"),
          calories: hdrNum("X-Calories"),
          includeHr: extra.includeHr,
          includeAscent: extra.includeAscent,
          includePower: extra.includePower,
        };
        if (Number.isFinite(summary.totalDistanceMeters)) lastRealData = summary;

        const filePathHdr = resp.headers.get("X-File-Path");
        if (filePathHdr) {
          try {
            savedPaths.push(decodeURIComponent(filePathHdr));
          } catch {
            savedPaths.push(filePathHdr);
          }
        }

        const url = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        const nameHdr = resp.headers.get("X-File-Name");
        let downloadName = count > 1 ? `run_${i + 1}.fit` : "run.fit";
        if (nameHdr) {
          try {
            downloadName = decodeURIComponent(nameHdr);
          } catch {
            downloadName = nameHdr;
          }
        }
        a.download = downloadName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => window.URL.revokeObjectURL(url), 4000);

        // Remember recent FIT in localStorage so desktop Codoon tool's one-click import works too
        if (blob.size <= 1_200_000) {
          try {
            const buf = new Uint8Array(await blob.arrayBuffer());
            let bin = "";
            for (let k = 0; k < buf.length; k += 0x8000) {
              bin += String.fromCharCode.apply(null, buf.subarray(k, k + 0x8000));
            }
            const b64 = btoa(bin);
            const RKEY = "ft_recent_generated_fits_v1";
            const prev = JSON.parse(localStorage.getItem(RKEY) || "[]");
            const arr = Array.isArray(prev) ? prev : [];
            const next = [{ name: downloadName, data: b64, time: Date.now() }]
              .concat(arr.filter((x) => x && x.name !== downloadName))
              .slice(0, 3);
            localStorage.setItem(RKEY, JSON.stringify(next));
          } catch {
            // ignore quota errors
          }
        }
      }

      if (savedPaths.length) {
        const distNote = distancesKm.length
          ? `\n实际里程：${distancesKm.map((d) => d.toFixed(2)).join(" / ")} 公里${usedLapsList.length ? `（圈数 ${lapsText(usedLapsList[0])}）` : ""}`
          : "";
        updateMessage(
          `已生成 ${count} 个 FIT 文件${distNote}\n已自动保存到：\n${savedPaths.join("\n")}\n（同时已在浏览器中下载）`
        );
        showSavedFiles(savedPaths);
      } else {
        const distNote = distancesKm.length
          ? `（实际里程 ${distancesKm.map((d) => d.toFixed(2)).join(" / ")} 公里）`
          : "";
        updateMessage(`已生成 ${count} 个 FIT 文件并开始下载${distNote}`);
        showSavedFiles([]);
      }
      if (lastRealData) renderDataSummary(lastRealData);
    } catch (err) {
      console.error(err);
      updateMessage("请求失败，请稍后重试", true);
    } finally {
      if (genBtn) {
        genBtn.classList.remove("is-busy");
        genBtn.disabled = false;
      }
    }
  }

  // Bind controls
  document.getElementById("exportCount")?.addEventListener("input", rebuildExportTimes);
  document.getElementById("generateFit")?.addEventListener("click", generateFit);
  document.getElementById("previewBtn")?.addEventListener("click", previewActivity);
  document.getElementById("previewValuesBtn")?.addEventListener("click", previewValues);
  document.getElementById("batchApply")?.addEventListener("click", applyBatchVariants);
  document.getElementById("tgtDistance")?.addEventListener("input", editor.updateDistanceInfo);

  document.getElementById("resetDataBtn")?.addEventListener("click", () => {
    ADV_FIELD_IDS.forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = "";
    });
    saveAdvData();
    editor.updateDistanceInfo();
    updateMessage("已清空自定义数据，全部改回自动计算");
  });

  ADV_FIELD_IDS.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("input", saveAdvData);
    el.addEventListener("change", saveAdvData);
  });

  // Batch collapsible panel
  const batchBox = document.getElementById("batchBox");
  const batchToggle = document.getElementById("batchToggle");
  if (batchBox && batchToggle) {
    let isOpen = false;
    try {
      isOpen = localStorage.getItem(BATCH_OPEN_KEY) === "1";
    } catch {
      // ignore
    }
    batchBox.classList.toggle("open", isOpen);
    batchToggle.addEventListener("click", () => {
      const next = !batchBox.classList.contains("open");
      batchBox.classList.toggle("open", next);
      try {
        localStorage.setItem(BATCH_OPEN_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
    });
  }

  const batchStartDateEl = document.getElementById("batchStartDate");
  if (batchStartDateEl && !batchStartDateEl.value) {
    batchStartDateEl.value = dateToLocalInputValue(new Date()).slice(0, 10);
  }

  loadAdvData();
  rebuildExportTimes();
}
