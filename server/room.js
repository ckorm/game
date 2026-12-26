'use strict';
const crypto = require('crypto');
const { createDeck, draw, buildFilter, shuffle } = require('./questions');
const db = require('./db');

const PLAYER_COLORS = ['#ff6ba8', '#5ce1e6', '#ffcf5c', '#8c7bff', '#3ee0a0', '#ff8a5c'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_CONFIG = {
  minPlayers: 2,
  maxPlayers: 6,
  codeLength: 6,
  discussMs: 30000,
  voteMs: 20000,
  skipWindowMs: 3000,
  revealMs: 6000,
  rounds: 5,
  autoSkipAfter: 4,
  questionVersion: 1,
};

function randomCode(len) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return s;
}

function now() { return Date.now(); }

class Room {
  constructor(code, config) {
    this.code = code;
    this.cfg = config;
    this.hostId = null;
    this.players = new Map(); // id -> player
    this.phase = 'waiting'; // waiting | discuss | vote | reveal | lounge
    this.round = 0;
    this.deck = null;
    this.current = null; // { id, category, statements, fakeIndex, filter }
    this.phaseEndsAt = 0;
    this.skipRequest = null; // { by, endsAt, objectors:[] }
    this.votes = new Map(); // playerId -> choice
    this.earlyEndVotes = new Set(); // 提前结束对局投票
    this.roundResult = null;
    this.chatLog = [];
    this.timer = null;
    this.createdAt = now();
    this.lastActivity = now();
  }

  get playerList() {
    return Array.from(this.players.values());
  }

  get onlinePlayers() {
    return this.playerList.filter((p) => p.online);
  }

  addPlayer(id, name, ws) {
    const existing = this.players.get(id);
    if (existing) {
      existing.ws = ws;
      existing.online = true;
      existing.name = name || existing.name;
      db.upsertPlayer(this, existing);
      db.logEvent(this.code, 'player_rejoin', id, { name: existing.name });
      return existing;
    }
    if (this.phase === 'lounge') return null;
    if (this.players.size >= this.cfg.maxPlayers) return null;
    const used = new Set(this.playerList.map(x => x.color));
    const color = PLAYER_COLORS.find(c => !used.has(c)) || PLAYER_COLORS[this.players.size % PLAYER_COLORS.length];
    const p = {
      id,
      name: String(name || '玩家').slice(0, 20),
      color,
      ws,
      online: true,
      mic: false,
      deaf: false,
      score: 0,
      spokeThisRound: false,
      silentRounds: 0,
      autoSkip: false,
      joinedAt: now(),
    };
    this.players.set(id, p);
    if (!this.hostId) this.hostId = id;
    this.lastActivity = now();
    db.upsertPlayer(this, p);
    db.upsertRoom(this);
    db.logEvent(this.code, 'player_join', id, { name: p.name });
    return p;
  }

  removePlayer(id) {
    const p = this.players.get(id);
    if (!p) return;
    p.online = false;
    if (p.ws) { try { p.ws.close(); } catch (_) {} }
    p.ws = null;
    if (this.hostId === id) {
      const next = this.onlinePlayers[0] || this.playerList[0];
      this.hostId = next ? next.id : null;
    }
    this.lastActivity = now();
    db.upsertPlayer(this, p);
    db.upsertRoom(this);
    db.logEvent(this.code, 'player_leave', id, {});
    if (!this.playerList.some((x) => x.online) && this.phase !== 'waiting') {
      this.clearTimer();
    }
  }

  send(ws, obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); } catch (_) {}
    }
  }

  broadcast(obj, exceptId) {
    for (const p of this.players.values()) {
      if (p.online && p.id !== exceptId) this.send(p.ws, obj);
    }
  }

  clearTimer() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  setPhase(phase, durationMs) {
    this.clearTimer();
    this.phase = phase;
    this.phaseEndsAt = durationMs ? now() + durationMs : 0;
    this.skipRequest = null;
    this.lastActivity = now();
    db.upsertRoom(this);
    db.logEvent(this.code, 'phase', null, { phase });
    this.broadcastState();
    if (durationMs) {
      this.timer = setTimeout(() => this.onPhaseTimeout(), durationMs);
    }
  }

  onPhaseTimeout() {
    this.timer = null;
    if (this.phase === 'discuss') {
      if (this.skipRequest) {
        this.enterVote('讨论超时');
      } else {
        this.enterVote('讨论时间到');
      }
    } else if (this.phase === 'vote') {
      this.enterReveal();
    } else if (this.phase === 'reveal') {
      this.nextRound();
    } else if (this.phase === 'lounge') {
      this.phaseEndsAt = 0;
    }
  }

  // 检查讨论跳过请求（3秒无人反对）
  checkSkipRequest() {
    if (this.phase !== 'discuss' || !this.skipRequest) return;
    if (now() >= this.skipRequest.endsAt) {
      this.enterVote('跳过发言通过');
    }
  }

  requestSkip(id) {
    if (this.phase !== 'discuss') return { ok: false, msg: '当前不是讨论阶段' };
    if (this.skipRequest) return { ok: false, msg: '已有跳过请求等待表决' };
    this.skipRequest = { by: id, endsAt: now() + this.cfg.skipWindowMs, objectors: [] };
    db.logEvent(this.code, 'skip_request', id, { windowMs: this.cfg.skipWindowMs });
    this.broadcast({ t: 'notice', text: `${this.players.get(id)?.name || '玩家'} 发起跳过发言，3秒内可点“反对”`, kind: 'skip' });
    this.broadcastState();
    this.timer = setTimeout(() => this.checkSkipRequest(), this.cfg.skipWindowMs + 20);
    return { ok: true };
  }

  objectSkip(id) {
    if (this.phase !== 'discuss' || !this.skipRequest) return { ok: false, msg: '没有待表决的跳过请求' };
    if (this.skipRequest.by === id) return { ok: false, msg: '发起人不能反对自己的请求' };
    if (!this.skipRequest.objectors.includes(id)) this.skipRequest.objectors.push(id);
    db.logEvent(this.code, 'skip_object', id, {});
    this.clearTimer();
    this.skipRequest = null;
    this.broadcast({ t: 'notice', text: '有人反对跳过，继续讨论', kind: 'skip' });
    this.broadcastState();
    this.timer = setTimeout(() => this.onPhaseTimeout(), Math.max(100, this.phaseEndsAt - now()));
    return { ok: true };
  }

  forceSkip(id) {
    if (id !== this.hostId) return { ok: false, msg: '仅房主可强制跳过' };
    if (this.phase !== 'discuss' && this.phase !== 'vote') return { ok: false, msg: '当前阶段不可跳过' };
    this.enterVote('房主强制跳过讨论');
    return { ok: true };
  }

  start(id, verified = false) {
    if (id !== this.hostId) return { ok: false, msg: '仅房主可开始游戏' };
    if (!verified) return { ok: false, msg: '云端密文校验未通过，禁止开局' };
    if (this.playerList.length < this.cfg.minPlayers) return { ok: false, msg: `至少需要 ${this.cfg.minPlayers} 人才能开始` };
    if (!require('./questions').getQuestions().length) return { ok: false, msg: '题库为空，无法开始' };
    this.round = 0;
    this.earlyEndVotes.clear();
    for (const p of this.players.values()) {
      p.score = 0;
      p.silentRounds = 0;
      p.autoSkip = false;
    }
    db.logEvent(this.code, 'game_start', id, {});
    this.deck = createDeck();
    this.nextRound();
    return { ok: true };
  }

  nextRound() {
    if (this.round >= this.cfg.rounds) {
      this.enterLounge();
      return;
    }
    this.round += 1;
    this.earlyEndVotes.clear();
    this.votes.clear();
    this.roundResult = null;
    for (const p of this.players.values()) p.spokeThisRound = false;
    this.current = draw(this.deck);
    this.current.filter = buildFilter(this.current);
    db.insertRound(this);
    db.logEvent(this.code, 'round_start', null, { round: this.round, questionId: this.current.id });
    this.setPhase('discuss', this.cfg.discussMs);
    this.broadcast({ t: 'notice', text: `第 ${this.round}/${this.cfg.rounds} 轮开始，讨论 ${Math.round(this.cfg.discussMs / 1000)} 秒`, kind: 'round' });
  }

  enterVote(reason) {
    if (this.phase !== 'discuss') return;
    // 统计未发言轮次
    for (const p of this.players.values()) {
      if (!p.spokeThisRound && !p.mic) {
        p.silentRounds += 1;
        if (p.silentRounds >= this.cfg.autoSkipAfter) p.autoSkip = true;
      } else {
        p.silentRounds = 0;
      }
    }
    for (const p of this.players.values()) db.upsertPlayer(this, p);
    this.votes.clear();
    this.setPhase('vote', this.cfg.voteMs);
    if (reason) this.broadcast({ t: 'notice', text: `${reason}，进入投票（${Math.round(this.cfg.voteMs / 1000)}秒）`, kind: 'phase' });
  }

  vote(id, choice) {
    if (this.phase !== 'vote') return { ok: false, msg: '当前不是投票阶段' };
    if (!this.players.has(id)) return { ok: false, msg: '未在房间中' };
    if (!Number.isInteger(choice) || choice < 0 || choice > 3) return { ok: false, msg: '无效选项' };
    this.votes.set(id, choice);
    db.insertVote(this, id, choice);
    db.logEvent(this.code, 'vote', id, { choice });
    this.broadcastState();
    // 全员投完立即揭晓
    if (this.votes.size >= this.onlinePlayers.length && this.onlinePlayers.length > 0) {
      this.enterReveal();
    }
    return { ok: true };
  }

  enterReveal() {
    if (this.phase !== 'vote' || !this.current) return;
    const deltas = new Map();
    for (const p of this.players.values()) {
      const c = this.votes.get(p.id);
      const gained = c === this.current.fakeIndex ? 1 : 0;
      p.score += gained;
      deltas.set(p.id, { choice: c === undefined ? null : c, gained });
      db.upsertPlayer(this, p);
    }
    this.roundResult = {
      round: this.round,
      fakeIndex: this.current.fakeIndex,
      fakeStatement: this.current.statements[this.current.fakeIndex],
      deltas: Object.fromEntries(deltas),
    };
    db.endRound(this);
    db.updateVoteResults(this);
    db.logEvent(this.code, 'reveal', null, { round: this.round, fakeIndex: this.current.fakeIndex });
    this.setPhase('reveal', this.cfg.revealMs);
  }

  // 提前结束对局：超过半数玩家同意即进入休息室
  voteEarlyEnd(id) {
    if (this.phase === 'lounge' || this.phase === 'waiting') return { ok: false, msg: '当前不可提前结束' };
    const total = this.playerList.length;
    if (this.earlyEndVotes.has(id)) return { ok: false, msg: '你已投过提前结束' };
    this.earlyEndVotes.add(id);
    const yes = this.earlyEndVotes.size;
    const need = Math.floor(total / 2) + 1;
    db.logEvent(this.code, 'early_end_vote', id, { yes, need, total });
    this.broadcast({ t: 'notice', text: `${this.players.get(id)?.name || '玩家'} 提议提前结束对局（${yes}/${need}）`, kind: 'early-end' });
    if (yes > total / 2) {
      db.logEvent(this.code, 'early_end_pass', null, { yes, total });
      this.enterLounge();
    } else {
      this.broadcastState();
    }
    return { ok: true, yes, need };
  }

  cancelEarlyEnd(id) {
    if (!this.earlyEndVotes.delete(id)) return { ok: false, msg: '你未投提前结束' };
    this.broadcastState();
    return { ok: true };
  }

  enterLounge() {
    this.clearTimer();
    this.phase = 'lounge';
    this.phaseEndsAt = 0;
    this.current = null;
    this.roundResult = null;
    this.skipRequest = null;
    this.votes.clear();
    this.earlyEndVotes.clear();
    db.upsertRoom(this);
    const sorted = this.playerList.slice().sort((a, b) => b.score - a.score);
    db.logEvent(this.code, 'lounge', null, { winner: sorted[0]?.name || null, winnerScore: sorted[0]?.score || 0 });
    this.broadcastState();
  }

  restart(id) {
    if (id !== this.hostId) return { ok: false, msg: '仅房主可重开' };
    this.clearTimer();
    this.chatLog = [];
    this.phase = 'waiting';
    this.phaseEndsAt = 0;
    this.round = 0;
    this.current = null;
    this.roundResult = null;
    this.votes.clear();
    this.skipRequest = null;
    for (const p of this.players.values()) {
      p.score = 0;
      p.spokeThisRound = false;
      p.silentRounds = 0;
      p.autoSkip = false;
      db.upsertPlayer(this, p);
    }
    db.upsertRoom(this);
    db.logEvent(this.code, 'restart', id, {});
    this.broadcastState();
    return { ok: true };
  }

  chat(id, text, kind = 'chat') {
    const p = this.players.get(id);
    if (!p || !p.online) return { ok: false, msg: '未连接' };
    const clean = String(text || '').trim().slice(0, 240);
    if (!clean) return { ok: false, msg: '空消息' };
    // 提示卡（kind=prompt）属于讨论发言，同样过滤答案关键词
    const filtered = this.current && (this.phase === 'discuss' || this.phase === 'vote')
      ? this.current.filter(clean)
      : clean;
    p.spokeThisRound = true;
    const msg = { t: 'chat', from: id, name: p.name, color: p.color, kind, text: filtered, ts: now() };
    this.chatLog.push(msg);
    db.insertMessage(this, msg, filtered !== clean);
    db.logEvent(this.code, kind === 'prompt' ? 'prompt_card' : 'chat', id, { filtered: filtered !== clean });
    this.broadcast(msg);
    return { ok: true };
  }

  // 只下发当前玩家可见的安全状态；非揭晓阶段绝不含 fakeIndex / fakeStatement
  stateFor(viewerId) {
    const inGame = this.phase !== 'waiting' && this.phase !== 'lounge';
    const reveal = this.phase === 'reveal';
    const players = this.playerList.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      online: p.online,
      mic: p.mic,
      deaf: p.deaf,
      score: p.score,
      autoSkip: p.autoSkip,
      isHost: p.id === this.hostId,
      voted: this.votes.has(p.id),
      spoke: p.spokeThisRound,
    }));
    const state = {
      t: 'state',
      code: this.code,
      phase: this.phase,
      round: this.round,
      rounds: this.cfg.rounds,
      hostId: this.hostId,
      you: viewerId,
      players,
      serverNow: now(),
      phaseEndsAt: this.phaseEndsAt,
      skipRequest: this.skipRequest ? {
        by: this.skipRequest.by,
        endsAt: this.skipRequest.endsAt,
        objectors: this.skipRequest.objectors.slice(),
      } : null,
      question: inGame && this.current ? {
        id: this.current.id,
        category: this.current.category,
        statements: this.current.statements.slice(),
      } : null,
      myVote: this.votes.has(viewerId) ? this.votes.get(viewerId) : null,
      voteCount: this.votes.size,
      earlyEnd: {
        yes: this.earlyEndVotes.size,
        need: Math.floor(this.playerList.length / 2) + 1,
        voted: this.earlyEndVotes.has(viewerId),
      },
      ...(reveal ? { result: this.roundResult } : {}),
      chatLog: this.chatLog.slice(),
    };
    return state;
  }

  broadcastState() {
    for (const p of this.players.values()) {
      if (p.online) this.send(p.ws, this.stateFor(p.id));
    }
  }
}

class RoomManager {
  constructor(config) {
    this.cfg = Object.assign({}, DEFAULT_CONFIG, config || {});
    this.rooms = new Map();
  }

  create() {
    let code;
    do { code = randomCode(this.cfg.codeLength); } while (this.rooms.has(code));
    const room = new Room(code, this.cfg);
    this.rooms.set(code, room);
    db.upsertRoom(room);
    db.logEvent(code, 'room_create', null, {});
    return room;
  }

  get(code) {
    return this.rooms.get(String(code || '').trim().toUpperCase()) || null;
  }

  cleanup() {
    for (const [code, room] of this.rooms.entries()) {
      if (!room.playerList.length || (now() - room.lastActivity > 1000 * 60 * 60 * 6 && !room.onlinePlayers.length)) {
        room.clearTimer();
        this.rooms.delete(code);
      }
    }
  }
}

module.exports = { Room, RoomManager, DEFAULT_CONFIG };
