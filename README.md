# TX-5DR POTA 追台助手

面向 **OpenWebRX+ 远程电台（TX-5DR 面板）** 的 **POTA 追台桌面工具**。本地运行、零遥测、无后端。连接你的远程电台面板，从 **pota.app 实时 spot** 中筛选当前频率与其它频率的 POTA 目标，自动追台、切换频率（QSY）并呼叫；检测到通联完成后自动标记已通联。

> ⚠️ **重要警告：本工具涉及自动追台 / QSY 切频 / 自动呼叫等频率机器人功能。**
> 请务必遵守你所在国家/地区的无线电法规、业余电台操作规范，以及远程电台所在台的许可要求；
> **谨慎使用、合理使用**，避免对频率造成干扰或违反规定。使用本工具产生的任何责任与后果由使用者自行承担。



---

## 功能

### 连接
- 粘贴远程电台面板地址（RSP 链接），如 `https://your-radio.example:PORT`（FRP 转发）或 `http://your-radio.example:PORT`（局域网）。
- 登录：**账号 + 密码**，或 **访问令牌（Token）**。提供连接预设（局域网 / FRP 转发地址）。
- 凭证**只在运行时由界面输入**，不写盘、不写库、不上传。

### POTA Spot（pota.app 实时）
- 自动从 `https://api.pota.app/spot` 拉取（已实测可达 800+ 条）。
- 按 **当前频率** / **其它频率** 分区分展示：呼号、公园名、参考号、频率、模式。
- **筛选**（当前 + 其它频率通用）：**波段 / 模式 / 国家 / 呼号**。
- 波段划分：**你手动选的主波段即视为"当前频率"区**（如选 40m，则 7MHz 的台都在"当前频率"区）；未选波段时按面板实际频率判断。
- spot 报 **QRT** 后，该呼号与公园**同步从列表移除**。

### 自动通联（追台）
1. 点某一 spot 的 **方格（加对号）** → 进入"追台"。
2. 软件将目标呼号**加入面板追台队列**（面板 standard-qso 插件自动按 FT8 时序呼叫、交换信号报告、QSY）。
3. 当前频率**连续 2 个时序无发射**（空闲）→ 自动切换频率追台。
4. 有 spot 但当前频率**未出现 POTA 电台** → 提示"请检查时序和查看传播"。
5. 当前频率解出 POTA 电台 → 提示"可直接呼叫"。

### 通联完成态
- 对方报 **73 / RR73**（或识别到通联确认）后，该呼号的方格变为"**● 已通联**"标记，并统计已通联数量。

### 自动呼叫开关
- 顶部"自动呼叫"开关，**默认关闭**（防止误发射）。开启后解到当前频率的 POTA 台会调用面板自动呼叫；关闭时主动取消残留呼叫。

### RX 静默处理
- 软件内部读取 RX 解码用于自动通联判断，但**不在界面展示解码行**；界面聚焦 spot 列表与追台。

---

## 目录结构

```
POTA/
├── src/
│   ├── main.js                 # Electron 主进程：窗口 + IPC + 追台引擎心跳 + spot 轮询 + 电台状态检测
│   ├── preload.js              # 安全 IPC 桥（contextIsolation，不开放 Node）
│   ├── config.js               # 连接预设加载器
│   ├── config/
│   │   └── default.json        # 默认配置（局域网地址占位，可提交仓库）
│   ├── core/
│   │   ├── tx5dr-client.js     # 与 TX-5DR 通信：登录(JWT) / WS 鉴权握手 / 解码流 / REST 切频 / 追台队列 / 呼叫
│   │   ├── decode-parser.js    # WSJT 解码解析：呼号提取 / POTA / CQ 识别 / QRZ 报告
│   │   ├── pota-spot.js        # pota.app spot 拉取 + 规范化（frequency 单位 kHz）
│   │   ├── hunt-engine.js      # 追台状态机 + QSO 通联完成检测（73/RR73 → 已通联）
│   │   └── countries.js        # 国家/地区码表（ISO + POTA 呼号前缀）
│   ├── renderer/
│   │   ├── index.html          # 单栏 UI（当前频率 + 其它频率 + 筛选 + 状态条）
│   │   ├── renderer.js         # 前端逻辑：连接 / spot 渲染 / 筛选 / 方格追台 / 电台警告
│   │   └── assets/style.css    # 样式
│   └── release-extra/使用说明.txt  # 开源版附带的中文说明（打包进产物）
├── test/
│   ├── test-decode-parser.js   # 解码解析器测试
│   ├── test-hunt-engine.js     # 追台状态机 + QSO 检测测试
│   └── lint-runner.mjs         # 语法检查（所有 JS，相对路径可随项目迁移）
├── build.js                    # 绿色版(Electron 免安装)打包脚本
├── package.json                # 版本 / 启动脚本 / 依赖
├── docs/                       # 文档（可选）
└── data/                       # 运行数据（.gitignore 排除）
```

---

## 安装与运行（开发）

```bash
cd POTA
npm install
npm start            # 需要 node >= 22；Electron 二进制由 npmmirror 镜像提供
```

> 中国大陆环境：npm registry 请使用镜像 `--registry=https://registry.npmmirror.com`，Electron 二进制走 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

## 版本与下载（Windows 绿色版）

> 绝大多数用户**无需自己打包**，直接下载打包好的绿色版即可：

**前往本仓库的 [Releases](https://github.com/ba4ihb/Tx5dr-pota-hunter/releases) 页面，下载最新版的 `POTA追台助手-开源版.zip`，解压后双击 `POTA追台助手-开源版.exe` 即可运行（免安装、免 Node、免依赖）。**

> Windows 可能提示"未知发布者"，属 Electron 默认签名现象，点"仍要运行"即可。首次运行建议先用官网杀毒软件扫描。

## 从源码打包（开发者）

```bash
cd POTA
npm install
npm start          # 开发运行，需要 Node >= 22
node build.js      # 打包绿色版到 release/
```

绿色版组成：`resources/app/` 下放应用（package.json + src + node_modules/ws + 配置），Electron 启动时优先加载 `resources/app/`。打包脚本对 Windows 做了健壮的目录删除（重试 + 去只读属性 + cmd rmdir 兜底 + 多次尝试，应对 EPERM / 文件被占用）。

| 产物 | 可执行文件 | 内置默认地址 | 呼号 |
|---|---|---|---|
| `POTA-Open`（绿色版） | `POTA追台助手-开源版.exe` | 局域网地址 | MYCALL（占位，运行时填） |

开源版默认地址为局域网占位，呼号 `MYCALL`，密码留空运行时填。所有凭证/站点地址均由用户在界面输入，不写盘、不提交。

> 分发方式：整目录拷贝（绿色文件夹，免安装）。**务必先关闭正在运行的旧应用再打开新包**——残留进程会锁住目录并显示旧界面。

---
## 配置与隐私（开源注意）

- **凭证**：账号/密码/令牌仅在运行时由界面输入，**不写盘、不写库、不上传**。
- 项目目录下的 `data/`、`*.pem`、`*.p12`、`.env` 等一律被 `.gitignore` 排除。
- 发布到公开仓库前，把配置中的**真实电台地址与令牌替换为占位符**：
  - `https://your-radio.example:PORT`
  - `YOUR_TOKEN_HERE`
- 本工具不采集、不上传任何个人信息，也不向第三方发送遥测。

---

## 协议说明（与 TX-5DR / OpenWebRX+ 实测确认）

对接面板遵循 **OpenWebRX+（luarvique/openwebrx）** 公开协议，经真实面板（your-frp-radio.example:PORT）实测确认：

- **消息格式**：`{ type, timestamp, data, id? }`（**不是** `{ type, params }`）。发/收均用此结构。
- **WS 鉴权 + 握手时序**（必须按序）：
  1. 连上 WS（`?token=<jwt>&operatorId=<id>`）→ 服务器回 `authRequired`
  2. 客户端发 `authToken`（data 带 `jwt`）→ 服务器回 `authResult`（success / role / label / operatorIds）
  3. 客户端发 `clientHandshake`（data 带 `clientInstanceId` ≥1 字符）→ 服务器回 `serverHandshakeComplete`
  4. 之后才能 `setClientSelectedOperator` / `startOperator` / 切频 / 追台
- **REST 接口**（Bearer JWT）：
  - `POST /api/auth/login-password`（body `{username,password}`）→ `{jwt, role}`
  - `GET /api/operators`（呼号字段 `myCallsign`）
  - `POST /api/radio/frequency`（body `{frequency: <Hz>}`）→ **切频唯一正确接口**（必须带 `/api` 前缀）
- **关键 WS 消息**：
  - 解码：`slotPackUpdated`（data.frames[]，FT8/FT4）
  - 频率/模式：`frequencyChanged` / `modeChanged`
  - 操作员：`operatorsList` / `operatorStatusUpdate`（`myCall` / `targetCall` / `isTransmitting`）
  - 追台：`operatorQueueEnqueue`（把目标加入面板 standard-qso 追台队列，面板自动 QSO+QSY）/ `operatorRequestCall`（立即呼叫）/ `operatorQueueClear`（取消）
  - 电台状态：`radioStatusChanged`（未连接时前端显示红色警告）
- **pota.app**：`https://api.pota.app/spot`，`frequency` 字段单位是 **kHz**（`14287` = 14.287MHz / 20m）。
- 不同实例可能存在字段差异；若对不上，请调整 `src/core/tx5dr-client.js` 中的字段映射。

### 波段频率表（实测自 TX-5DR bundle）

160m=1.8-2.0 / 80m=3.5-4.0 / 60m=5.0-5.5 / **40m=7.0-7.4** / 30m=10.1-10.2 / 20m=14.0-14.4 / 17m=18.068-18.17 / 15m=21.0-21.45 / 12m=24.89-25.0 / 10m=28-30 / 6m=50-54 / 2m=144-148 / 70cm=420-450（MHz）。

---

## 测试

```bash
node test/test-decode-parser.js   # 解码解析器
node test/test-hunt-engine.js     # 追台状态机 + QSO 通联检测
node test/lint-runner.mjs         # 语法检查（所有 JS）
```

---

## 常见问题

- **面板报"电台未连接"**（`tx5dr-waveloggate: 电台未连接`）：面板 RadioService 未连上真实电台硬件。此时软件能请求呼叫但无法真正发射。**请在 TX-5DR 面板端确认 Radio 已连上电台**（面板上应显示 connected）。这是面板/电台端配置问题，非软件 bug。
- **FT8 通联需要等时序**：完整 QSO（CQ→应答→信号报告→RR73→确认）需 15s×多个时序（约 1-3 分钟），且若目标正与其它台通联（不空闲），面板会等其空闲。勾选后请耐心等待，不是软件卡住。
- **面板未连接时界面警告**：软件会显示红色"⚠ 面板电台未连接"条，明确提示无法真正发射。
- **当前频率区为空**：未连接/未获取面板频率时，"当前频率"区可能为空；连接后（`frequencyChanged`）会按主波段正确划分。
- **多个操作员**：面板可同时有多个操作员（各自独立 FT8 线程）。选操作员用 `myCallsign` 匹配。

---

## License

MIT
