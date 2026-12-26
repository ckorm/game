'use strict';
// 本地调试接口：仅允许本机回环地址访问，不随 GitHub Pages 前端发布
const express = require('express');
const db = require('./db');
const { getQuestions } = require('./questions');

const router = express.Router();
const state = { enabled: true, bots: new Map(), log: [], maxLog: 200 };

function isLocal(req) {
  const ip = req.ip || req.socket?.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}
function record(type, data) {
  state.log.push({ t: Date.now(), type, data });
  if (state.log.length > state.maxLog) state.log.shift();
}

function init(manager) {
  router.use((req, res, next) => {
    if (!state.enabled) return res.status(403).json({ error: '调试接口已关闭' });
    if (!isLocal(req)) return res.status(403).json({ error: '调试接口仅允许本机访问' });
    next();
  });

  router.get('/status', (req, res) => {
    res.json({
      enabled: state.enabled,
      serverTime: Date.now(),
      rooms: Array.from(manager.rooms.values()).map((r) => ({
        code: r.code, phase: r.phase, round: r.round, rounds: r.cfg.rounds,
        players: r.playerList.length, online: r.onlinePlayers.length,
        hostId: r.hostId, phaseEndsAt: r.phaseEndsAt,
        questionId: r.current?.id || null,
        fakeIndex: r.phase === 'reveal' ? r.current?.fakeIndex : null,
      })),
      db: db.stats(), bots: state.bots.size, questionCount: getQuestions().length,
    });
  });

  router.get('/room/:code', (req, res) => {
    const r = manager.get(req.params.code);
    if (!r) return res.status(404).json({ error: '房间不存在' });
    res.json({
      code: r.code, phase: r.phase, round: r.round, hostId: r.hostId,
      phaseEndsAt: r.phaseEndsAt,
      current: r.current ? {
        id: r.current.id, category: r.current.category,
        statements: r.current.statements, fakeIndex: r.current.fakeIndex,
      } : null,
      votes: Object.fromEntries(r.votes),
      players: r.playerList.map((p) => ({
        id: p.id, name: p.name, online: p.online, mic: p.mic, deaf: p.deaf,
        score: p.score, spokeThisRound: p.spokeThisRound,
        silentRounds: p.silentRounds, autoSkip: p.autoSkip, color: p.color,
      })),
      skipRequest: r.skipRequest, chatLog: r.chatLog,
    });
  });

  router.post('/sql', (req, res) => {
    try {
      const result = db.queryReadOnly(req.body?.sql || "SELECT name FROM sqlite_master WHERE type='table'");
      res.json({ ok: true, ...result });
    } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });

  router.post('/action', (req, res) => {
    const { action, code, playerId, text, name } = req.body || {};
    const r = manager.get(code);
    if (action !== 'remove-bots' && action !== 'clear-rooms' && !r) {
      return res.status(404).json({ error: '房间不存在' });
    }
    switch (action) {
      case 'force-discuss': r.setPhase('discuss', r.cfg.discussMs); record('force-discuss', { code }); return res.json({ ok: true });
      case 'force-vote':
        if (r.phase === 'discuss') r.enterVote('调试台强制进入投票');
        else r.setPhase('vote', r.cfg.voteMs);
        record('force-vote', { code }); return res.json({ ok: true });
      case 'force-reveal': if (r.phase === 'vote') r.enterReveal(); record('force-reveal', { code }); return res.json({ ok: true });
      case 'force-next': if (['discuss','vote','reveal'].includes(r.phase)) r.nextRound(); record('force-next', { code }); return res.json({ ok: true });
      case 'force-lounge': r.enterLounge(); record('force-lounge', { code }); return res.json({ ok: true });
      case 'notice': r.broadcast({ t: 'notice', text: text || '[调试] 测试公告', kind: 'debug' }); record('notice', { code, text }); return res.json({ ok: true });
      case 'kick': if (playerId) r.removePlayer(playerId); r.broadcastState(); record('kick', { code, playerId }); return res.json({ ok: true });
      case 'create-bot': {
        const WebSocket = require('ws');
        const proto = (req.secure || req.headers['x-forwarded-proto'] === 'https') ? 'wss:' : 'ws:';
        const wsUrl = `${proto}//${req.headers.host}${process.env.WS_PATH || '/ws'}`;
        const ws = new WebSocket(wsUrl);
        const botId = 'bot-' + Math.random().toString(36).slice(2, 10);
        const bot = { id: botId, ws, code, phase: 'join', name: name || '机器人' + (state.bots.size + 1) };
        state.bots.set(botId, bot);
        ws.on('open', () => ws.send(JSON.stringify({ t: manager.get(code)?.phase === 'waiting' ? 'join' : 'rejoin', code, id: botId, name: bot.name })));
        ws.on('message', (buf) => {
          let m; try { m = JSON.parse(buf.toString()); } catch (_) { return; }
          if (m.t === 'joined') {
            bot.id = m.you; bot.phase = 'ready';
            state.bots.delete(botId); state.bots.set(bot.id, bot);
            record('bot_join', { code, id: bot.id, name: bot.name });
          } else if (m.t === 'state' && bot.phase === 'ready') {
            if (m.phase === 'vote' && m.myVote === null) {
              ws.send(JSON.stringify({ t: 'vote', choice: Math.floor(Math.random() * 4) }));
            } else if (m.phase === 'discuss' && Math.random() < 0.2) {
              ws.send(JSON.stringify({ t: 'chat', text: '我怀疑第' + (Math.floor(Math.random() * 4) + 1) + '条不太对劲' }));
            }
          }
        });
        ws.on('close', () => { state.bots.delete(bot.id); });
        record('bot_create', { code, id: bot.id, name: bot.name });
        return res.json({ ok: true, id: bot.id, name: bot.name });
      }
      case 'remove-bots':
        for (const bot of state.bots.values()) if (!code || bot.code === code) { try { bot.ws.close(); } catch (_) {} }
        record('remove_bots', { code }); return res.json({ ok: true });
      case 'clear-rooms':
        for (const [k, room] of manager.rooms.entries()) {
          if (!code || k === code) {
            room.clearTimer();
            for (const p of room.playerList) { try { p.ws?.close(); } catch (_) {} }
            manager.rooms.delete(k);
          }
        }
        record('clear_rooms', { code }); return res.json({ ok: true });
      default: return res.status(400).json({ error: '未知 action: ' + action });
    }
  });

  router.get('/log', (req, res) => {
    res.json({ memory: state.log.slice().reverse(), db: db.all('SELECT * FROM events ORDER BY id DESC LIMIT ?', [Number(req.query.limit || 50)]) });
  });
  router.post('/toggle', (req, res) => { state.enabled = req.body?.enabled !== false; res.json({ enabled: state.enabled }); });
  return router;
}

module.exports = { init, router, state };
