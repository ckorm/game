'use strict';
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const { RoomManager, DEFAULT_CONFIG } = require('./room');
const { getQuestions } = require('./questions');
const db = require('./db');
const debug = require('./debug');
const cloud = require('./cloud');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC = path.join(__dirname, '..', 'public');
const QUESTIONS_FILE = process.env.QUESTIONS_FILE || path.join(__dirname, 'data', 'questions.json');
const CONFIG_VERSION = Number(process.env.CONFIG_VERSION || 1);

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

// CORS：前端静态托管到 GitHub Pages 时仍可调用后端 API / WebSocket
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '*';
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', ALLOW_ORIGIN);
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const serverCfg = {
  minPlayers: Math.max(2, Number(process.env.MIN_PLAYERS || DEFAULT_CONFIG.minPlayers)),
  maxPlayers: Number(process.env.MAX_PLAYERS || DEFAULT_CONFIG.maxPlayers),
  discussMs: Number(process.env.DISCUSS_MS || DEFAULT_CONFIG.discussMs),
  voteMs: Number(process.env.VOTE_MS || DEFAULT_CONFIG.voteMs),
  skipWindowMs: Number(process.env.SKIP_WINDOW_MS || DEFAULT_CONFIG.skipWindowMs),
  revealMs: Number(process.env.REVEAL_MS || DEFAULT_CONFIG.revealMs),
  rounds: Number(process.env.ROUNDS || DEFAULT_CONFIG.rounds),
  autoSkipAfter: Number(process.env.AUTO_SKIP_AFTER || DEFAULT_CONFIG.autoSkipAfter),
};

const manager = new RoomManager(serverCfg);
const questionsRaw = () => JSON.parse(fs.readFileSync(QUESTIONS_FILE, 'utf8'));

// 云下发配置
app.get('/config', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.json({
    v: CONFIG_VERSION,
    minPlayers: serverCfg.minPlayers,
    maxPlayers: serverCfg.maxPlayers,
    discussMs: serverCfg.discussMs,
    voteMs: serverCfg.voteMs,
    skipWindowMs: serverCfg.skipWindowMs,
    revealMs: serverCfg.revealMs,
    rounds: serverCfg.rounds,
    wsPath: process.env.WS_PATH || '/ws',
    apiBase: process.env.API_BASE || '',
    iceServers: process.env.ICE_SERVERS || '',
  });
});

// 云下发题库：字段混淆，且不含 _f（答案索引）；带版本号可增量
app.get('/questions', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  const raw = questionsRaw();
  const version = Number(process.env.QUESTIONS_VERSION || raw._v || 1);
  const since = Number(req.query.since || 0);
  if (since >= version) {
    return res.json({ v: version, upToDate: true, n: raw._n || 0 });
  }
  const d = (raw._d || []).map((q) => ({ _i: q._i, _c: q._c, _s: q._s }));
  res.json({ v: version, upToDate: false, n: d.length, d });
});

// 本地调试工具与独立调试台文件：仅本机访问，不随 public/ 发布到 GitHub Pages
// 云下发密文管线（文件比对 + 开局票据）
app.use('/cloud', cloud.router);

if (process.env.DEBUG_ENABLED !== 'false') {
  app.use('/debug', debug.init(manager));
  app.get('/local-tools/debug-console.html', (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || '';
    if (!(ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1')) return res.status(404).end();
    res.sendFile(path.join(__dirname, '..', 'local-tools', 'debug-console.html'));
  });
}

app.use(express.static(PUBLIC, { index: 'index.html' }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: process.env.WS_PATH || '/ws' });

function uid() {
  return crypto.randomUUID();
}

function safeSend(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (_) {}
  }
}

wss.on('connection', (ws) => {
  let roomCode = null;
  let playerId = null;

  ws.on('message', (buf) => {
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch (_) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    switch (msg.t) {
      case 'create': {
        const room = manager.create();
        const id = uid();
        const p = room.addPlayer(id, msg.name, ws);
        roomCode = room.code;
        playerId = id;
        safeSend(ws, { t: 'joined', code: room.code, id, you: id });
        room.broadcastState();
        break;
      }
      case 'join': {
        const room = manager.get(msg.code);
        if (!room) return safeSend(ws, { t: 'error', msg: '房间不存在' });
        const id = uid();
        const p = room.addPlayer(id, msg.name, ws);
        if (!p) return safeSend(ws, { t: 'error', msg: '房间已满或游戏已开始' });
        roomCode = room.code;
        playerId = id;
        safeSend(ws, { t: 'joined', code: room.code, id, you: id });
        room.broadcastState();
        break;
      }
      case 'rejoin': {
        const room = manager.get(msg.code);
        if (!room) return safeSend(ws, { t: 'error', msg: '房间不存在' });
        const p = room.players.get(msg.id);
        if (!p) return safeSend(ws, { t: 'error', msg: '玩家记录不存在' });
        p.ws = ws;
        p.online = true;
        db.upsertPlayer(room, p);
        roomCode = room.code;
        playerId = p.id;
        safeSend(ws, { t: 'joined', code: room.code, id: p.id, you: p.id });
        room.broadcastState();
        break;
      }
      case 'state': {
        const room = manager.get(roomCode);
        if (room && playerId) safeSend(ws, room.stateFor(playerId));
        break;
      }
      case 'start': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const nonce = String(msg.nonce || '');
        const verified = cloud.consume(nonce, cloud.readManifest().sig);
        const r = room.start(playerId, verified);
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      case 'restart': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const r = room.restart(playerId);
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      case 'mic': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const p = room.players.get(playerId);
        if (!p) return;
        p.mic = !!msg.on;
        if (p.mic) p.spokeThisRound = true;
        db.upsertPlayer(room, p);
        room.broadcastState();
        break;
      }
      case 'deaf': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const p = room.players.get(playerId);
        if (!p) return;
        p.deaf = !!msg.on;
        db.upsertPlayer(room, p);
        db.logEvent(room.code, 'audio', playerId, { mic: p.mic, deaf: p.deaf });
        room.broadcastState();
        break;
      }
      case 'chat': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const r = room.chat(playerId, msg.text, msg.kind === 'prompt' ? 'prompt' : 'chat');
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      case 'skip': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const r = room.requestSkip(playerId);
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      case 'objectSkip': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const r = room.objectSkip(playerId);
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      case 'earlyEnd': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const r = room.voteEarlyEnd(playerId);
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      case 'cancelEarlyEnd': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const r = room.cancelEarlyEnd(playerId);
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      case 'forceSkip': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const r = room.forceSkip(playerId);
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      case 'vote': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        const r = room.vote(playerId, msg.choice);
        if (!r.ok) safeSend(ws, { t: 'error', msg: r.msg });
        break;
      }
      // WebRTC 信令：仅转发给房间内其他在线玩家，附带发送者 id
      case 'signal': {
        const room = manager.get(roomCode);
        if (!room || !playerId) return;
        for (const p of room.players.values()) {
          if (p.online && p.id !== playerId && (!msg.to || p.id === msg.to)) {
            safeSend(p.ws, { t: 'signal', from: playerId, to: p.id, data: msg.data });
          }
        }
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', () => {
    const room = manager.get(roomCode);
    if (room && playerId) {
      room.removePlayer(playerId);
      room.broadcastState();
    }
  });
});

setInterval(() => manager.cleanup(), 5 * 60 * 1000).unref();

server.listen(PORT, HOST, () => {
  console.log(`三角谎言服务已启动: http://localhost:${PORT}`);
  console.log(`题库数量: ${getQuestions().length}; 房间配置:`, serverCfg);
});
