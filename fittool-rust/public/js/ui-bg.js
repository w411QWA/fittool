export function initUiBg(ctx) {
  const { updateMessage } = ctx;
  let uiBgDataUrl = null;
  let bgOffsetX = 0;
  let bgOffsetY = 0;
  let bgDragMode = false;
  let bgSaveTimer = null;

  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartOffX = 0;
  let dragStartOffY = 0;

  async function persistUiBg(dataUrl) {
    try {
      const str = String(dataUrl || "");
      await fetch("/api/ui-bg/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dataUrl: str.startsWith("data:image/") ? str : null,
          opacity: parseFloat(document.getElementById("baseImgOpacity")?.value) || 60,
          fit: document.getElementById("baseImgFit")?.value || "cover",
          offsetX: bgOffsetX,
          offsetY: bgOffsetY,
        }),
      });
    } catch {
      // ignore
    }
  }

  function persistSoon() {
    if (bgSaveTimer) clearTimeout(bgSaveTimer);
    bgSaveTimer = setTimeout(() => {
      persistUiBg(uiBgDataUrl && uiBgDataUrl.startsWith("data:image/") ? uiBgDataUrl : null);
    }, 400);
  }

  function applyUiBg() {
    const sidebar = document.querySelector(".sidebar");
    if (!sidebar) return;
    if (!uiBgDataUrl) {
      sidebar.style.setProperty("--ui-bg-url", "none");
      sidebar.style.setProperty("--ui-bg-opacity", "0");
      return;
    }
    const opacity = (parseFloat(document.getElementById("baseImgOpacity")?.value) || 60) / 100;
    const fit = document.getElementById("baseImgFit")?.value || "cover";
    sidebar.style.setProperty("--ui-bg-url", `url(${uiBgDataUrl})`);
    sidebar.style.setProperty("--ui-bg-opacity", String(opacity));
    sidebar.style.setProperty("--ui-bg-size", fit);
    sidebar.style.setProperty("--ui-bg-x", `${bgOffsetX}px`);
    sidebar.style.setProperty("--ui-bg-y", `${bgOffsetY}px`);
  }

  function compressImage(dataUrl) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          if (img.width <= 1600 && dataUrl.length < 1500000) {
            resolve(dataUrl);
            return;
          }
          const w = Math.min(img.width, 1600);
          const h = Math.round(img.height * (w / img.width));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const g = canvas.getContext("2d");
          g.fillStyle = "#ffffff";
          g.fillRect(0, 0, w, h);
          g.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/jpeg", 0.85));
        } catch {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  async function loadFromDisk() {
    try {
      const resp = await fetch("/api/ui-bg/info", { cache: "no-store" });
      const info = await resp.json();
      if (!info || !info.ok || !info.hasImage) return;
      uiBgDataUrl = `/api/ui-bg/image?v=${info.version || 0}`;
      bgOffsetX = Number(info.offsetX) || 0;
      bgOffsetY = Number(info.offsetY) || 0;
      const opEl = document.getElementById("baseImgOpacity");
      if (opEl) opEl.value = String(info.opacity || 60);
      const opVal = document.getElementById("baseImgOpacityVal");
      if (opVal) opVal.textContent = `${info.opacity || 60}%`;
      const fitEl = document.getElementById("baseImgFit");
      if (fitEl) fitEl.value = info.fit === "contain" ? "contain" : "cover";
      applyUiBg();
    } catch {
      // ignore
    }
  }

  function exitDragMode(silent = false) {
    if (!bgDragMode && !silent) return;
    bgDragMode = false;
    const layer = document.getElementById("uiBgLayer");
    if (layer) layer.style.display = "none";
    document.removeEventListener("mousemove", onDragMove);
    document.removeEventListener("mouseup", onDragUp);
    const btn = document.getElementById("baseImgDragBtn");
    if (btn) btn.textContent = "调整底图位置（按住拖动）";
    const doneBtn = document.getElementById("bgDragDoneBtn");
    if (doneBtn) doneBtn.style.display = "none";
    if (!silent) {
      updateMessage("底图位置已确定");
      persistSoon();
    }
  }

  function enterDragMode() {
    if (!uiBgDataUrl) {
      updateMessage("请先导入界面底图，再调整位置");
      return;
    }
    bgDragMode = true;
    const layer = document.getElementById("uiBgLayer");
    if (layer) layer.style.display = "block";
    document.removeEventListener("mousemove", onDragMove);
    document.removeEventListener("mouseup", onDragUp);
    const btn = document.getElementById("baseImgDragBtn");
    if (btn) btn.textContent = "调整底图位置（拖动中…）";
    const doneBtn = document.getElementById("bgDragDoneBtn");
    if (doneBtn) doneBtn.style.display = "block";
    updateMessage("拖动模式已开启：按住鼠标拖动移动底图，松手即确定位置");
  }

  function onDragMove(e) {
    if (!bgDragMode) return;
    bgOffsetX = dragStartOffX + (e.clientX - dragStartX);
    bgOffsetY = dragStartOffY + (e.clientY - dragStartY);
    const sidebar = document.querySelector(".sidebar");
    if (sidebar) {
      sidebar.style.setProperty("--ui-bg-x", `${bgOffsetX}px`);
      sidebar.style.setProperty("--ui-bg-y", `${bgOffsetY}px`);
    }
  }

  function onDragUp() {
    document.removeEventListener("mousemove", onDragMove);
    document.removeEventListener("mouseup", onDragUp);
    exitDragMode();
  }

  document.addEventListener("mousedown", (e) => {
    if (!bgDragMode) return;
    if (e.target && e.target.id === "bgDragDoneBtn") return;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragStartOffX = bgOffsetX;
    dragStartOffY = bgOffsetY;
    document.addEventListener("mousemove", onDragMove);
    document.addEventListener("mouseup", onDragUp);
    if (e.preventDefault) e.preventDefault();
  });

  const fileInput = document.getElementById("baseImgInput");
  if (fileInput) {
    fileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      updateMessage("正在处理图片…");
      const reader = new FileReader();
      reader.onload = async (ev) => {
        uiBgDataUrl = await compressImage(ev.target.result);
        bgOffsetX = 0;
        bgOffsetY = 0;
        applyUiBg();
        persistUiBg(uiBgDataUrl);
        updateMessage("界面底图已导入并保存（透明度/显示方式可在设置中调整）");
      };
      reader.onerror = () => {
        updateMessage("图片读取失败，请重试", true);
      };
      reader.readAsDataURL(file);
    });
  }

  const opInput = document.getElementById("baseImgOpacity");
  if (opInput) {
    opInput.addEventListener("input", (e) => {
      const val = document.getElementById("baseImgOpacityVal");
      if (val) val.textContent = `${e.target.value}%`;
      applyUiBg();
      persistSoon();
    });
  }

  const fitSelect = document.getElementById("baseImgFit");
  if (fitSelect) {
    fitSelect.addEventListener("change", () => {
      applyUiBg();
      persistSoon();
    });
  }

  const removeBtn = document.getElementById("baseImgRemove");
  if (removeBtn) {
    removeBtn.addEventListener("click", () => {
      uiBgDataUrl = null;
      bgOffsetX = 0;
      bgOffsetY = 0;
      exitDragMode(true);
      applyUiBg();
      fetch("/api/ui-bg/clear", { method: "POST" }).catch(() => {});
      if (fileInput) fileInput.value = "";
      updateMessage("界面底图已移除");
    });
  }

  const dragBtn = document.getElementById("baseImgDragBtn");
  if (dragBtn) {
    dragBtn.addEventListener("click", () => (bgDragMode ? exitDragMode() : enterDragMode()));
  }
  const doneBtn = document.getElementById("bgDragDoneBtn");
  if (doneBtn) doneBtn.addEventListener("click", () => exitDragMode());

  setTimeout(loadFromDisk, 200);
}
