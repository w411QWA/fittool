# FitTool 移动端工程（Android APK + iOS IPA）

一套代码同时支持 **Android 独立 APK** 与 **iOS 独立 IPA**（脱离电脑独立运行，内置轨迹仿真、Garmin FIT 编码、高德卫星/天地图底图、原生硬件 GPS、Keep 与咕咚直传）。

## 1. Android 打包（Windows / macOS / Linux 均可）

```bash
npm install
npm run apk
```

产物输出：`dist/FitTool-3.20.80-Android.apk`

## 2. iOS 独立 IPA 打包（无需购买 Mac）

本工程已包含完整的 Capacitor iOS Swift 原生工程（`ios/App/`）与 GitHub Actions 免费云端 macOS 编译配置（`.github/workflows/build-ios-ipa.yml`）：

1. 在 GitHub 创建一个仓库，把 `fittool-mobile` 目录推送上去（`www/` 已预构建，可独立推送，无需上传桌面端源码）。
2. 打开仓库的 **Actions** 页，选择 **Build iOS IPA (Unsigned)** → 点击 **Run workflow**。
3. 等待约 3～5 分钟，在页面下方 **Artifacts** 中下载 `FitTool-3.20.80-iOS-IPA.zip`，解压得到 `FitTool-3.20.80-iOS.ipa`。
4. 安装到 iPhone / iPad：
   - **巨魔商店（TrollStore）**：直接安装，永久有效不掉签；
   - **爱思助手 / Sideloadly / AltStore / SideStore**：导入 `.ipa` 用个人 Apple ID 自签安装；
   - **若有 Mac + Xcode**：在 `ios/App` 运行 `pod install` 后打开 `App.xcworkspace` 连接 iPhone 点 Run 即可直接真机安装。

## 3. iPhone 零签名免安装用法（Safari 全屏 PWA）

启动电脑端 `FitTool` 后，在设置或顶部扫码打开 **🍎 苹果手机 PWA 地址**（自动走本机局域网 HTTPS，支持 iPhone 真 GPS 定位），在 Safari 底部点 **分享 → 添加到主屏幕**，即可获得与原生 App 一致的全屏图标和体验，永不掉签。
