/* ================================================================
   FitTool Desktop Workflow & Drag-Safe Motion Controller
   - 3 步工作流分栏 + 滑块指示器
   - 顶部 4 模式切换滑块同步
   - 地图底部上下文引导浮条（空路线一键套跑道 / 路线就绪直达下一步）
   - 右下角浮动 Toast 通知 + KPI 数字跳动 + 弹层弹性入场
   - 拖地图期间自动暂停非必要动效，保持 60/120fps 顺滑手感
   ================================================================ */

const OK_RE = /成功|已生成|已导出|已下载|已完成|已保存|已应用|已收藏|已闭合|已反向|已恢复|已定位|已固定|已同步|已生效|已填入|已排好|已加到/;
const ERR_RE = /失败|错误|异常|无效|不可用|请先|请至少|缺少|没有可|超时|无法/;

export function initMotionAndWorkflow({ map, editor, updateMessage }) {
  let dragging = false;
  let toastHost = null;
  let lastToastText = "";
  let lastToastAt = 0;
  const bootAt = Date.now();
  let activeStep = "stepRoute";

  // 1. 拖拽保护：按住拖动地图期间冻结重排类微动效
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (e && (e.button === 0 || e.pointerType === "touch")) dragging = true;
    },
    true
  );
  const clearDrag = () => {
    dragging = false;
  };
  document.addEventListener("pointerup", clearDrag, true);
  document.addEventListener("pointercancel", clearDrag, true);
  window.addEventListener("blur", clearDrag);

  // 2. 右下角 Toast 通知系统
  function ensureToastHost() {
    if (toastHost && document.body.contains(toastHost)) return toastHost;
    toastHost = document.createElement("div");
    toastHost.id = "ftToastHost";
    document.body.appendChild(toastHost);
    return toastHost;
  }

  function showToast(text, kind = "info") {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return;
    if (Date.now() - bootAt < 1800) return;
    const now = Date.now();
    if (clean === lastToastText && now - lastToastAt < 900) return;
    if (now - lastToastAt < 450 && kind === "info") return;
    lastToastText = clean;
    lastToastAt = now;

    const host = ensureToastHost();
    while (host.children.length >= 3) host.removeChild(host.firstChild);

    const el = document.createElement("div");
    el.className = `ft-toast ${kind === "err" ? "ft-err" : kind === "ok" ? "ft-ok" : "ft-info"}`;
    const ico = document.createElement("div");
    ico.className = "ft-ico";
    ico.textContent = kind === "err" ? "!" : kind === "ok" ? "✓" : "i";
    const txt = document.createElement("div");
    txt.className = "ft-txt";
    txt.textContent = clean.length > 64 ? `${clean.slice(0, 64)}…` : clean;
    const bar = document.createElement("div");
    bar.className = "ft-progress";
    el.append(ico, txt, bar);
    host.appendChild(el);

    setTimeout(() => {
      el.classList.add("ft-out");
      setTimeout(() => el.remove(), 240);
    }, 3200);
  }

  function classifyToast(text, isError) {
    if (isError) return "err";
    if (OK_RE.test(text)) return "ok";
    if (ERR_RE.test(text)) return "err";
    return "info";
  }

  // 3. 3 步工作流侧边栏切换 + 滑块指示器
  const stepBtns = Array.from(document.querySelectorAll(".sb-step-btn[data-step-tab]"));
  const stepPages = Array.from(document.querySelectorAll(".sb-step-page"));
  const stepSlider = document.getElementById("sbStepSlider");
  const sbScroll = document.querySelector(".sb-scroll");

  function setStepTab(tabId, { scrollTop = true } = {}) {
    const idx = stepBtns.findIndex((b) => b.getAttribute("data-step-tab") === tabId);
    if (idx < 0) return;
    activeStep = tabId;
    stepBtns.forEach((b, i) => b.classList.toggle("active", i === idx));
    stepPages.forEach((p) => p.classList.toggle("active", p.id === tabId));
    if (stepSlider) {
      stepSlider.style.transform = `translateX(calc(${idx * 100}% + ${idx * 4}px))`;
    }
    if (scrollTop && sbScroll) {
      sbScroll.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  stepBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      setStepTab(btn.getAttribute("data-step-tab"));
    });
  });

  document.querySelectorAll("[data-goto-step]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setStepTab(btn.getAttribute("data-goto-step"));
    });
  });

  // 4. 顶部 4 模式按钮滑块同步
  const modeGroup = document.querySelector(".tb-mode-group");
  const modeSlider = document.getElementById("tbModeSlider");
  function syncModeSlider() {
    if (!modeGroup || !modeSlider) return;
    const activeBtn = modeGroup.querySelector(".tb-seg.active");
    if (!activeBtn) return;
    const left = activeBtn.offsetLeft - 4;
    const width = activeBtn.offsetWidth;
    modeSlider.style.width = `${width}px`;
    modeSlider.style.transform = `translateX(${left}px)`;
  }

  if (modeGroup) {
    const mo = new MutationObserver(() => requestAnimationFrame(syncModeSlider));
    modeGroup.querySelectorAll(".tb-seg").forEach((b) => {
      mo.observe(b, { attributes: true, attributeFilter: ["class"] });
    });
    window.addEventListener("resize", () => requestAnimationFrame(syncModeSlider));
    setTimeout(syncModeSlider, 60);
  }

  // 5. KPI 数字跳动 + 工作流完成态 + 地图底部上下文引导浮条
  const kpiIds = ["kpiTotalKm", "kpiLapKm", "kpiLaps", "kpiPts"];
  const lastKpiVal = {};
  const mapGuidePill = document.getElementById("mapGuidePill");
  const mgText = document.getElementById("mgText");
  const mgEmptyActions = document.getElementById("mgEmptyActions");
  const mgReadyActions = document.getElementById("mgReadyActions");
  const genBtn = document.getElementById("generateFit");
  const shapeTuneBar = document.getElementById("shapeTuneBar");

  function syncWorkflowState() {
    const pts = editor ? editor.getPoints() : [];
    const hasRoute = pts.length >= 2;

    // 步骤 ① 完成徽章
    const step1Btn = document.querySelector('.sb-step-btn[data-step-tab="stepRoute"]');
    if (step1Btn) {
      step1Btn.classList.toggle("done", hasRoute);
      const numEl = step1Btn.querySelector(".sb-step-num");
      if (numEl) numEl.textContent = hasRoute ? "✓" : "1";
    }

    // 主按钮准备就绪流光
    if (genBtn) genBtn.classList.toggle("cta-ready", hasRoute);

    // 地图底部引导条（形状对齐条显示时自动避让隐藏）
    const shapeBarVisible = shapeTuneBar && shapeTuneBar.style.display !== "none";
    if (mapGuidePill) {
      if (shapeBarVisible) {
        mapGuidePill.style.display = "none";
      } else {
        mapGuidePill.style.display = "flex";
        mapGuidePill.classList.toggle("ready", hasRoute);
        if (mgEmptyActions) mgEmptyActions.style.display = hasRoute ? "none" : "flex";
        if (mgReadyActions) mgReadyActions.style.display = hasRoute ? "flex" : "none";
        if (mgText) {
          if (!hasRoute) {
            mgText.textContent = "第 1 步：找到操场或路线起点";
          } else {
            const totalKm = document.getElementById("kpiTotalKm")?.textContent || "0.00";
            const lapText = document.getElementById("kpiLaps")?.textContent || "1";
            mgText.textContent = `路线就绪 · ${totalKm} km（${lapText} 圈）`;
          }
        }
      }
    }
  }

  // 监听 KPI 变化实现数字微弹跳 & 状态同步
  kpiIds.forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    lastKpiVal[id] = el.textContent;
    new MutationObserver(() => {
      const next = el.textContent;
      if (next !== lastKpiVal[id]) {
        lastKpiVal[id] = next;
        if (!dragging) {
          el.classList.remove("ft-kpi-pop");
          void el.offsetWidth;
          el.classList.add("ft-kpi-pop");
        }
        syncWorkflowState();
      }
    }).observe(el, { childList: true, characterData: true, subtree: true });
  });

  if (shapeTuneBar) {
    new MutationObserver(() => {
      if (shapeTuneBar.style.display !== "none") {
        shapeTuneBar.classList.remove("ft-bar-in");
        void shapeTuneBar.offsetWidth;
        shapeTuneBar.classList.add("ft-bar-in");
      }
      syncWorkflowState();
    }).observe(shapeTuneBar, { attributes: true, attributeFilter: ["style"] });
  }

  // 6. 弹层与模态窗弹性入场动画监听
  ["settingsPanel", "shapePanel", "savedPanel", "savePathPanel"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    new MutationObserver(() => {
      if (el.style.display && el.style.display !== "none") {
        el.classList.remove("ft-pop-in");
        void el.offsetWidth;
        el.classList.add("ft-pop-in");
      }
    }).observe(el, { attributes: true, attributeFilter: ["style"] });
  });

  const plModal = document.getElementById("phoneLocateModal");
  if (plModal) {
    new MutationObserver(() => {
      const visible = plModal.style.display && plModal.style.display !== "none";
      plModal.classList.toggle("ft-modal-open", Boolean(visible));
    }).observe(plModal, { attributes: true, attributeFilter: ["style"] });
  }

  // 7. 绑定快捷起手按钮（侧边栏 Step 1 + 地图底部引导浮条）
  const openStandardTrack = () => {
    const typeEl = document.getElementById("shapeType");
    if (typeEl) {
      typeEl.value = "track";
      typeEl.dispatchEvent(new Event("change"));
    }
    const applyBtn = document.getElementById("shapeApply");
    if (applyBtn) {
      applyBtn.click();
    } else {
      document.getElementById("shapeBtn")?.click();
    }
  };

  document.getElementById("qsTrackBtn")?.addEventListener("click", openStandardTrack);
  document.getElementById("mgTrackBtn")?.addEventListener("click", openStandardTrack);
  document.getElementById("mgLocateBtn")?.addEventListener("click", () => {
    document.getElementById("getLocationBtn")?.click();
  });
  document.getElementById("qsPickBtn")?.addEventListener("click", () => editor?.setMode("pick"));
  document.getElementById("qsDrawBtn")?.addEventListener("click", () => editor?.setMode("draw"));
  document.getElementById("qsCloseBtn")?.addEventListener("click", () => {
    document.getElementById("closeRouteBtn")?.click();
  });
  document.getElementById("qsReverseBtn")?.addEventListener("click", () => {
    document.getElementById("reverseRouteBtn")?.click();
  });
  document.getElementById("qsSaveRouteBtn")?.addEventListener("click", () => {
    document.getElementById("saveRouteBtn")?.click();
  });
  document.getElementById("mgNextParamsBtn")?.addEventListener("click", () => {
    setStepTab("stepParams");
  });
  document.getElementById("mgGenerateBtn")?.addEventListener("click", () => {
    document.getElementById("generateFit")?.click();
  });

  // 8. 侧边栏 Step 3 里的保存位置快捷摘要同步
  function syncSaveSummary() {
    const el = document.getElementById("saveSummaryText");
    if (!el) return;
    try {
      const raw = localStorage.getItem("fit_save_cfg_v1");
      const cfg = raw ? JSON.parse(raw) : {};
      const dir = (cfg && cfg.saveRoot) || "桌面\\跑步文件夹";
      const mode = cfg && cfg.saveMode === "zip" ? "打包 ZIP" : "文件夹分层";
      el.textContent = `📁 ${dir} · ${mode}`;
    } catch {
      el.textContent = "📁 桌面\\跑步文件夹 · 文件夹分层";
    }
  }
  document.getElementById("saveSummaryEditBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("saveCfgBtn")?.click();
  });
  document.getElementById("saveCfgOk")?.addEventListener("click", () => {
    setTimeout(syncSaveSummary, 40);
  });
  syncSaveSummary();

  // 9. 点击「预览曲线」自动切到第 3 步看图表；点击生成若没路线则轻抖并切回第 1 步
  document.getElementById("previewBtn")?.addEventListener("click", () => {
    const pts = editor ? editor.getPoints() : [];
    if (pts.length >= 2) {
      setStepTab("stepExport", { scrollTop: false });
      setTimeout(() => {
        document.querySelector(".preview-panel")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }, 120);
    } else {
      setStepTab("stepRoute");
    }
  });

  if (genBtn) {
    genBtn.addEventListener(
      "click",
      () => {
        const pts = editor ? editor.getPoints() : [];
        if (pts.length < 2) {
          genBtn.classList.remove("ft-shake");
          void genBtn.offsetWidth;
          genBtn.classList.add("ft-shake");
          setStepTab("stepRoute");
        }
      },
      true
    );
  }

  // 10. 侧边栏折叠时确保顶部滑块位置同步
  document.getElementById("collapseBtn")?.addEventListener("click", () => {
    setTimeout(() => {
      if (map) map.invalidateSize({ animate: false });
      syncModeSlider();
    }, 300);
  });
  document.getElementById("sidebarExpandTab")?.addEventListener("click", () => {
    setTimeout(() => {
      if (map) map.invalidateSize({ animate: false });
      syncModeSlider();
    }, 300);
  });

  document.getElementById("themeToggleBtn")?.addEventListener("click", () => {
    setTimeout(() => {
      const t = document.body.dataset.theme;
      showToast(t === "night" ? "已切换至夜间模式（方案 D 深色）" : "已切换至日间模式（方案 D 浅色）", "ok");
    }, 30);
  });

  setStepTab("stepRoute", { scrollTop: false });
  syncWorkflowState();

  return {
    notifyMessage(text, isError = false) {
      if (!text) return;
      // 跳过频繁加点刷屏（“已添加点数：xx”）
      if (/^已添加点数：/.test(text)) return;
      const kind = classifyToast(text, isError);
      showToast(text, kind);
    },
    setStepTab,
    syncWorkflowState,
    setGenerating(busy) {
      if (!genBtn) return;
      genBtn.classList.toggle("is-busy", Boolean(busy));
      genBtn.disabled = Boolean(busy);
    },
  };
}
