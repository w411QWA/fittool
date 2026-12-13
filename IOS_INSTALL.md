# 迹步 · PaceLab iOS 版安装教程

> **安装包下载地址**：前往本仓库 [Releases 发布页](https://github.com/w411QWA/fittool/releases/latest) 下载最新的 `PaceLab-x.x.x-iOS.ipa`（当前版本：`PaceLab-3.20.80-iOS.ipa`）。  
> **说明**：发布包为**未签名独立离线 IPA**（内置完整地图、Rust WASM FIT 引擎与 Keep / 咕咚直传能力，安装后无需电脑即可独立使用）。

---

## 一、怎么选安装方式？（速览）

| 方案 | 适用人群 / 条件 | 是否需要电脑 | 证书有效期 | 推荐度 |
| :--- | :--- | :---: | :--- | :---: |
| **方案 1：Sideloadly** | Windows / macOS 通用，任意 iOS 版本 | 首次安装需要 | 免费 Apple ID 7 天（可一键续签） | ⭐⭐⭐⭐⭐ |
| **方案 2：爱思助手** | Windows 用户，全中文界面，国内网络最省心 | 首次安装需要 | 免费 Apple ID 7 天（可一键续签） | ⭐⭐⭐⭐⭐ |
| **方案 3：SideStore / AltStore** | 想以后直接在 iPhone 上免电脑续签 | 仅首次配置 | Wi-Fi 自动/一键续签 | ⭐⭐⭐⭐ |
| **方案 4：TrollStore（巨魔）** | iOS 14.0 – 16.6.1 / 17.0 支持机型 | 不需要 | **永久免签，永不掉签** | ⭐⭐⭐⭐⭐ |

---

## 二、详细安装步骤

### 方案 1：Sideloadly 安装（Windows / macOS 通用，推荐）

#### 1. 准备工作
- 下载安装 **Sideloadly**：官网 `https://sideloadly.io/`（支持 Windows 64 位与 macOS）。
- **Windows 用户注意**：请安装苹果官网桌面版 **iTunes** 和 **iCloud**（**不要**从 Microsoft Store 微软商店安装，否则 Sideloadly 无法识别驱动）。
- 准备一个任意可用的 **Apple ID**（担心主号可注册一个免费备用 Apple ID，无需付费开发者账号）。

#### 2. 签名并安装到 iPhone
1. 用数据线将 iPhone 连接电脑，手机弹出「信任此电脑」时点 **信任** 并输入锁屏密码。
2. 打开 **Sideloadly**，确认顶部 `iDevice` 下拉框已识别到你的 iPhone。
3. 将下载好的 `FitTool-3.20.80-iOS.ipa` **拖入**左侧 `IPA` 图标区域。
4. 在 `Apple ID` 输入框填写你的 Apple ID 邮箱。
5. 点击 **Start** 开始签名安装；首次使用会弹出输入 Apple ID 密码和 6 位双重验证码，按提示完成即可。
6. 进度条显示 **Done** 后，iPhone 桌面会出现 **FitTool** 图标。

> **小提示**：点开 `Advanced Options` 勾选 `Wi-Fi` 后，以后只要手机和电脑在同一局域网，Sideloadly 就能无线自动续签。

---

### 方案 2：爱思助手安装（Windows 全中文最简单）

1. 在 Windows 电脑下载并安装 **爱思助手**，用数据线连接 iPhone 并在手机上点 **信任**。
2. 打开爱思助手，进入顶部 **工具箱 → IPA 签名**。
3. 选择 **使用 Apple ID 签名**，点击 **添加 Apple ID** 登录你的苹果账号（按提示输入密码和验证码）。
4. 点击 **添加 IPA 文件**，选中下载好的 `FitTool-3.20.80-iOS.ipa`。
5. 勾选刚添加的 Apple ID 和 IPA 文件，点击 **开始签名**，等待签名完成。
6. 签名成功后点击右侧 **安装**（或直接打开输出目录安装），几秒后即可在手机桌面看到 **FitTool**。

---

### 方案 3：SideStore / AltStore（免电脑无线续签）

如果你已经装好了 **SideStore** 或 **AltStore**：
1. 在 iPhone Safari 中下载 `FitTool-3.20.80-iOS.ipa` 到「文件」App。
2. 打开 **SideStore / AltStore** → 切换到 **My Apps** → 点左上角 **`+`**。
3. 选中 `FitTool-3.20.80-iOS.ipa`，等待自动签名安装完成。
4. 后续在 7 天到期前点一下 **Refresh All** 即可直接续签（SideStore 无需电脑，AltStore 需电脑开着 AltServer 且同 Wi-Fi）。

---

### 方案 4：TrollStore 巨魔商店（永久免签，强烈推荐）

如果你的 iPhone 系统支持并已安装 **TrollStore**：
1. 在 iPhone 上下载 `FitTool-3.20.80-iOS.ipa`。
2. 在「文件」App 中长按或打开该 IPA → 点左下角 **分享** → 选择 **TrollStore**。
3. 弹窗中点击 **Install**，2 秒即可完成安装。
4. **无需信任证书、无需开启开发者模式、永久有效永不过期**。

---

## 三、首次打开 iPhone 必做 2 项设置（自签必看）

使用 **Sideloadly / 爱思助手 / AltStore / SideStore** 安装完后，首次点击图标前需完成以下设置（TrollStore 巨魔用户可跳过）：

1. **信任开发者证书**：
   - 打开 iPhone **设置 → 通用 → VPN 与设备管理**；
   - 在「开发者 App」下找到你的 Apple ID 邮箱并点进去；
   - 点击 **信任“xxx@xxx.com”** → 再次确认 **信任**。
2. **开启开发者模式（iOS 16 及以上系统必需）**：
   - 打开 iPhone **设置 → 隐私与安全性**；
   - 滑到页面最底部，点击 **开发者模式** 并打开开关；
   - 按提示 **重启 iPhone**，重启解锁后点 **打开** 并输入锁屏密码即可正常运行。

---

## 四、首次使用与常见问题（FAQ）

### 1. 定位失败怎么办？
打开 iPhone **设置 → 隐私与安全性 → 定位服务**，确保总开关已打开，并在下方列表中找到 **FitTool → 选择「使用 App 期间」**，同时开启 **精确位置**。

### 2. 7 天后打开 App 闪退怎么办？
这是苹果免费 Apple ID 自签的正常机制（有效期 7 天）。
- **千万不要先卸载 FitTool！** 卸载会清空你收藏的路线与 Keep / 咕咚登录状态。
- 直接用**同一个 Apple ID** 在 Sideloadly / 爱思助手中重新对同一个 IPA 覆盖安装一次即可恢复，所有本地路线和配置都会完整保留。

### 3. 提示「已达到免费开发者最多安装 3 个应用的限制」（`maximum number of apps`）？
苹果规定单个免费 Apple ID 在同一台设备上最多同时激活 3 个自签应用：
- 删掉一个用不上的自签应用，或者在签名工具里换用另一个备用 Apple ID 即可。

### 4. 生成的 FIT 文件存在哪里？怎么上传？
- 在底部点击 **直传 Keep** 或 **直传咕咚** 可一键直接上传，无需手动找文件；
- 点击 **保存 FIT** 会呼出 iOS 系统分享菜单，选择 **存储到“文件”** 即可保存到 iPhone 本地目录或隔空投送（AirDrop）给其他设备。

### 5. 如何切换日间 / 夜间模式？
点击画路线页面顶部搜索栏最右侧的 **月亮 / 太阳** 图标（或 Keep / 咕咚上传页右上角的日夜切换按钮），全页面会立即同步切换并自动记住。
