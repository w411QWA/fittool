# FitTool 全平台源码仓库

本仓库统一管理 **FitTool** 桌面端、局域网 PWA 与独立移动端（Android / iOS）的全部源码：

- `fittool-rewrite/`：Windows Electron 桌面端 + 本地 Express 服务 + 局域网手机 PWA（画路线、FIT/TCX/GPX 生成引擎、Keep / 咕咚上传工具、方案 D 日/夜间模式与二级窗口单例守卫）
- `fittool-mobile/`：基于 Capacitor 6 的 Android / iOS 独立离线 App（内嵌 FIT 生成运行时、高德/天地图底图、Keep / 咕咚直传与方案 D 日/夜间模式）
- `.github/workflows/build-ios-ipa.yml`：GitHub Actions macOS 云端自动打包未签名 iOS `.ipa` 工作流

## 文档与下载

- **全平台安装包下载**：[GitHub Releases](https://github.com/w411QWA/fittool/releases/latest)
- **iOS 安装教程**：[IOS_INSTALL.md](./IOS_INSTALL.md)（Sideloadly / 爱思助手 / SideStore / TrollStore 巨魔 / 局域网 PWA 完整步骤与常见问题）
- **项目开发交接文档**：[HANDOFF.md](./HANDOFF.md)

## 常用构建命令

```bash
# 1. Windows 桌面端（便携版 + NSIS 安装包）
cd fittool-rewrite
npm install
npm run dist

# 2. Android 独立 APK（需本机配置 JDK 17 + Android SDK）
cd fittool-mobile
npm install
npm run apk

# 3. iOS 独立 IPA
# 推送至 main 分支或在 GitHub Actions 手动触发 "Build iOS IPA (Unsigned)"
```
