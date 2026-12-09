# FitTool 项目开发交接文档（HANDOFF）

> **交接对象**：MiniMax M4 / 新接手开发者（支持 Windows 与 macOS Apple Silicon M4 环境）  
> **GitHub 仓库**：`https://github.com/w411QWA/fittool`（Private 私有仓库，默认分支 `main`）  
> **当前版本**：`v3.20.80`（已完整吸收新版 v4.0.1 核心能力，100% 本地无卡密/无授权锁）  
> **文档日期**：2026-12-09

---

## 1. 项目概览与四大交付形态

FitTool 是一套完全离线/本地运行的跑步轨迹绘制、运动文件生成与第三方平台上传工具，当前单一仓库（Monorepo）同时产出 4 种形态：

| 形态 | 源码目录 | 产物路径（`.gitignore` 已排除） | 说明 |
| :--- | :--- | :--- | :--- |
| **Windows 桌面端（便携/安装）** | `fittool-rewrite/` | `fittool-rewrite/dist/FitTool-3.20.80-{Portable,Setup}.exe` | Electron 30 + 内置 Express 服务 |
| **局域网手机 PWA** | `fittool-rewrite/public/{draw,m,codoon-upload}.html` | 桌面端启动后访问 `http://<局域网IP>:3000/draw` | 桌面端扫码直连，支持 iPhone 添加主屏幕 |
| **Android 独立离线 App** | `fittool-mobile/` | `fittool-mobile/dist/FitTool-3.20.80-Android.apk` | Capacitor 6，内嵌浏览器端 FIT 引擎，无需电脑 |
| **iOS 独立离线 App** | `fittool-mobile/ios/` | `fittool-mobile/dist/FitTool-3.20.80-iOS.ipa` | Capacitor 6，未签名 IPA（GitHub Actions macOS 或本机 Xcode 构建） |

### 核心产品原则（交接后务必保持）
1. **零授权锁 / 零云端校验**：不得引入卡密、激活码或远程鉴权拦截。
2. **单源核心算法**：FIT 仿真、编码、Keep/咕咚协议全部写在 `fittool-rewrite/src/`，移动端通过 `fittool-mobile/scripts/build-web.mjs`（esbuild + Node shims）直接打包复用，避免双端逻辑分叉。
3. **统一视觉语言**：全端（主界面、Keep 上传、咕咚上传、移动端、PWA）统一采用 **方案 D（Soft Glyph：2px 圆角线性 SVG 图标 + 磨砂留白日间 / 深邃石墨夜间）**。

---

## 2. 目录结构与核心文件地图

```text
.
├── .github/workflows/build-ios-ipa.yml   # GitHub Actions macOS 自动打包未签名 iOS IPA
├── .gitignore                            # 统一排除 node_modules、dist、安装包、keystore、Pods
├── HANDOFF.md                            # 本文档
├── README.md
├── fittool-rewrite/                      # 【桌面端 + 后端引擎 + PWA】
│   ├── electron-main.mjs                 # Electron 入口：本地端口分配、托盘保护、二级窗口防多开守卫
│   ├── server.js                         # Express 服务入口（默认 0.0.0.0:3000，自动避让占用端口）
│   ├── config.json                       # 默认校区快捷坐标配置
│   ├── package.json                      # electron-builder 打包配置（Portable + NSIS）
│   ├── build/icon.ico                    # Windows 应用图标
│   ├── src/
│   │   ├── config.js                     # 版本号 APP_VERSION、数据目录 FIT_DATA_DIR
│   │   ├── fit/
│   │   │   ├── simulator.js              # 跑步轨迹物理仿真（配速/心率/身高步频/爬升/功率/动力学/开关）
│   │   │   ├── encoder.js                # FIT / TCX / GPX 编码器（依赖 @garmin/fitsdk）
│   │   │   └── archive.js                # 自动落盘、自定义保存目录 + UTF-8 ZIP 归档（FitTool-导出.zip）
│   │   ├── integrations/
│   │   │   ├── keep.js                   # Keep 登录/拉取/转换/上传/FIT 解码转 Keep Activity
│   │   │   └── codoon.js                 # 咕咚登录/上传协议
│   │   ├── routes/                       # Express 路由（fit / keep / codoon / map / phone-locate / ui-bg）
│   │   └── utils/                        # geo（GCJ-02/WGS-84）、zip（纯 JS UTF-8 ZIP）、qrcode、cert
│   └── public/
│       ├── index.html                    # 桌面主界面（三步侧边栏 + 悬浮工具栏 + 方案 D SVG 图标）
│       ├── style.css                     # 桌面基础布局样式
│       ├── ft-motion.css                 # 桌面动效、三步流程、Toast、SVG 图标类、缩放控件左下角定位
│       ├── theme-soft-day.css            # 方案 D 日间主题（默认）
│       ├── theme-soft-night.css          # 方案 D 夜间主题
│       ├── theme-lingdong.css            # 保留的科幻暗色备选主题
│       ├── keep-upload.html              # 桌面 Keep 上传工具（方案 D + 日/夜实时同步）
│       ├── codoon-upload.html            # 咕咚上传工具（由 fittool-mobile 同步，桌面宽屏自动隐藏底栏）
│       ├── draw.html                     # 局域网手机 PWA 画线页（由 fittool-mobile/src/pages/index.html 同步）
│       ├── m.html                        # 局域网手机 PWA Keep 页（由 fittool-mobile/src/pages/m.html 同步）
│       ├── phone-locate.html             # 手机扫码协助桌面端定位页
│       └── js/
│           ├── app.js                    # 桌面入口 + window.openSubToolWindow 防多开通道
│           ├── basemap.js                # 底图切换 + 日/夜/灵动主题管理 + storage 跨窗口联动
│           ├── map-editor.js             # 地图绘制/编辑/平滑/中心拖动柄/收藏路线（inertia: false）
│           ├── shapes.js                 # 400m 标准跑道/圆形/椭圆生成与旋转
│           ├── generator.js              # 参数收集、预览图表、批量生成、结果浮卡
│           ├── location.js               # 本机定位/Windows 定位/手机扫码定位/PWA 二维码
│           ├── motion.js                 # 三步侧边栏、滑动模式指示条、引导浮条、Toast、拖拽降动效保护
│           ├── geo.js                    # 前端 GCJ-02 ↔ WGS-84 与距离计算
│           └── ui-bg.js                  # 自定义背景图管理
└── fittool-mobile/                       # 【Android / iOS 独立 App】
    ├── capacitor.config.json             # Capacitor 6 配置（appId: com.fittool.mobile, webDir: www）
    ├── scripts/
    │   ├── build-web.mjs                 # esbuild 打包 fittool-rewrite/src -> www/js/mobile-runtime.js，并复制页面到 www/
    │   └── build-apk.mjs                 # 调用 Gradle assembleRelease 并复制 APK 到 dist/
    ├── src/
    │   ├── mobile-runtime.js             # 拦截 fetch('/api/...') 在手机端本地执行生成/上传/瓦片代理
    │   ├── shims/                        # 浏览器/WebView 侧的 buffer/crypto/fs/url/zlib 垫片
    │   └── pages/                        # 移动端源页面（修改移动端页面请改这里！）
    │       ├── index.html                # 画路线主页（方案 D + 日/夜切换）
    │       ├── m.html                    # Keep 上传页（方案 D + 日/夜切换）
    │       └── codoon-upload.html        # 咕咚上传页（方案 D + 日/夜切换）
    ├── www/                              # build-web.mjs 输出目录（提交到 git，供 CI 兜底）
    ├── android/                          # Capacitor Android 工程（含 FitToolNativePlugin.java）
    └── ios/                              # Capacitor iOS 工程（含 fttile:// 瓦片协议）
```

---

## 3. 已完成的核心功能与架构细节（切勿破坏）

### 3.1 FIT 运动模拟与导出引擎（`fittool-rewrite/src/fit/`）
- **5 项精细数据开关**：`optHr`（心率）、`optAscent`（爬升高度）、`optPower`（功率）、`optDynamics`（触地时间/垂直振幅）、`optRandomStart`（闭合环随机起终点，非闭合开放路线自动保护不乱切起点）。
- **身高关联步频/步幅**：支持可选 `heightCm`（120–220 cm），不填按默认算法自动推算。
- **精细参数规则**：
  - 圈数支持 `0.1` 精度（如 `2.5`、`3.2` 圈）。
  - 目标里程与目标爬升采用 `+` **只向上浮动**（绝不低于设定目标，避免标 2 km 跑出 1.98 km）。
  - 操场/留空场景默认 **0 爬升**，避免操场平路出现异常爬升数据。
- **落盘与归档**：支持自定义保存目录 `saveRoot`，同时自动追加写入 UTF-8 编码 ZIP 归档（`FitTool-导出.zip`），支持中文文件名不乱码。

### 3.2 Keep / 咕咚上传增强
- **Keep 实时上传进度**：后端维护上传任务进度并暴露 `GET /api/keep/upload_progress`，前端进度条真实反映进度。
- **上传后回查与补传**：上传后等待约 2 秒自动回查 Keep 账号记录，未查到的记录自动原样重导一遍；仍未确认的显示「补传未确认」按钮支持手动补传。
- **安全与体验**：JWT 过期自动解析提示；支持一键「清除 Token 和日志」；记录转换模板按账号隔离，防止跨客户串单。

### 3.3 地图与坐标系规范（高危区域！）
- **高德卫星默认去白线**：高德卫星叠加层默认使用 `style=8&ltype=4`（仅保留中文地名注记，去除错位的路网白线）。如需含路网线，桌面端底图下拉中单独保留了 `amap-image-road`（`style=8`）。
- **坐标系铁律**：
  - 高德底图（`gaode-sat` / `gaode` / 含 `autonavi.com` 的自定义源）均为 **GCJ-02**；天地图（`tianditu` / `tianditu-vec`）及导出给 Keep/咕咚的 FIT 文件必须为 **WGS-84**。
  - 收藏路线恢复（`applySavedRoute`）、切换底图（`switchBase`）与持久化（`persistRoute`）都附带 `coord: "gcj02" | "wgs84"` 标记，修改时切勿弄反 `wgs84ToGcj02` 与 `gcj02ToWgs84` 的方向。
- **拖拽手感**：Leaflet 初始化强制 `inertia: false, inertiaDeceleration: 0`，避免拖图惯性滑过操场。

### 3.4 UI 体系、方案 D 图标与跨窗口日/夜间联动
- **图标规范**：全站按钮与导航统一采用 2px 圆角线性内联 SVG（桌面 `.ft-ic`，移动 `.m-ic`），禁止混入旧版 Emoji。
- **主题键与联动规则**：
  - 桌面主界面与 `keep-upload.html` 读写 `localStorage["fit_tool_theme"]`（取值：`"day"` 默认 / `"night"` / `"lingdong"`，旧值 `"zhongjian"` / `"simple"` 自动映射为 `"day"`）。
  - 移动端与 PWA（`index.html` / `draw.html` / `m.html` / `codoon-upload.html`）读写 `localStorage["ft_mobile_theme_v1"]`（取值：`"day"` / `"night"`）。
  - 桌面端切换主题时会**同时写入两个 key**，且所有主窗口与上传子窗口均监听 `window.addEventListener("storage", ...)` —— 在任意一个窗口切换日/夜间模式，其他已打开的二级窗口会**实时同步变色**。
- **地图控件防遮挡**：桌面端缩放控件 `#map .leaflet-top.leaflet-left` 在 `ft-motion.css` 中固定到地图左下角（`bottom: 22px; left: 16px`），避免与顶部悬浮工具栏重叠。

### 3.5 Electron 二级窗口防多开与托盘守卫（`fittool-rewrite/electron-main.mjs`）
- **应用单例**：`app.requestSingleInstanceLock()` + `app.on("second-instance", ...)`，重复双击 `.exe` 只聚焦已有主窗口。
- **二级窗口单例**：`secondaryWindows = new Map()` + `attachWindowOpenGuard(win)` 接管主窗口及所有二级窗口的 `setWindowOpenHandler`：
  - 按归一化路由去重：`keep-upload`、`codoon-upload`、`draw`、`mobile-keep`、`phone-locate`。
  - 再次点击打开同一工具时，自动还原最小化、置顶并聚焦已有窗口（若带新 query 如 `?autoload=1` 则在原窗口刷新），**绝不同时打开多个相同窗口**。
  - 外部 `http(s)` 链接自动交由系统默认浏览器打开（`shell.openExternal`）。
- **网页端防多开**：`public/js/app.js` 暴露 `window.openSubToolWindow(url)`，按固定窗口名缓存 `WindowProxy`，在普通浏览器中也复用同一标签页。
- **托盘保护**：若 Keep / 咕咚上传窗口仍在运行，点主窗口关闭按钮会最小化到系统托盘而不中断上传；当所有上传窗口关闭后，会自动恢复隐藏的主窗口防止进程滞留后台。

---

## 4. 后端 HTTP API 速查表（`fittool-rewrite/src/routes/`）

| 模块 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| **页面/版本** | `GET /`, `GET /draw`, `GET /api/app-version` | 桌面主页、PWA 画线页、版本号 |
| **FIT 引擎** | `POST /api/preview`, `POST /api/generate-fit` | 预览配速/心率曲线、生成并保存 FIT/TCX/GPX |
| **Keep 集成** | `POST /api/keep/login_pwd`, `send_sms`, `login_sms` | Keep 密码/验证码登录 |
| | `POST /api/keep/get_records`, `batch_convert`, `delete_records` | 拉取导入记录、改写原生、删除原导入记录 |
| | `POST /api/keep/save_template`, `upload_template_to_client` | 按账号隔离保存与分发模板 |
| | `POST /api/keep/upload_fit`, `GET /api/keep/upload_progress` | FIT/ZIP 上传、实时进度与 2 秒回查重导 |
| **咕咚集成** | `POST /api/codoon/login`, `POST /api/codoon/upload` | 咕咚登录与多格式运动文件上传 |
| **地图/定位** | `GET /api/tile-proxy`, `GET /api/tile`, `GET /api/geocode` | 天地图/高德瓦片代理、地理编码搜索 |
| | `GET /api/locate-windows`, `POST /api/locate-windows/open-settings`, `GET /api/locate-ip` | Windows 定位与 IP 定位兜底 |
| **手机协同** | `GET /p`, `GET /api/ios-pwa/qr`, `POST /api/phone-locate/{session,ping,report}`, `GET /api/phone-locate/{https-info,qr,session/:sid}` | 手机扫码定位与局域网 PWA 二维码 |
| **背景图** | `GET /api/ui-bg/{info,image}`, `POST /api/ui-bg/{save,clear}` | 自定义界面背景图 |

> **移动端说明**：`fittool-mobile/src/mobile-runtime.js` 在 WebView 中拦截上述 `/api/...` 的 `fetch` 请求并在本地执行；iOS 端瓦片走自定义原生协议 `fttile://`（通过 `window.FitToolMobile.platform === "ios"` 自动切换）。

---

## 5. 双端同步规则与高频踩坑清单（必读！）

### 坑 1：移动端页面修改后，必须同步回桌面端 PWA！
以下 3 个页面以 **`fittool-mobile/src/pages/` 为唯一源头**，改动后必须同步到 `fittool-rewrite/public/`：
- `fittool-mobile/src/pages/index.html` → `fittool-rewrite/public/draw.html`
- `fittool-mobile/src/pages/m.html` → `fittool-rewrite/public/m.html`
- `fittool-mobile/src/pages/codoon-upload.html` → `fittool-rewrite/public/codoon-upload.html`

同步时必须完成 3 处替换（不可直接覆盖）：
1. 将 `<script src="/js/mobile-runtime.js"></script>` 替换为 PWA 轻量垫片 `window.FitToolMobile`（提供 `isNative: false, platform: 'web'` 及 `localStorage['ft_recent_generated_fits_v1']` 读写）。
2. 将 `href="/index.html"` 替换为 `href="/draw"`。
3. 将 `location.href = '/index.html'` 替换为 `location.href = '/draw'`。

### 坑 2：修改 `fittool-rewrite/src/` 后必须重新编译移动端 `www/`
- 改动 FIT 生成器、Keep 或咕咚协议后，必须在 `fittool-mobile/` 下执行 `npm run build:web` 重新生成 `fittool-mobile/www/js/mobile-runtime.js`。
- GitHub Actions 工作流（`.github/workflows/build-ios-ipa.yml`）已配置自动在 CI 中先安装 `../fittool-rewrite` 生产依赖再运行 `npm run build:web`，但本地打包 APK 前仍需跑 `npm run apk`（内含 `build:web` + `cap sync android`）。

### 坑 3：Android 发布签名 Keystore 不在 Git 中
- `fittool-mobile/android/fittool-release.jks` 出于安全已被 `.gitignore` 忽略，新机器（如 Mac mini M4 或新 Windows）首次打包 Android Release APK 前，需按 `android/app/build.gradle` 的约定生成 keystore：
  ```bash
  keytool -genkeypair -v \
    -keystore fittool-mobile/android/fittool-release.jks \
    -storepass fittool_android_key \
    -keypass fittool_android_key \
    -alias fittool \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=FitTool, OU=Dev, O=FitTool, L=Wuhan, ST=Hubei, C=CN"
  ```

### 坑 4：Keep `fitToActivity` 对空指标的兼容性
- 当用户关闭心率/爬升/功率/动力学全部开关时，FIT 文件中部分记录字段为 `undefined`，改动 `src/fit/encoder.js` 或 `src/integrations/keep.js` 后务必验证「全开关关闭 + 0.1 圈」仍能被 `fitToActivity` 正常解码转换。

### 坑 5：关键 `localStorage` Key 清单（勿随意更名）
| Key | 作用域 | 用途 |
| :--- | :--- | :--- |
| `fit_tool_theme` | 桌面端 & 上传子窗 | `"day"` / `"night"` / `"lingdong"` |
| `ft_mobile_theme_v1` | 移动端 & PWA 全页 | `"day"` / `"night"` |
| `ft_mobile_basemap_v1` | 移动端 & PWA | 默认 `"gaode-sat"` |
| `fit_draw_last_route_v1` | 移动端 & PWA | 最近路线（含 `coord` 坐标系标识） |
| `fit_draw_saved_routes_v1` | 移动端 & PWA | 收藏路线列表 |
| `ft_recent_generated_fits_v1` | 移动端 & PWA | 最近 3 份生成的 FIT（供一键导入 Keep/咕咚） |
| `kp_token_v1` / `codoon_access_token` / `codoon_user_id` | 上传工具 | 本地登录态缓存 |

---

## 6. 开发与全平台构建指南（Windows + macOS Apple Silicon M4）

### 6.1 拉取代码与安装依赖
```bash
git clone https://github.com/w411QWA/fittool.git
cd fittool

# 1. 桌面端与后端依赖（Node.js 20+）
cd fittool-rewrite && npm install

# 2. 移动端依赖
cd ../fittool-mobile && npm install
```

### 6.2 本地调试运行
```bash
# 仅启动本地后端 + 网页端（浏览器访问 http://127.0.0.1:3000）
cd fittool-rewrite
npm start

# 启动 Electron 桌面端窗口
npm run electron
```

### 6.3 打包 Windows 安装包（便携版 + NSIS 安装版）
```bash
cd fittool-rewrite
npm run dist
# 输出：
#   fittool-rewrite/dist/FitTool-3.20.80-Portable.exe
#   fittool-rewrite/dist/FitTool-3.20.80-Setup.exe
```

### 6.4 打包 Android 独立 APK（需 JDK 17 + Android SDK）
```bash
# macOS 示例环境变量（按本机实际路径调整）
export JAVA_HOME=$(/usr/libexec/java_home -v 17)
export ANDROID_HOME=$HOME/Library/Android/sdk

cd fittool-mobile
npm run apk
# 输出：fittool-mobile/dist/FitTool-3.20.80-Android.apk

# 验证 v1 + v2 签名：
$ANDROID_HOME/build-tools/34.0.0/apksigner verify --verbose dist/FitTool-3.20.80-Android.apk
```

### 6.5 打包 iOS 独立 IPA
- **方式 A：在 Mac mini M4 本机直接用 Xcode 构建（推荐，无需等待云端）**
  ```bash
  cd fittool-mobile
  npm run build:web
  npx cap sync ios
  cd ios/App
  pod install
  # 方式 1：命令行打未签名 IPA（用于自签/巨魔/AltStore/Sideloadly）
  xcodebuild -workspace App.xcworkspace -scheme App -configuration Release -sdk iphoneos \
    -archivePath "$PWD/build/FitTool.xcarchive" \
    CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
    MARKETING_VERSION=3.20.80 CURRENT_PROJECT_VERSION=32080 archive
  mkdir -p build/Payload && cp -R build/FitTool.xcarchive/Products/Applications/App.app build/Payload/
  (cd build && zip -qry ../../../dist/FitTool-3.20.80-iOS.ipa Payload)
  # 方式 2：直接 `open App.xcworkspace` 用 Xcode 连接真机签名安装
  ```
- **方式 B：GitHub Actions 云端自动打包**
  - 推送修改到 `main` 分支（触发路径：`fittool-mobile/**`、`fittool-rewrite/src/**`、`.github/workflows/build-ios-ipa.yml`），或在 GitHub Actions 手动运行 `Build iOS IPA (Unsigned)`，完成后下载 Artifact `FitTool-3.20.80-iOS-IPA`。

---

## 7. 交付前必跑验证清单

每次修改代码并重新打包前，建议至少验证以下 5 项：
1. **JS 语法检查**：对 `fittool-rewrite/server.js`、`electron-main.mjs`、`src/**/*.js`、`public/js/*.js` 执行 `node --check`，并用 `new Function()` 校验所有 HTML 内联 `<script>`。
2. **双端页面同步**：确认 `draw.html` / `m.html` / `codoon-upload.html` 已同步且不含残留 `/index.html` 断链。
3. **日/夜间跨窗口联动**：在桌面主界面切换日/夜时，已打开的 Keep / 咕咚窗口同步切换；重复点击 Keep / 咕咚按钮仅聚焦已有窗口，不弹出第二个。
4. **FIT 生成核心回归**：验证全开关 ON、全开关 OFF、0.1 圈、闭合环随机起点、开放路线起点不变、自定义目录 + ZIP 中文归档。
5. **产物包内抽检**：确认 APK 通过 `apksigner verify`，APK/IPA 包内 `public/index.html`、`m.html`、`codoon-upload.html` 为最新版本。

---

## 8. 遗留事项与后续建议

1. **清理旧 GitHub 仓库**：旧手机版单独仓库 `w411QWA/fittool-mobile` 已废弃（新仓库 `w411QWA/fittool` 已包含完整源码并验证 CI 绿色通过），请在 GitHub 网页端 Settings → Danger Zone 中删除旧库。
2. **新增自动化同步脚本（可选优化）**：目前从 `fittool-mobile/src/pages/` 同步到 `fittool-rewrite/public/` 可在根目录新增一条 `npm run sync:pwa` 脚本固化，减少人工遗漏。
3. **新增 macOS 桌面端打包（可选）**：如果直接在 Mac mini M4 上使用，可在 `fittool-rewrite/package.json` 的 `build` 字段补充 `mac` 配置（`dmg` / `zip`，`arch: ["arm64", "x64"]`），即可直接产出原生 Apple Silicon `.dmg` 安装包。
