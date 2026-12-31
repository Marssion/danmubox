# DanmuBox

**DanmuBox** 是一款面向 IPTV 媒资运营与本地影视收藏的**一站式弹幕采集、双视频版本差异声纹比对、时间轴自动校时与弹幕清洗导出工具**。

打包后的 macOS / Windows 桌面客户端**开箱即用、零外部环境依赖**——已内置本地 Danmu API 服务、静态 FFmpeg 与持久化登录的内置网播嗅探窗口，无需额外安装 Python、yt-dlp 或系统 FFmpeg。

---

## 核心功能

### 1. 弹幕搜索、批量采集与智能匹配
- **搜索与下载**：支持多平台弹幕聚合检索、剧集筛选、多源优先级配置与批量导出。
- **智能匹配**：拖入本地视频文件即可自动解析剧名与集数、匹配对应网播弹幕；当本地成片与网播弹幕时长存在明显差异时，自动提示并一键带入「版本差异比对」。
- **批量名单 / 链接与分片 / 收藏缓存**：支持批量导入剧目清单、通过播放链接直采弹幕、本地收藏与处理历史追溯。

### 2. 双视频版本差异比对与自动校时
专门解决「网播版弹幕」与「IPTV / 本地成片」存在片头差异、中段删减、插播广告、加黑屏/「第X集」标题卡、拆集或片尾提前结束等错位问题：
- **4Hz 8频段直接声纹分段对齐**：不依赖语音转文字（无大文件限制），支持 500MB~5GB 本地 MP4 / TS / MKV 流式仅读音轨，不受黑屏标题卡与前段剪辑错位影响，自动生成分段校时规则（`TimelineAlignConfig`）。
- **内置 B 站纯音轨直解析 & 内置 FFmpeg**：无需下载完整视频，直接粘贴 B 站链接（`BV` / `ep`）或 `.m3u8 / .mp4 / .m4s` 直链（支持附加 `Referer` / `Cookie`）即可提取声纹比对。
- **内置持久登录网播嗅探窗口（桌面客户端）**：内置独立浏览器窗口，支持保存腾讯视频 / 爱奇艺 / 优酷 / 芒果 TV / B 站 VIP 登录态，播放正片时实时嗅探音视频流与鉴权请求头，一键直抽全片声纹。
- **DRM 加密流一键 5 点自动听音对齐（桌面客户端）**：面对强 DRM 加密无法直拉的网播流，可静默内录内置窗口音频并自动跳转 5 个点位采样，毫秒级锁定本地视频对应时刻并生成校时规则（网页端亦支持手动 10 秒标签页听音定位）。
- **一键联动清洗**：比对完成后自动按本地目标视频名称匹配网播弹幕，并一键套用生成的校时规则直接清洗导出。

### 3. 弹幕清洗、预览转换与审核修订
- **精准时间轴校时**：支持片头整体偏移、多段中段删减/插播时间轴重映射、片尾按目标视频时长自动裁切，并在清洗报告中展示校时核验明细。
- **多维度内容清洗**：支持广告/剧透/无意义刷屏/敏感词过滤、去重、密度平滑、繁简转换以及可选 AI 辅助清洗。
- **多格式兼容**：支持 IPTV 统一 JSON（`iptv-danmu-raw/v1`）、B站 XML、ASS 字幕、TXT、Excel（`.xlsx`）互相预览与转换。
- **弹幕审核管理 & 批注局部修订**：提供人工抽检、审核管理与局部修订工作流；支持在左侧导航栏自定义功能菜单的排序与显示/隐藏。

---

## 下载与安装（桌面客户端）

前往本仓库的 **Releases** 页面下载对应系统版本（零外部依赖，双击即用）：

| 平台 | 文件名 | 说明 |
| --- | --- | --- |
| macOS (Apple Silicon M1–M4) | `DanmuBox-*-mac-arm64.dmg` / `.zip` | 推荐 M 系列芯片使用 |
| macOS (Intel) | `DanmuBox-*-mac-x64.dmg` / `.zip` | Intel 芯片 Mac 使用 |
| Windows 安装版 | `DanmuBox-*-win-x64-Setup.exe` | 标准安装向导，可创建桌面快捷方式 |
| Windows 绿色便携版 | `DanmuBox-*-win-x64-Portable.exe` | 免安装，双击直接运行 |
| 单文件离线 HTML | `DanmuBox-*-offline.html` | 直接拖入浏览器本地打开（不含桌面端内置嗅探与本地 FFmpeg） |

> **macOS 首次打开提示「已损坏」或「无法验证开发者」**：
> 将 `DanmuBox.app` 拖入「应用程序」文件夹后，在终端执行以下命令即可正常打开：
> ```bash
> xattr -cr /Applications/DanmuBox.app
> ```

---

## 本地开发与自行打包

环境要求：Node.js `>= 20`（推荐 Node 22）。

```bash
# 1. 安装依赖（会自动下载当前平台对应的 ffmpeg-static 二进制）
npm install --legacy-peer-deps

# 2. 启动本地开发模式（前端 Vite + 后端 Express + 内置 Danmu API，端口 3000）
npm run dev

# 3. 类型检查与前端构建
npm run lint
npm run build
npm run build:server
```

### 本地打包桌面端 / 离线单文件
```bash
# 打包 macOS（需在 macOS 下执行，且已安装 electron 与 electron-builder）
npm run dist:mac

# 打包 Windows（安装版 + 便携版）
npm run dist:win

# 构建单文件离线 HTML
npm run build:offline
```

---

## GitHub Actions 自动构建与发布

仓库已内置工作流 `.github/workflows/release.yml`，支持以下两种方式触发自动构建（macOS arm64/x64 + Windows Setup/Portable + 单文件离线 HTML）并自动发布 GitHub Release：

1. **手动触发**：进入 GitHub 仓库 → **Actions** → **Build & Publish Release** → 点击 **Run workflow**，可按需填写版本号、勾选需要构建的平台与更新日志。
2. **Tag 触发**：推送以 `v` 开头的标签（如 `git tag v1.2.0 && git push origin v1.2.0`），自动全平台构建并发布正式版。

> **闭源发布模式（可选）**：若当前代码仓库为私有仓库，可在仓库 **Settings → Secrets and variables → Actions** 中配置：
> - Repository Variable：`PUBLIC_RELEASE_REPO`（公开下载仓库，如 `yourname/DanmuBox-Release`）
> - Repository Secret：`RELEASE_REPO_TOKEN`（对该公开仓库具备 `Contents: Read & Write` 权限的 PAT）
>
> 配置后，构建产物将自动发布到公开仓库，源码继续保持私有；未配置时默认发布到当前仓库的 Releases。

---

## 技术栈

- **前端**：React 19 + TypeScript + Vite + Tailwind CSS
- **桌面端**：Electron（独立持久化 Session 嗅探窗口 + IPC 桥接 + Loopback 音频采集）
- **服务端与媒体处理**：Express + 内置 `ffmpeg-static` + 内置 Danmu API + 流式音频声纹引擎
