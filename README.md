# 三角谎言

2–6 人社交推理 + 语音 + 投票网页游戏。Three.js 3D 牌桌场景（球头火柴人围坐、提示卡飞入牌堆、领奖台）、SQLite 持久化、云下发密文管线。每轮展示 4 条陈述，其中 1 条是编造的；语音讨论后投票找出谎言，猜对 +1 分，猜错不扣分。

## 本地运行

需要 Node.js >= 22.5（使用内置 `node:sqlite`，无需编译原生依赖）。

```bash
npm install
npm start
# 打开 http://localhost:3000
```

2 个浏览器标签页即可开局（localhost 允许麦克风；公网需 HTTPS）。

开发模式：`npm run dev`；题库修改：编辑 `server/data/questions.source.json`，再运行 `npm run pack:questions`；前端源码修改：编辑 `src-client/`，再运行 `npm run build:cloud`。

## 目录结构

```
triangle-lies/
├── package.json / package-lock.json / .env.example / README.md / .gitignore
├── .github/workflows/deploy-pages.yml   GitHub Pages 自动部署
├── public/                  部署产物：只有壳 + 密文，无业务明文
│   ├── index.html           极简壳，加载 loader.js
│   ├── loader.js            拉取密文、文件比对、内存解密并注入
│   └── cloud/bundle.json    gzip + AES-256-GCM 密文包（HTML/CSS/JS）
├── server/                  Node.js 后端
│   ├── index.js             HTTP 接口与 WebSocket 入口
│   ├── room.js              房间、阶段计时、跳过、提前结束、投票、计分
│   ├── questions.js         题库解码、抽题与答案过滤
│   ├── db.js                SQLite 持久化
│   ├── cloud.js             云下发：密钥、密文清单、文件比对、开局票据
│   ├── debug.js             本地调试接口与模拟机器人
│   └── data/
│       ├── questions.source.json  可读题库源（唯一编辑入口）
│       ├── questions.json         混淆题库（运行时读取）
│       ├── bundle-manifest.json   密文包指纹与签名
│       └── game.sqlite            SQLite 数据库（自动生成，git 忽略）
├── scripts/
│   ├── build-cloud.js      构建密文包（混淆 + gzip + AES-GCM + 指纹）
│   ├── pack-questions.js   生成混淆题库
│   ├── test-cloud.js       校验云密文管线
│   ├── e2e-test.js         端到端协议测试
│   └── e2e-features.js     新功能端到端测试（2 人开局/提示卡/提前结束/休息室）
├── src-client/              前端明文源码（仅本地构建用，git 忽略，不部署）
│   ├── index.html
│   ├── css/style.css
│   ├── js/{app,stage,webrtc}.js
│   └── vendor/three.*.js
└── local-tools/
    └── debug-console.html   本地独立调试台（git 忽略，仅本机访问）
```

## 上传 GitHub 与部署

### 1. 上传仓库

`.gitignore` 已排除 `node_modules/`、`src-client/`（明文源码）、`local-tools/`（本地调试台）、`server/data/.bundle-key`（密钥）、`*.sqlite`。只提交 `server/`、`public/`、`scripts/`、`package*.json`、`.github/`、`README.md`、`.env.example`。

```bash
git init
git add .
git commit -m "init triangle-lies"
git branch -M main
git remote add origin https://github.com/<用户名>/<仓库>.git
git push -u origin main
```

> 首次上传前先 `npm run build:cloud`，确保 `public/cloud/bundle.json` 与 `server/data/bundle-manifest.json` 是最新构建产物。它们不含明文源码。

### 2. 后端：Render（或 Railway）

- New → Web Service → 连仓库
- Runtime: Node 22 或 24；Build: `npm install`；Start: `npm start`；Health Check: `/config`
- Environment：
  - `BUNDLE_KEY` = 本机 `server/data/.bundle-key` 内容（64 位十六进制，必须与构建密文时的密钥一致）
  - `ALLOW_ORIGIN` = `https://<用户名>.github.io`（或 `*`）
  - `DEBUG_ENABLED` = `false`（云端不开放调试接口）
- 部署后确认 `https://<后端>/config` 返回 200。

### 3. 前端：GitHub Pages

- 仓库 Settings → Pages → Build and deployment 选 **GitHub Actions**
- Settings → Secrets and variables → Actions → Variables 新增 `API_BASE = https://<后端地址>`
- 推送 `main` 后 workflow 自动发布 `public/` 并注入后端地址
- 打开 `https://<用户名>.github.io/<仓库>/`；首页也可手动填后端地址并点「应用」

### 4. 本地调试台（不部署）

仅本机启动 `npm start` 后访问 `http://127.0.0.1:3000/local-tools/debug-console.html`；`/debug/*` 仅接受 `127.0.0.1 / ::1`。

## 云下发密文管线

1. `npm run build:cloud`：读取 `src-client/` → 去注释/压缩 → gzip → AES-256-GCM → `public/cloud/bundle.json` + `server/data/bundle-manifest.json`（每文件 SHA-256 与总签名 `sig`）。
2. 打开页面：`loader.js` 拉 `/cloud/key`、`/cloud/sig`、`/cloud/manifest` → `/cloud/verify` 比对签名 → 签发一次性 `nonce`。
3. 解密注入：HTML 骨架、CSS、JS 全部在内存解密（JS 以 blob 模块加载，不落磁盘、Sources 看不到业务明文）。
4. 开局门禁：`/ws start` 必须带比对通过后的 `nonce`，否则服务端拒绝开局。
5. 密钥：`server/data/.bundle-key`（本地生成，git 忽略）；部署时用 `BUNDLE_KEY` 环境变量提供同一把密钥。

## 对局规则

- **最少 2 人即可开局**（`MIN_PLAYERS=2`，服务端强制不低于 2）。
- **玩家专属颜色**：每人一个颜色（6 色轮转），提示卡、聊天、玩家名牌、3D 火柴人统一使用。
- **提示卡**：左下角默认「提示卡入牌堆」模式，发送后以你的专属颜色生成实体卡飞入牌桌中央牌堆，并同步进入本局聊天/复盘记录；可切到「文字讨论」发普通消息。
- **聊天与复盘**：左下角聊天栏保留本局全部消息；「复盘」按钮打开本局完整消息记录。
- **提前结束**：对局中任意玩家可发起「提前结束」，超过半数（`> 总人数/2`）同意即进入休息室；可再次点击撤回自己的票。
- **休息室与领奖台**：打满全部轮次或提前结束进入休息室，3D 场景切到领奖台，积分第一的玩家站上 1 号台（二、三名站两侧）；可选择「再来一局」或「离开」。

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` / `HOST` | 监听端口与地址 | 3000 / 0.0.0.0 |
| `WS_PATH` | WebSocket 路径 | /ws |
| `API_BASE` | 后端对外地址（同源留空） | 空 |
| `ALLOW_ORIGIN` | CORS 允许来源 | `*` |
| `DB_PATH` | SQLite 数据库路径 | ./server/data/game.sqlite |
| `DEBUG_ENABLED` | 调试接口开关（仅本机可访问） | true |
| `BUNDLE_KEY` | 云下发密文包密钥（64 位十六进制） | 读本地密钥文件 |
| `CONFIG_VERSION` / `QUESTIONS_VERSION` | 云下发版本号，支持 `?since=` 增量 | 1 |
| `QUESTIONS_FILE` | 混淆题库路径 | ./server/data/questions.json |
| `ICE_SERVERS` | WebRTC STUN/TURN JSON（前端下发） | 公共 STUN |
| `DISCUSS_MS` / `VOTE_MS` / `SKIP_WINDOW_MS` / `REVEAL_MS` | 各阶段时长 | 30000 / 20000 / 3000 / 6000 |
| `MIN_PLAYERS` / `MAX_PLAYERS` / `ROUNDS` / `AUTO_SKIP_AFTER` | 人数/轮数/自动跳过阈值 | 2 / 6 / 5 / 4 |

## 数据库表

`rooms` / `players` / `rounds` / `votes` / `messages` / `events` / `cloud_verifications`：房间与玩家状态、每轮题目与答案索引、投票及得分、聊天原文与过滤标记、全量事件流水、云比对记录。讨论/投票阶段服务端 `state` 不下发 `fakeIndex`。

## 接口与协议

- `GET /config` → 房间与流程配置、WebSocket 路径、ICE 服务器、API 地址
- `GET /questions?v=N` / `GET /questions?since=N` → 混淆题库，**不含 `fakeIndex` / `_f`**
- `GET /cloud/key` / `/cloud/sig` / `/cloud/manifest` / `/cloud/bundle`、`POST /cloud/verify` → 云下发密文与文件比对
- WebSocket (`/ws`)：`create` / `join` / `rejoin` / `state` / `start` / `restart` / `mic` / `deaf` / `chat` / `skip` / `objectSkip` / `forceSkip` / `earlyEnd` / `cancelEarlyEnd` / `vote` / `signal`
- 聊天文字按假陈述独有片段过滤为 `***`；语音走 WebRTC 点对点不过滤。

## 本地调试台（独立文件，不部署）

`local-tools/debug-console.html`，仅本机可访问；支持房间状态、SQLite 只读 SQL、模拟玩家、强制切阶段、事件日志。HTTP 接口：`GET /debug/status`、`GET /debug/room/:code`、`POST /debug/sql`、`POST /debug/action`、`GET /debug/log`、`POST /debug/toggle`。

## 测试

```bash
npm test          # 协议端到端 + 云密文管线 + 新功能
npm run build:cloud
```
