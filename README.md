<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/brand/banner-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./docs/brand/banner-light.png">
  <img alt="PSStats — PS5 Playtime, Trophies & Library Right on Your Phone" src="./docs/brand/banner-light.png" width="100%">
</picture>

<br><br>

<h1>PSStats</h1>

<p>
  <strong>把 PS5 上的游玩时长、四档奖杯进度与游戏封面，直接带到手机桌面。</strong><br>
  原生 PlayStation 5 主机采集 + iPhone PWA 随身查看，支持电视端扫码配对与 15 分钟增量同步。
</p>

<p>
  <strong>简体中文</strong> &nbsp;|&nbsp; <a href="./README.en.md">English</a>
</p>

<p>
  <a href="https://ps.metrolabs.mobi"><img src="https://img.shields.io/badge/PWA-ps.metrolabs.mobi-0A84FF?style=flat-square" alt="Live PWA"></a>
  <a href="https://github.com/chongchonghaoman/psstats/releases/tag/v0.3.3"><img src="https://img.shields.io/badge/PS5_ELF-v0.3.3-1C2430?style=flat-square" alt="PS5 ELF v0.3.3"></a>
  <img src="https://img.shields.io/badge/Themes-Light_%C2%B7_Dark_%C2%B7_PS_App-334155?style=flat-square" alt="3 Themes">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-475569?style=flat-square" alt="MIT License"></a>
</p>

<p>
  <a href="#操作流程演示">操作演示</a> &nbsp;·&nbsp;
  <a href="#核心特性">核心特性</a> &nbsp;·&nbsp;
  <a href="#配对方式与同步机制">配对与同步</a> &nbsp;·&nbsp;
  <a href="#界面预览">界面预览</a> &nbsp;·&nbsp;
  <a href="#构建与测试">构建与测试</a>
</p>

</div>

---

## v0.3.3

[下载 PS5 ELF (v0.3.3)](https://github.com/chongchonghaoman/psstats/releases/download/v0.3.3/psstats-connect.elf) · [发布包与校验文件](https://github.com/chongchonghaoman/psstats/releases/tag/v0.3.3) · [仓库同步文件](./server/downloads/psstats-connect.elf)

官网与 GitHub Releases 现统一提供 **`v0.3.3`** 同源构建的 `psstats-connect.elf`。升级时请先停止旧版，沿用原来的 PS5 本机用户与 PSStats 注册账号：**只替换 ELF，保留整个 `/data/ps5stats/` 目录，无需解绑。**

- **后台稳定性修复**：将 `http_tid` / `sync_tid` 线程栈提升至 `1 MiB`，并将 BearSSL TLS 上下文、HTTP 请求缓冲及 PS4 `trophy.img` 解封临时缓冲移至堆分配（PS5 目标最大单帧栈压至 `5,352 B`），缓解切游戏或静置时进程意外退出的问题。
- **SQLite WAL 实时读取与高版本兼容**：修复构建选项意外禁用 WAL 导致报错的问题；新增 `tv_sqlite_open_ro`，检测到活跃 `-wal` / `-journal` 时优先只读抓取未落盘数据（兼容 13.60 等高版本固件），不可用时回退 `immutable=1`；同步兼容无前导零 `tbl_iconinfo_%lu` 表名与日期字段失效回退。
- **重扫与诊断可观测性**：运行中启动尚未入库的游戏时自动间隔重扫（未验证前不计入时长）；`/health` 与日志新增 `app_db`、`log_db` 打开模式用于排查。

已通过本地主机模拟、WAL/重扫测试及 132 项服务端单元测试，真机各固件表现欢迎进群或提 Issue 反馈。详情见[同步接口说明](./server/README.md#player-sync-and-portable-profiles)与[隐私说明](https://ps.metrolabs.mobi/privacy.html)。

## 操作流程演示

从主机显示配对码、手机扫码确认、查看外显四档奖杯卡片到切换主题，完整操作流程一览：

<div align="center">

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="./docs/demo/psstats-walkthrough-still.png">
  <img src="./docs/demo/psstats-walkthrough.webp" alt="PSStats 完整操作与界面切换演示" width="92%">
</picture>

<p><sub>找不到动态图或需要高清查看？<a href="./docs/demo/psstats-walkthrough.mp4">观看 720p MP4 视频版（547 KB）</a> · 演示画面均来自测试账号 <code>User1</code> 与 <code>OrbitQA</code></sub></p>

</div>

---

## 核心特性

| 模块 | 说明 |
| --- | --- |
| **外显时长与四档奖杯** | 首页与「最近游戏」卡片直接展示游戏封面、平台标签、累计游玩时长、奖杯完成度与白金/金/银/铜数量；未获得白金杯时保持灰色白金图标并显示 `0` 占位。 |
| **三套主题随时切换** | 支持 **白天（Light）**、**黑夜（Dark）** 与 **PlayStation App 完全复刻** 三套外观；设置保存在本地浏览器，PWA 添加至主屏幕后离线打开也不会闪烁跳色。 |
| **本地扫码配对，免手填凭据** | 电视端启动 `psstats-connect.elf` 后展示二维码与 8 位短码，手机在「连接与导入」扫码或输码即完成绑定并签发可吊销设备令牌。 |
| **15 分钟增量检查与封面去重** | ELF 常驻期间每 `15` 分钟比对一次档案 SHA-256 摘要，无变化跳过上传；封面按 SHA-256 校验，仅传输云端缺失的图片。 |
| **单向同步，网页编辑不回写主机** | 数据流向严格为 `PS5 → 网站`；网页端「编辑资料」中修改显示名称或正方形裁剪头像时，不会反向改动主机本地数据。 |
| **统计、回顾与多语言** | 内置游戏库检索、月度游玩日历（`Asia/Shanghai`）、奖杯时间线、全球奖杯目录、好友列表与 12 种界面语言（含阿拉伯语、波斯语 RTL 排版）。 |

---

## 配对方式与同步机制

### 1. 三种连接方式

1. **PS5 电视端扫码配对（推荐）**
   - 在 PS5 上运行 `psstats-connect.elf`。官网「连接与导入」、仓库 `server/downloads/` 与上方的 GitHub Release 均提供同一份 `v0.3.3` 安装包。
   - 电视屏幕展示 `https://ps.metrolabs.mobi/#/connect/<CODE>` 二维码与 8 位短码（有效期 `10` 分钟）。
   - 手机登录后扫码或输入短码并点击「确认连接这台 PS5」，主机随即将游戏时长、奖杯记录与缺失封面同步至你的账号。

2. **局域网辅助脚本（`ps5-profile-sync.py`）**
   - 若偏好从电脑端中转，可在网页「连接与导入」下载 `server/downloads/ps5-profile-sync.py`（同样随附 `--lang` 多语言参数支持），将主机收集的资料目录推送至账号。

3. **JSON 导入与导出**
   - 网页端支持导出完整个人资料快照，或直接导入符合 `ps5stats.profile/1` 格式的离线 JSON，方便备份或切换自建实例。

### 2. 同步架构与细节

```mermaid
flowchart LR
  PS5["PS5 主机<br/>psstats-connect.elf"] -->|"1. POST /api/device/start<br/>生成二维码与 8 位短码"| AUTH["手机浏览器 / PWA<br/>扫码并 /api/device/approve"]
  AUTH -->|"2. /api/device/poll<br/>签发可吊销 psd2 令牌"| PS5
  PS5 -->|"3. RC8 自动检查与合并<br/>POST /api/device/merge"| API["EdgeOne 云函数 & 存储"]
  PS5 -->|"4. POST /api/device/cover/check<br/>仅上传缺失游戏封面"| API
  API -->|"5. 实时投影 & 离线缓存"| PWA["iPhone 主屏幕 PWA<br/>白天 / 黑夜 / PS App"]
```

- **单向保护**：主机仅作为权威数据源上传游玩时长、奖杯与游戏列表，不会从云端下载写回存档或系统库。
- **账号归属**由配对时确认的 PSStats 注册账号决定。重新配对同一账号可以继续累计。网页端解绑后，原设备凭证失效。
- **增量去重**：C 端同步模块 (`tv_app/src/cloud_sync.c`) 缓存上次成功上传的 SHA-256；轮询周期内游玩数据未变化时不发起完整上传，减少主机功耗与网络开销。
- **按需传图**：同步完游戏列表后，主机先批量提交本地封面哈希列表至 `/api/device/cover/check`，服务器返回缺失项后再上传对应封面资源。

### 3. 软破重启、入口位置与自启

- 媒体栏的 `PSStats` 图标打开本机页面。插件不设运行时限，关闭页面后仍会检查更新。同一局域网也可访问 `http://<PS5局域网IP>:7788/health` 查看版本、PID 和绑定状态。端口占用时用启动通知中的端口（7789 或 7790）。访问 `/quit` 可停止插件。
- 已绑定的用户启动后会直接同步。首次使用时请打开配对页扫码。请保留设备绑定文件和所有 `playclock-*` 计时文件，避免同时运行多个版本。

**越狱后自动加载**（选一种，避免重复加载）：

1. 使用 Y2JB 文件列表时，把 ELF 放在内置硬盘的 `/data/ps5_autoloader/`。在同目录的 `autoload.txt` 保留原有条目，另起一行写 `psstats-connect.elf`，大小写须一致。如已使用 USB 根目录的 `ps5_autoloader/` 或当前应用专用的 `ps5_autoloader_<TITLE_ID>/`，请更新实际生效的那一份。[Y2JB 配置说明](https://github.com/itsPLK/ps5-y2jb-autoloader#how-to-use)
2. 使用 Payload Manager 的用户可从 USB 导入新 ELF，将它加入 **Autoload** 列表并保存。下次越狱流程启动 Manager 时会加载列表。已有这种设置时，直接更新列表对应的 ELF；新增 Y2JB 文本配置会改变 Manager 的默认启动方式。[Payload Manager 说明](https://github.com/itsPLK/ps5-payload-manager#autoload)

elfldr 将插件作为独立进程加载。只要进程存活，玩游戏和回主页后都会按约 15 分钟的周期读取主机已写入的时长和奖杯。部分记录可能要等游戏退出才更新。尚未在实机验证不同固件的游戏切换和待机恢复；若系统结束进程，回主页本身不会拉起它，下次运行已配置的 Autoloader 才会再次启动。[elfldr 进程说明](https://github.com/ps5-payload-dev/elfldr)

- **兼容防 ban / 防升级 DNS（`127.0.0.1` / `127.0.0.2`）**：**不会修改 PS5 系统 DNS 设置**，不会放行索尼或 PSN 任何域名，主机的防升级 / 防 ban 拦截配置保持完全有效；当系统 DNS 拒绝解析 `ps.metrolabs.mobi`（如 `dns_0x8041013d`）时，插件仅在自身进程内通过公共 DNS 与 HTTP-DNS 解析本站域名并校验 TLS 证书，同时兼容离线复位主机偏旧的系统时钟。

---

## 界面预览

以下画面均截取自测试账号（`User1` 与 `OrbitQA-adeb9719`），对应线上三套主题与卡片结构：

| 最近游戏与外显四档奖杯 | 单款游戏奖杯筛选 |
| :---: | :---: |
| <img src="./docs/images/recent-games.png" width="280" alt="最近游戏卡片外显时长与四档奖杯"> | <img src="./docs/images/game-trophies.png" width="280" alt="游戏详情与奖杯状态筛选"> |
| **PlayStation App 复刻主题** | **黑夜主题与个人资料页** |
| <img src="./docs/images/playstation-theme.png" width="280" alt="PlayStation App 复刻主题"> | <img src="./docs/images/profile-dark.png" width="280" alt="黑夜主题个人资料页"> |

---

## 构建与测试

<details>
<summary>目录结构（点击展开）</summary>

| 目录 | 用途 |
| --- | --- |
| `server/` | 静态 PWA（`app.js`、`appearance.js`、`i18n.js`、12 国语言包）与 EdgeOne `cloud-functions/`、`lib/` 后端逻辑 |
| `tv_app/` | PS5 原生电视配对界面、二维码生成及每 15 分钟后台增量同步 ELF 源码 |
| `companion/` | 独立电视展示 UI 样式与 C 语言设备配对 / 档案解析模块 |
| `payload/` | 主机本地档案与奖杯采集、TLS/HTTP2 传输层 |
| `stage1/` | 早期电视配对入口与测试页面 |
| `out/` | 预构建 ELF 与 `.sha256` 校验产物 |
| `tools/` · `tests/` | 工具链初始化、ELF 校验、夹具生成与集成测试脚本 |
| `docs/` | 仓库横幅、操作演示视频/动图与测试账号界面截图 |

</details>

<details>
<summary>运行服务端测试与构建公开站点资源</summary>

需要 Node.js 20+（开发机推荐 Node 24）：

```bash
# 运行 server 单元与接口契约测试
cd server
npm ci --include=dev
node --test test/*.test.mjs

# 在 server 目录构建 PWA 资源，输出到 public/
node tools/build_public.mjs
```

也可访问 `?demo=1` 查看内置的本地示例数据，无需连接 PS5 主机即可预览所有页面与主题切换效果。

部署步骤与构建依赖见[服务端说明](server/README.md)。

</details>

<details>
<summary>编译与验证 PS5 原生 ELF</summary>

依赖 [PS5 Payload SDK](https://github.com/ps5-payload-dev/sdk)（需设置 `PS5_PAYLOAD_SDK` 环境变量）、主机 C 编译器和 Python 3。首次编译请按[构建依赖说明](./tv_app/BUILD.md)准备 BearSSL、SQLite 和 miniz。

```bash
# 运行主机端单元测试
make -C tv_app host-test

# 交叉编译 PS5 ELF（输出 out/psstats-v0.3.3.elf 与 .sha256）
make -C tv_app

# 构建完成后校验产物
(cd tv_app && sha256sum -c ../out/psstats-v0.3.3.elf.sha256)
```

</details>

---

## 开源协议

- 仓库主体代码采用 [MIT License](./LICENSE) 开源（Copyright © 2026 LU YONGCHONG）。
- `tv_app/` 与 `companion/` 中嵌入的第三方组件遵循各自原始许可协议（包含 [cJSON](./server/downloads/cJSON.LICENSE.txt) MIT 协议及 [GPL-3.0-or-later](./LICENSES/GPL-3.0-or-later.txt)）。
