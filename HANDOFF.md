# 迹步 · PaceLab（原 FitTool）项目开发交接文档（HANDOFF）

> **交接对象**：新接手开发者（支持 Windows 与 macOS Apple Silicon 环境）  
> **GitHub 仓库**：`https://github.com/w411QWA/fittool`（Private 私有仓库，默认分支 `main`）  
> **当前版本**：`v3.20.80`（已全面切换为 **Rust** 主架构，100% 本地无卡密/无授权锁）  
> **更新日期**：2026-12-14

---

## 1. 项目概览与四大交付形态

FitTool（现名 **迹步 · PaceLab**）是一套完全离线/本地运行的跑步轨迹绘制、运动文件生成与第三方平台上传工具。软件已全面切换至 **Rust** 主架构，原 Node.js / Electron 版本仅保留纯源码压缩包 `backup/fittool-node-electron-v3.20.80-source-backup.zip` 作为历史备份。

| 形态 | 源码目录 | 产物路径（`.gitignore` 已排除） | 说明 |
| :--- | :--- | :--- | :--- |
| **Windows 原生桌面端（单文件便携）** | `fittool-rust/crates/fittool-desktop` | `fittool-rust/dist/PaceLab-3.20.80-Rust-Portable.exe` | Rust `tao` + `wry`（WebView2）+ 内嵌 Axum 服务（约 8 MB） |
| **独立本地服务端 & 局域网 PWA** | `fittool-rust/crates/fittool-server` + `fittool-rust/public/` | `fittool-rust/dist/PaceLab-3.20.80-Rust-Server.exe` | Rust Axum + `rust-embed`，启动后手机扫码直连 `http://<局域网IP>:3000/draw` |
| **Android 独立离线 App** | `fittool-mobile/` + `fittool-rust/crates/fittool-wasm` | `fittool-mobile/dist/PaceLab-3.20.80-Android.apk` | Capacitor 6 + Rust WASM 核心，无需电脑独立离线运行 |
| **iOS 独立离线 App** | `fittool-mobile/ios/` + `fittool-rust/crates/fittool-wasm` | `fittool-mobile/dist/PaceLab-3.20.80-iOS.ipa` | Capacitor 6 + Rust WASM，未签名 IPA（GitHub Actions macOS 或本机 Xcode 构建） |

### 核心产品原则（交接后务必保持）
1. **零授权锁 / 零云端校验**：不得引入卡密、激活码或远程鉴权拦截。
2. **Rust 单源核心算法**：FIT 仿真、FIT 二进制编解码、Keep/咕咚协议与 UTF-8 ZIP 全部统一维护在 `fittool-rust/crates/fittool-core/`；桌面/服务端直接链接 `fittool-core`，移动端通过 `fittool-wasm` 编译为 `wasm32-unknown-unknown` 复用，杜绝双端逻辑分叉。
3. **统一视觉语言**：全端（主界面、Keep 上传、咕咚上传、移动端、PWA）统一采用 **方案 D（Soft Glyph：2px 圆角线性 SVG 图标 + 磨砂留白日间 / 深邃石墨夜间）**。

---

## 2. 目录结构与核心文件地图

```text
.
├── .github/workflows/
│   ├── build-windows-rust.yml            # GitHub Actions 自动构建 Windows Rust 桌面端与服务端
│   └── build-ios-ipa.yml                 # GitHub Actions macOS 自动构建 Rust WASM + 未签名 iOS IPA
├── .gitignore                            # 排除 target/、node_modules/、dist/、安装包、keystore、Pods、*.WebView2/
├── HANDOFF.md                            # 本文档
├── IOS_INSTALL.md                        # iOS 安装教程
├── README.md                             # 仓库总览与构建命令
├── scripts/
│   ├── build-rust.mjs                    # 一键同步页面并构建 Rust 桌面端 / 服务端 / WASM
│   └── sync-pages.mjs                    # 将 fittool-mobile/src/pages/ 同步到 fittool-rust/public/
├── tests/
│   ├── verify_rust_core.mjs              # WASM 核心交叉验证（对比 @garmin/fitsdk 与 Keep/Codoon 协议）
│   └── e2e_rust_server.mjs               # fittool-server 端到端接口与归档测试
├── fittool-rust/                         # 【Rust 主工作区：核心 + 服务端 + 桌面端 + WASM + 前端资源】
│   ├── Cargo.toml                        # Workspace 定义（release: opt-level="s", lto="thin", strip=true）
│   ├── config.json                       # 默认校区快捷坐标配置
│   ├── public/                           # 桌面端 & 局域网 PWA 静态资源（由 rust-embed 编译内嵌）
│   │   ├── index.html                    # 桌面主界面（三步侧边栏 + 悬浮工具栏 + 方案 D SVG 图标）
│   │   ├── keep-upload.html              # 桌面 Keep 上传工具（方案 D + 日/夜实时同步）
│   │   ├── codoon-upload.html            # 咕咚上传工具（由 scripts/sync-pages.mjs 同步）
│   │   ├── draw.html                     # 局域网手机 PWA 画线页（由 scripts/sync-pages.mjs 同步）
│   │   ├── m.html                        # 局域网手机 PWA Keep 页（由 scripts/sync-pages.mjs 同步）
│   │   ├── phone-locate.html             # 手机扫码协助桌面端定位页
│   │   ├── icon.ico                      # Windows 窗口/托盘/可执行文件图标
│   │   ├── js/                           # 前端模块（app/basemap/map-editor/shapes/generator/location/motion/geo/ui-bg）
│   │   └── vendor/                       # 离线前端库（Leaflet 等，移动端 build-web.mjs 也会复制此处）
│   └── crates/
│       ├── fittool-core/                 # 纯 Rust 核心引擎（无平台/网络依赖，支持原生与 WASM）
│       │   └── src/
│       │       ├── fit/{simulator,encoder,decoder}.rs
│       │       ├── geo.rs                # GCJ-02 ↔ WGS-84 与距离计算
│       │       ├── keep.rs               # Keep Enigma AES-256-GCM / 签名 / FIT 解码转 Activity
│       │       ├── codoon.rs             # 咕咚登录签名 / Brotli + Protobuf + ZIP 打包
│       │       ├── zip_util.rs           # 纯 Rust UTF-8 ZIP 读写
│       │       └── rng.rs                # 跨原生/WASM 随机数源
│       ├── fittool-server/               # Axum 本地 HTTP + 按需自签名 Rustls HTTPS 服务
│       │   └── src/
│       │       ├── lib.rs                # Router、CORS、PublicAssets 嵌入、自动端口分配
│       │       ├── config.rs             # 数据目录 FIT_DATA_DIR、校区配置加载
│       │       ├── archive.rs            # 自动落盘、自定义保存目录 + UTF-8 ZIP 归档
│       │       └── routes/{fit,keep,codoon,map,phone_locate,ui_bg}.rs
│       ├── fittool-desktop/              # Windows 原生桌面端外壳（tao + wry WebView2 + tray-icon）
│       │   ├── build.rs                  # 嵌入 icon.ico 与 Windows 版本信息
│       │   └── src/main.rs               # 单实例互斥锁、二级窗口单例守卫、下载目录接管、托盘保护
│       └── fittool-wasm/                 # WASM 导出层（UTF-8 JSON ABI，供移动端 JS 调用）
│           └── src/lib.rs                # 导出 fittool_alloc / fittool_dealloc / fittool_invoke
├── fittool-mobile/                       # 【Android / iOS 独立离线 App】
│   ├── capacitor.config.json             # Capacitor 6 配置（appId: com.fittool.mobile, webDir: www）
│   ├── scripts/
│   │   ├── build-web.mjs                 # 同步页面 + 编译/打包 fittool_wasm.wasm 到 www/js/mobile-runtime.js
│   │   └── build-apk.mjs                 # 调用 Gradle assembleRelease 并复制 APK 到 dist/
│   ├── src/
│   │   ├── wasm-bridge.js                # 实例化 fittool_wasm.wasm 并封装 callRust(op, payload)
│   │   ├── mobile-runtime.js             # 拦截 fetch('/api/...')，调用 Rust WASM + NativeBridge 执行
│   │   └── pages/                        # 移动端源页面（修改移动端/PWA 页面请改这里！）
│   │       ├── index.html                # 画路线主页（方案 D + 日/夜切换）
│   │       ├── m.html                    # Keep 上传页（方案 D + 日/夜切换）
│   │       └── codoon-upload.html        # 咕咚上传页（方案 D + 日/夜切换）
│   ├── www/                              # build-web.mjs 输出目录
│   ├── android/                          # Capacitor Android 工程（含 FitToolNativePlugin.java）
│   └── ios/                              # Capacitor iOS 工程（含 fttile:// 瓦片协议）
└── backup/
    └── fittool-node-electron-v3.20.80-source-backup.zip  # 【历史纯源码压缩备份】原 Node.js / Electron 版本
```

---

## 3. 已完成的核心功能与架构细节（切勿破坏）

### 3.1 FIT 运动模拟与导出引擎（`fittool-rust/crates/fittool-core/src/fit/`）
- **5 项精细数据开关**：`includeHr`（心率）、`includeAscent`（爬升高度）、`includePower`（功率）、`includeDynamics`（触地时间/垂直振幅）、`randomStart`（闭合环随机起终点，非闭合开放路线自动保护不乱切起点）。
- **身高关联步频/步幅**：支持可选 `heightCm`（120–220 cm），不填按默认算法自动推算。
- **精细参数规则**：
  - 圈数支持 `0.1` 精度（如 `2.5`、`3.2` 圈）。
  - 目标里程与目标爬升只向上浮动，不低于设定目标；操场/留空场景默认 `0` 爬升。
- **纯 Rust 二进制编码**：生成的 FIT 文件经官方 `@garmin/fitsdk` 校验 `checkIntegrity() === true` 且 0 错误。
- **落盘与归档**：仅对本机回环请求（`127.0.0.1` / `::1`）允许写入自定义目录 `saveRoot` 并追加 UTF-8 ZIP 归档（`FitTool-导出.zip`），防止局域网越权写盘。

### 3.2 Keep / 咕咚上传增强
- **Keep 实时上传进度**：服务端维护上传任务进度并暴露 `GET /api/keep/upload_progress`。
- **上传后回查与补传**：上传后等待约 2 秒自动回查 Keep 记录，未查到自动重导；仍未确认的可手动补传。
- **Rust 重写已修复的协议问题**：
  - 修复 Keep `fit_to_payload` 速度单位 12.96 倍换算偏差；
  - 修复咕咚解析南/西半球负经纬度 FIT 坐标的问题；
  - 默认关闭 Keep Token 写桌面文件（仅显式设置 `FIT_SAVE_TOKEN_DESKTOP=1` 才开启）。

### 3.3 地图与坐标系规范（高危区域！）
- **高德卫星默认去白线**：默认使用 `style=8&ltype=4`（仅保留中文地名注记），含路网线版本保留在 `amap-image-road`。
- **坐标系铁律**：高德底图使用 **GCJ-02**，天地图及导出给 Keep / 咕咚的 FIT 文件必须为 **WGS-84**。收藏路线恢复、切换底图与持久化均带 `coord: "gcj02" | "wgs84"` 标记。
- **拖拽手感**：Leaflet 初始化强制 `inertia: false, inertiaDeceleration: 0`。

### 3.4 UI 体系、方案 D 图标与跨窗口日/夜间联动
- 全站统一采用 2px 圆角线性内联 SVG（桌面 `.ft-ic`，移动 `.m-ic`）。
- 桌面端切换日/夜间模式同时写入 `localStorage["fit_tool_theme"]` 与 `localStorage["ft_mobile_theme_v1"]`，通过 `storage` 事件实现所有窗口实时联动变色。

### 3.5 Rust 原生桌面端守卫（`fittool-rust/crates/fittool-desktop/src/main.rs`）
- **应用单例**：Windows 下通过命名互斥锁 `Global\FitTool_Rust_Desktop_SingleInstance_v3` 实现单实例，重复打开直接还原并聚焦主窗口。
- **二级窗口单例**：`classify_url` 拦截所有新窗口请求，按 `keep-upload` / `codoon-upload` / `draw` / `mobile-keep` / `phone-locate` 去重复用；外部 `http(s)` 链接自动交由系统默认浏览器打开。
- **托盘保护**：存在上传子窗口时关闭主窗口会隐藏到系统托盘；所有上传子窗口关闭后自动恢复主窗口。

---

## 4. 后端 HTTP API 速查表（`fittool-rust/crates/fittool-server/src/routes/`）

| 模块 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| **页面/版本** | `GET /`, `GET /draw`, `GET /api/app-version` | 桌面主页、PWA 画线页、版本号（含 `engine: "rust"`） |
| **FIT 引擎** | `POST /api/preview`, `POST /api/generate-fit` | 预览配速/心率曲线、生成并保存 FIT |
| **Keep 集成** | `POST /api/keep/login_pwd`, `send_sms`, `login_sms` | Keep 密码/验证码登录 |
| | `POST /api/keep/get_records`, `batch_convert`, `delete_records` | 拉取导入记录、改写原生、删除原导入记录 |
| | `POST /api/keep/save_template`, `upload_template_to_client` | 按账号隔离保存与分发模板 |
| | `POST /api/keep/upload_fit`, `GET /api/keep/upload_progress` | FIT/ZIP 上传、实时进度与回查重导 |
| **咕咚集成** | `POST /api/codoon/login`, `POST /api/codoon/upload` | 咕咚登录与多格式运动文件上传 |
| **地图/定位** | `GET /api/tile-proxy`, `GET /api/tile`, `GET /api/geocode` | 天地图/高德瓦片代理、缓存与地理编码 |
| | `GET /api/locate-windows`, `POST /api/locate-windows/open-settings`, `GET /api/locate-ip` | Windows 定位与 IP 定位兜底 |
| **手机协同** | `GET /p`, `GET /api/ios-pwa/qr`, `POST /api/phone-locate/{session,ping,report}`, `GET /api/phone-locate/{https-info,qr,session/:sid}` | 手机扫码定位（按需自签名 Rustls HTTPS）与局域网 PWA 二维码 |
| **背景图** | `GET /api/ui-bg/{info,image}`, `POST /api/ui-bg/{save,clear}` | 自定义界面背景图 |

> **移动端说明**：`fittool-mobile/src/mobile-runtime.js` 拦截 `/api/...` 的 `fetch` 请求，通过 `wasm-bridge.js` 调用 `fittool_wasm.wasm` 在本地完成全部计算与加解密；iOS 端瓦片走自定义原生协议 `fttile://`。

---

## 5. 双端同步规则与高频踩坑清单（必读！）

### 坑 1：移动端页面修改后，必须同步回桌面端 PWA！
以下 3 个页面以 **`fittool-mobile/src/pages/` 为唯一源头**：
- `fittool-mobile/src/pages/index.html` → `fittool-rust/public/draw.html`
- `fittool-mobile/src/pages/m.html` → `fittool-rust/public/m.html`
- `fittool-mobile/src/pages/codoon-upload.html` → `fittool-rust/public/codoon-upload.html`

直接运行自动同步脚本（`build-rust.mjs` 和 `fittool-mobile` 的 `npm run build:web` 均会自动调用）：
```bash
node scripts/sync-pages.mjs
```
> 注意：`fittool-server` 通过 `rust-embed` 在**编译期**嵌入 `fittool-rust/public/`，修改前端页面或同步 PWA 页面后必须重新 `cargo build` 才会打进 `.exe`！

### 坑 2：修改 `fittool-core` 或 `fittool-wasm` 后必须重新编译移动端 WASM
- 改动 `fittool-rust/crates/fittool-core/` 或 `fittool-wasm/` 后，运行 `node scripts/build-rust.mjs`（或在 `fittool-rust/` 执行 `cargo build -p fittool-wasm --target wasm32-unknown-unknown --release`），再在 `fittool-mobile/` 执行 `npm run build:web` 更新 `www/js/mobile-runtime.js`。

### 坑 3：Android 发布签名 Keystore 不在 Git 中
- `fittool-mobile/android/fittool-release.jks` 已被 `.gitignore` 忽略，新机器首次打包 Release APK 前需按 `android/app/build.gradle` 约定生成：
  ```bash
  keytool -genkeypair -v \
    -keystore fittool-mobile/android/fittool-release.jks \
    -storepass fittool_android_key \
    -keypass fittool_android_key \
    -alias fittool \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=FitTool, OU=Dev, O=FitTool, L=Wuhan, ST=Hubei, C=CN"
  ```

### 坑 4：Keep `fit_to_activity` 对空指标的兼容性
- 当心率/爬升/功率/动力学开关全部关闭时，FIT 记录中对应字段缺失；改动 `fittool-core/src/fit/encoder.rs` 或 `keep.rs` 后务必跑 `node tests/verify_rust_core.mjs` 验证全开关关闭与 `0.1` 圈场景。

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

## 6. 开发与全平台构建指南

### 6.1 环境准备
- **Rust 工具链**（Stable）+ WASM 目标：`rustup target add wasm32-unknown-unknown`
- **Node.js 20+**（用于移动端前端打包、Capacitor 同步与测试脚本）
- 打包 Android 另需 **JDK 17 + Android SDK**；本机打包 iOS 另需 **macOS + Xcode + CocoaPods**

```bash
git clone https://github.com/w411QWA/fittool.git
cd fittool
cd fittool-mobile && npm install && cd ..
```

### 6.2 本地调试运行
```bash
# 启动 Rust 独立本地服务（浏览器访问 http://127.0.0.1:3000）
cd fittool-rust
cargo run -p fittool-server

# 启动 Rust 原生桌面端窗口
cargo run -p fittool-desktop
```

### 6.3 打包 Windows Rust 桌面端 + 服务端 + WASM
```bash
node scripts/build-rust.mjs
# 输出：
#   fittool-rust/dist/PaceLab-3.20.80-Rust-Portable.exe
#   fittool-rust/dist/PaceLab-3.20.80-Rust-Server.exe
#   fittool-mobile/src/fittool_wasm.wasm
```

### 6.4 打包 Android 独立 APK
```bash
cd fittool-mobile
npm run apk
# 输出：fittool-mobile/dist/PaceLab-3.20.80-Android.apk
```

### 6.5 打包 iOS 独立 IPA
- **方式 A：GitHub Actions 云端自动打包**（`.github/workflows/build-ios-ipa.yml`），推送到 `main` 或手动触发 `Build iOS IPA (Unsigned)`。
- **方式 B：macOS 本机 Xcode 构建**：
  ```bash
  node scripts/build-rust.mjs --no-wasm # 如只需 WASM 可直接执行下方 cargo 命令
  cd fittool-rust && cargo build -p fittool-wasm --target wasm32-unknown-unknown --release
  cd ../fittool-mobile && npm run build:web && npx cap sync ios
  cd ios/App && pod install
  xcodebuild -workspace App.xcworkspace -scheme App -configuration Release -sdk iphoneos \
    -archivePath "$PWD/build/FitTool.xcarchive" \
    CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
    MARKETING_VERSION=3.20.80 CURRENT_PROJECT_VERSION=32080 archive
  mkdir -p build/Payload && cp -R build/FitTool.xcarchive/Products/Applications/App.app build/Payload/
  (cd build && zip -qry ../../../dist/FitTool-3.20.80-iOS.ipa Payload)
  ```

---

## 7. 交付前必跑验证清单

```bash
# 1. Rust 工作区单元测试
cd fittool-rust && cargo test --workspace

# 2. 重新编译 Rust 桌面端 / 服务端 / WASM 并同步 PWA 页面
cd .. && node scripts/build-rust.mjs

# 3. 打包移动端前端资源（验证 esbuild + WASM 集成）
cd fittool-mobile && npm run build:web && cd ..

# 4. WASM 核心 5 项交叉验证（对比 @garmin/fitsdk 与 Keep/Codoon 协议）
node tests/verify_rust_core.mjs

# 5. Rust 本地服务端 6 项端到端测试
node tests/e2e_rust_server.mjs
```

---

## 8. 历史版本备份说明

原 Node.js / Electron 版本的**纯源码**已完整压缩归档为 `backup/fittool-node-electron-v3.20.80-source-backup.zip`（不包含 `node_modules/` 与 `dist/`），仅作历史备份与算法参考，不参与当前任何构建、运行或 CI 流程。
