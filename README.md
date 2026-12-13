# 迹步 · PaceLab 全平台源码仓库（Rust 主架构）

本仓库统一管理 **迹步 · PaceLab**（原 FitTool）的 **4 个独立客户端版本**源码，采用 **Rust 核心 + Windows 原生桌面端 + 移动端 WASM** 架构（不提供独立网页版 / PWA）：

| 版本 | 产物 | 说明 |
| :--- | :--- | :--- |
| **Windows 安装版** | `fittool-rust/dist/PaceLab-3.20.80-Windows-Setup.exe` | NSIS 中文安装向导，自动创建桌面/开始菜单快捷方式与卸载入口 |
| **Windows 便携版** | `fittool-rust/dist/PaceLab-3.20.80-Windows-Portable.exe` | Rust `tao` + `wry`（WebView2）单文件绿色便携版，双击即用 |
| **安卓版** | `fittool-mobile/dist/PaceLab-3.20.80-Android.apk` | Capacitor 6 + Rust WASM 离线独立 App |
| **iOS 版** | `fittool-mobile/dist/PaceLab-3.20.80-iOS.ipa` | Capacitor 6 + Rust WASM 离线独立未签名 IPA |

## 目录结构

- `fittool-rust/`：Rust Workspace 与桌面端前端资源
  - `crates/fittool-core`：纯 Rust 跑步仿真、FIT 二进制编解码、GCJ-02/WGS-84 坐标转换、Keep / 咕咚协议与 UTF-8 ZIP
  - `crates/fittool-server`：供桌面端内嵌使用的本地回环（`127.0.0.1`）服务库（不产出独立网页服务器）
  - `crates/fittool-desktop`：Windows 原生桌面端外壳（单实例互斥锁、二级窗口防多开守卫、托盘保护）
  - `crates/fittool-wasm`：编译为 `wasm32-unknown-unknown` 供 Android / iOS App 调用
  - `installer/pacelab.nsi`：Windows 安装版 NSIS 打包脚本
  - `public/`：桌面端内嵌 UI 静态资源（方案 D 日/夜间模式）
- `fittool-mobile/`：Android / iOS 独立离线 App（Capacitor 6 + Rust WASM）
- `assets/pacelab-master.png`：1024×1024 高清主图标母版
- `scripts/`：构建与页面同步脚本（`build-rust.mjs`、`sync-pages.mjs`）
- `tests/`：Rust WASM 核心交叉验证（`verify_rust_core.mjs`）
- `.github/workflows/`：三端云端自动构建工作流（Windows 便携+安装版、Android APK、iOS IPA）
- `backup/fittool-node-electron-v3.20.80-source-backup.zip`：旧版 Node.js / Electron 纯源码压缩备份（不参与构建与运行）

## 文档与下载

- **全平台安装包下载**：[GitHub Releases](https://github.com/w411QWA/fittool/releases/latest)
- **iOS 安装教程**：[IOS_INSTALL.md](./IOS_INSTALL.md)（Sideloadly / 爱思助手 / SideStore / TrollStore 巨魔完整步骤与常见问题）
- **项目开发交接文档**：[HANDOFF.md](./HANDOFF.md)

## 常用构建与验证命令

```bash
# 1. 构建 Windows 便携版 + Windows 安装版 + 移动端 WASM
node scripts/build-rust.mjs
# 产物：
#   fittool-rust/dist/PaceLab-3.20.80-Windows-Portable.exe
#   fittool-rust/dist/PaceLab-3.20.80-Windows-Setup.exe
#   fittool-mobile/src/fittool_wasm.wasm

# 2. 构建 Android 独立 APK（需 JDK 17 + Android SDK）
cd fittool-mobile && npm install && npm run apk

# 3. 构建 iOS 独立 IPA
# 推送至 main 分支或在 GitHub Actions 手动触发 "Build iOS IPA (Unsigned)"

# 4. 运行全套验证（Rust 单元测试与内嵌服务端 E2E + WASM 交叉验证）
cd fittool-rust && cargo test --workspace
cd .. && node tests/verify_rust_core.mjs
```
