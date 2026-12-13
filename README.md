# 迹步 · PaceLab 全平台源码仓库（Rust 主架构）

本仓库统一管理 **迹步 · PaceLab**（原 FitTool）全平台源码，当前已全面切换为 **Rust 核心 + 原生桌面端 + 移动端 WASM** 架构：

- `fittool-rust/`：Rust Workspace，包含全平台统一核心引擎与桌面/服务端：
  - `crates/fittool-core`：纯 Rust 跑步仿真、FIT 二进制编解码、GCJ-02/WGS-84 坐标转换、Keep / 咕咚协议与 UTF-8 ZIP 归档
  - `crates/fittool-server`：基于 Axum 的本地 HTTP/按需自签名 HTTPS 服务 + 局域网手机 PWA（通过 `rust-embed` 内嵌 `fittool-rust/public/`）
  - `crates/fittool-desktop`：基于 `tao` + `wry`（WebView2）的 Windows 原生单文件便携桌面端（含单实例互斥锁、二级窗口防多开守卫与托盘保护）
  - `crates/fittool-wasm`：编译为 `wasm32-unknown-unknown`，供 Android / iOS 独立离线 App 直接调用
  - `public/`：桌面端与局域网 PWA 前端静态页面（方案 D 日/夜间模式）
- `fittool-mobile/`：基于 Capacitor 6 + Rust WASM 的 Android / iOS 独立离线 App（内嵌 `fittool_wasm.wasm`、高德/天地图底图、Keep / 咕咚直传）
- `scripts/`：构建与页面同步脚本（`build-rust.mjs`、`sync-pages.mjs`）
- `tests/`：Rust 核心交叉验证（`verify_rust_core.mjs`）与服务端端到端测试（`e2e_rust_server.mjs`）
- `.github/workflows/`：GitHub Actions 云端自动构建工作流（Windows Rust 桌面端 + 未签名 iOS `.ipa`）
- `backup/fittool-node-electron-v3.20.80-source-backup.zip`：旧版 Node.js / Electron 实现的**纯源码压缩归档备份**（不含 `node_modules/` 与 `dist/`，不参与构建与运行）

## 文档与下载

- **全平台安装包下载**：[GitHub Releases](https://github.com/w411QWA/fittool/releases/latest)
- **iOS 安装教程**：[IOS_INSTALL.md](./IOS_INSTALL.md)（Sideloadly / 爱思助手 / SideStore / TrollStore 巨魔 / 局域网 PWA 完整步骤与常见问题）
- **项目开发交接文档**：[HANDOFF.md](./HANDOFF.md)

## 常用构建与验证命令

```bash
# 1. 一键同步 PWA 页面并编译 Rust 桌面端 + 独立服务端 + 移动端 WASM
node scripts/build-rust.mjs
# 产物：
#   fittool-rust/dist/PaceLab-3.20.80-Rust-Portable.exe
#   fittool-rust/dist/PaceLab-3.20.80-Rust-Server.exe
#   fittool-mobile/src/fittool_wasm.wasm

# 2. 本地调试启动 Rust 本地服务端（访问 http://127.0.0.1:3000）
cd fittool-rust && cargo run -p fittool-server

# 3. Android 独立 APK（需本机配置 Rust wasm32 目标 + JDK 17 + Android SDK）
cd fittool-mobile && npm install && npm run apk

# 4. iOS 独立 IPA
# 推送至 main 分支或在 GitHub Actions 手动触发 "Build iOS IPA (Unsigned)"

# 5. 运行全套验证（Rust 单元测试 + WASM 核心交叉验证 + Server E2E）
cd fittool-rust && cargo test --workspace
cd .. && node tests/verify_rust_core.mjs && node tests/e2e_rust_server.mjs
```
