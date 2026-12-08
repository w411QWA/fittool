# Fit Tool（本地模块化重写版）

对 `FitTool-3.20.80.exe` 进行完整逆向分析后的清晰、无混淆、无卡密限制模块化重写版本。

## 核心功能

- **地图轨迹绘制与编辑**：支持自由画线、单击加点、顶点拖拽/删除、整体平移、撤回（`Ctrl+Z`）、闭合、反向、一键生成标准 400m 跑道 / 圆形 / 椭圆、路径收藏、多底图切换（天地图 / 高德 / OSM / Esri / Carto / 自定义）与本地瓦片代理缓存。
- **Garmin FIT 仿真与导出**：完整还原配速曲线（棱角分段 / 平滑弧线）、心率滞后与漂移、步频、爬升、功率、卡路里、触地时间、垂直振幅与按公里分段 `LAP` 编码，支持多份批量变体（沿路起点微调 + 随机时间排程）与自动归档。
- **Keep 上传与记录转化**：完整还原 Keep 登录（密码 / 短信验证码）、AES-128-CBC / Enigma AES-256-GCM 信封加密与签名、WGS-84 → GCJ-02 坐标转换、`.fit` / `.zip` 上传及导入记录原生化转化。
- **咕咚上传工具**：完整还原咕咚 OAuth Token 登录/刷新、SignatureV3（HMAC-SHA256 + 3DES-CBC）、`.fit`/`.gpx`/`.tcx`/`.json` 解析、Protobuf + Brotli + ZIP 打包及 OSS 上传。
- **高精度混合定位增强**：
  - **WGS-84 ↔ GCJ-02 自动纠偏**：底图在高德（GCJ-02）与天地图/OSM/Esri（WGS-84）间切换时，当前定位蓝点、搜索标记、已绘轨迹与预览回放点全部自动双向无损转换，消除数百米偏移。
  - **手机局域网扫码借用真 GPS**：内置零依赖自签名 HTTPS 服务与离线二维码生成器，手机扫码即可调用硬件 GPS 实时将 ±3~5 米级坐标回传至电脑地图（附手动坐标拾取兜底）。
  - **Windows 无线热点主动扫描与权限诊断**：定位前主动触发无线网卡刷新周边 BSSID 列表，绕过过期 IP 缓存，识别定位源并提供系统位置/Wi-Fi 设置一键跳转。
- **多端支持**：桌面端主页（`/`）、手机扫码定位页（`/p` / `/phone-locate.html`）、手机画线页（`/draw`）、手机综合页（`/m.html`）、Keep 上传页（`/keep-upload.html`）、咕咚上传页（`/codoon-upload.html`）。

## 运行方式

```bash
# 安装依赖
npm install

# 启动本地 Web 服务（默认 http://127.0.0.1:3000）
npm start

# 如已安装 Electron，可用桌面窗口模式启动
npm run electron
```

## 目录结构

```text
fittool-rewrite/
├── server.js                  # Express 服务入口
├── electron-main.mjs          # Electron 桌面外壳入口（无反调试/无卡密）
├── config.json                # 校区坐标归档配置
├── src/
│   ├── config.js              # 路径与配置管理
│   ├── utils/                 # 地理坐标转换与纯 JS ZIP 工具
│   ├── fit/                   # 轨迹仿真、Garmin FIT 编码与归档
│   ├── integrations/          # Keep 与咕咚协议实现
│   └── routes/                # Express 路由模块（map/fit/keep/codoon/ui-bg）
└── public/
    ├── index.html             # 桌面主页面
    ├── js/                    # 模块化前端 ES Modules
    ├── keep-upload.html       # Keep 上传页
    ├── codoon-upload.html     # 咕咚上传页
    ├── draw.html              # 手机画线页
    └── m.html                 # 手机综合页
```
