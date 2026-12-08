import { app, BrowserWindow, Menu, Tray, nativeImage, session, shell } from "electron";
import fs from "fs";
import net from "net";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      focusWindow(mainWindow);
    } else {
      showAllWindows();
    }
  });
}

const DEFAULT_PORT = 3000;
let mainWindow = null;
let serverPort = DEFAULT_PORT;
let tray = null;
let forceQuitting = false;
const secondaryWindows = new Map();

function resolveAppIconPath() {
  for (const rel of ["public/icon.ico", "build/icon.ico", "public/icon.png"]) {
    const p = path.join(__dirname, rel);
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function getSecondaryWindowSpec(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl, `http://127.0.0.1:${serverPort}`);
  } catch {
    return { external: true };
  }
  const isLocalHost = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  const samePort = !u.port || Number(u.port) === Number(serverPort);
  if (!isLocalHost || !samePort) {
    return { external: true };
  }
  const pathname = (u.pathname || "/").replace(/\/+$/, "").toLowerCase() || "/";
  if (pathname === "/" || pathname === "/index.html") {
    return { isMain: true, url: u.toString() };
  }
  if (pathname === "/keep-upload.html") {
    return { key: "keep-upload", title: "Keep 上传工具 · FitTool", width: 1080, height: 740, minWidth: 820, minHeight: 580, url: u.toString() };
  }
  if (pathname === "/codoon-upload.html") {
    return { key: "codoon-upload", title: "咕咚上传工具 · FitTool", width: 1080, height: 740, minWidth: 820, minHeight: 580, url: u.toString() };
  }
  if (pathname === "/draw") {
    return { key: "draw", title: "FitTool 手机画线预览", width: 440, height: 840, minWidth: 375, minHeight: 640, url: u.toString() };
  }
  if (pathname === "/m.html") {
    return { key: "mobile-keep", title: "Keep 移动工具 · FitTool", width: 440, height: 840, minWidth: 375, minHeight: 640, url: u.toString() };
  }
  if (pathname === "/phone-locate.html") {
    return { key: "phone-locate", title: "手机定位协同 · FitTool", width: 440, height: 760, minWidth: 360, minHeight: 560, url: u.toString() };
  }
  return { key: pathname, title: "FitTool", width: 1020, height: 720, minWidth: 720, minHeight: 520, url: u.toString() };
}

function focusWindow(win) {
  if (!win || win.isDestroyed()) return;
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } catch {
    // ignore
  }
}

function attachWindowOpenGuard(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOrFocusSecondaryWindow(url);
    return { action: "deny" };
  });
}

function openOrFocusSecondaryWindow(rawUrl) {
  const spec = getSecondaryWindowSpec(rawUrl);
  if (spec.external) {
    if (/^https?:\/\//i.test(rawUrl)) {
      shell.openExternal(rawUrl).catch(() => {});
    }
    return;
  }
  if (spec.isMain) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      focusWindow(mainWindow);
    } else {
      createWindow();
    }
    return;
  }
  const existing = secondaryWindows.get(spec.key);
  if (existing && !existing.isDestroyed()) {
    focusWindow(existing);
    try {
      const curU = new URL(existing.webContents.getURL() || spec.url);
      const nextU = new URL(spec.url);
      if (nextU.search && curU.search !== nextU.search) {
        existing.loadURL(spec.url);
      }
    } catch {
      // ignore
    }
    return;
  }
  const child = new BrowserWindow({
    width: spec.width,
    height: spec.height,
    minWidth: spec.minWidth,
    minHeight: spec.minHeight,
    title: spec.title,
    icon: resolveAppIconPath(),
    backgroundColor: "#f1f5f9",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  secondaryWindows.set(spec.key, child);
  attachWindowOpenGuard(child);
  child.loadURL(spec.url);
  child.on("closed", () => {
    if (secondaryWindows.get(spec.key) === child) {
      secondaryWindows.delete(spec.key);
    }
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible() && !hasUploadWindowOpen()) {
      focusWindow(mainWindow);
    }
  });
}

function hasUploadWindowOpen() {
  return BrowserWindow.getAllWindows().some((w) => {
    try {
      const u = w.webContents.getURL() || "";
      return /keep-upload|codoon-upload/i.test(u);
    } catch {
      return false;
    }
  });
}

function showAllWindows() {
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    } catch {
      // ignore
    }
  }
}

function ensureTray() {
  if (tray) return;
  try {
    let img = nativeImage.createEmpty();
    for (const rel of ["public/icon.ico", "build/icon.ico", "public/icon.png"]) {
      const p = path.join(__dirname, rel);
      if (fs.existsSync(p)) {
        const loaded = nativeImage.createFromPath(p);
        if (!loaded.isEmpty()) {
          img = loaded;
          break;
        }
      }
    }
    tray = new Tray(img);
    tray.setToolTip("FitTool：上传工具仍在后台运行");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "显示 FitTool", click: () => showAllWindows() },
        {
          label: "彻底退出 FitTool",
          click: () => {
            forceQuitting = true;
            if (tray) {
              tray.destroy();
              tray = null;
            }
            app.exit(0);
          },
        },
      ])
    );
    tray.on("double-click", () => showAllWindows());
  } catch (err) {
    console.error("[FitTool] 创建系统托盘失败:", err);
  }
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once("error", () => resolve(false));
    tester.once("listening", () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, "0.0.0.0");
  });
}

async function getFreePort() {
  for (let p = 3100; p < 3200; p++) {
    if (await isPortFree(p)) return p;
  }
  return DEFAULT_PORT;
}

function ensureConfigFile() {
  try {
    const userDataDir = app.getPath("userData");
    fs.mkdirSync(userDataDir, { recursive: true });
    const dst = path.join(userDataDir, "config.json");
    if (!fs.existsSync(dst)) {
      const src = path.join(__dirname, "config.json");
      if (fs.existsSync(src)) {
        fs.writeFileSync(dst, fs.readFileSync(src));
      }
    }
  } catch (err) {
    console.error("[FitTool] 初始化配置文件失败:", err);
  }
}

async function startServer() {
  process.env.FIT_DATA_DIR = app.getPath("userData");
  if (!(await isPortFree(DEFAULT_PORT))) {
    serverPort = await getFreePort();
  }
  process.env.PORT = String(serverPort);
  await import("./server.js");
  console.log(`[FitTool] 桌面端本地服务已启动: http://127.0.0.1:${serverPort}`);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1000,
    minHeight: 640,
    title: "Fit Tool",
    icon: resolveAppIconPath(),
    backgroundColor: "#f1f5f9",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  attachWindowOpenGuard(mainWindow);
  mainWindow.loadURL(`http://127.0.0.1:${serverPort}`);
  mainWindow.on("close", (ev) => {
    if (forceQuitting) return;
    if (hasUploadWindowOpen()) {
      ev.preventDefault();
      ensureTray();
      mainWindow.hide();
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    if (permission === "geolocation") return callback(true);
    return callback(false);
  });

  ensureConfigFile();
  await startServer();

  session.defaultSession.on("will-download", (_event, item) => {
    const fileName = item.getFilename();
    const savePath = path.join(app.getPath("downloads"), fileName);
    item.setSavePath(savePath);
    item.once("done", (_e, state) => {
      if (state === "completed" && mainWindow) {
        mainWindow.webContents.send("download-done", { fileName, path: savePath });
      }
    });
  });

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", (ev) => {
  if (!forceQuitting && tray && hasUploadWindowOpen()) {
    ev.preventDefault();
    return;
  }
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  forceQuitting = true;
  if (tray) {
    tray.destroy();
    tray = null;
  }
});
