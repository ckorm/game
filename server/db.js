'use strict';
// SQLite 持久化（Node 24 内置 node:sqlite，无第三方原生依赖）
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'game.sqlite');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS rooms (
  code TEXT PRIMARY KEY,
  host_id TEXT,
  phase TEXT NOT NULL DEFAULT 'waiting',
  round INTEGER NOT NULL DEFAULT 0,
  rounds INTEGER NOT NULL DEFAULT 5,
  config_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS players (
  room_code TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  online INTEGER NOT NULL DEFAULT 1,
  host INTEGER NOT NULL DEFAULT 0,
  mic INTEGER NOT NULL DEFAULT 0,
  deaf INTEGER NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  spoke INTEGER NOT NULL DEFAULT 0,
  silent_rounds INTEGER NOT NULL DEFAULT 0,
  auto_skip INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (room_code, id)
);
CREATE TABLE IF NOT EXISTS rounds (
  room_code TEXT NOT NULL,
  round INTEGER NOT NULL,
  question_id TEXT,
  category TEXT,
  statements_json TEXT NOT NULL,
  fake_index INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  PRIMARY KEY (room_code, round)
);
CREATE TABLE IF NOT EXISTS votes (
  room_code TEXT NOT NULL,
  round INTEGER NOT NULL,
  player_id TEXT NOT NULL,
  choice INTEGER,
  gained INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room_code, round, player_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_code TEXT NOT NULL,
  player_id TEXT,
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  filtered INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'chat',
  color TEXT,
  ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_code TEXT,
  type TEXT NOT NULL,
  actor TEXT,
  payload_json TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_code, ts);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_players_room ON players(room_code);
`);

// 旧库迁移：补齐后加的列
for (const [col, def] of [['kind', "TEXT NOT NULL DEFAULT 'chat'"], ['color', 'TEXT']]) {
  const cols = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE messages ADD COLUMN ${col} ${def}`);
}

const now = () => Date.now();
const j = (v) => JSON.stringify(v ?? null);

function upsertRoom(room) {
  db.prepare(`INSERT INTO rooms (code,host_id,phase,round,rounds,config_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(code) DO UPDATE SET
      host_id=excluded.host_id, phase=excluded.phase, round=excluded.round,
      rounds=excluded.rounds, config_json=excluded.config_json, updated_at=excluded.updated_at`)
    .run(room.code, room.hostId, room.phase, room.round, room.cfg.rounds, j(room.cfg), room.createdAt || now(), now());
}

function upsertPlayer(room, p) {
  db.prepare(`INSERT INTO players (room_code,id,name,online,host,mic,deaf,score,spoke,silent_rounds,auto_skip,joined_at,last_seen)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(room_code,id) DO UPDATE SET
      name=excluded.name, online=excluded.online, host=excluded.host, mic=excluded.mic,
      deaf=excluded.deaf, score=excluded.score, spoke=excluded.spoke,
      silent_rounds=excluded.silent_rounds, auto_skip=excluded.auto_skip, last_seen=excluded.last_seen`)
    .run(room.code, p.id, p.name, p.online ? 1 : 0, p.id === room.hostId ? 1 : 0,
      p.mic ? 1 : 0, p.deaf ? 1 : 0, p.score, p.spokeThisRound ? 1 : 0,
      p.silentRounds, p.autoSkip ? 1 : 0, p.joinedAt || now(), now());
}

function insertRound(room) {
  const q = room.current;
  if (!q) return;
  db.prepare(`INSERT INTO rounds (room_code,round,question_id,category,statements_json,fake_index,started_at)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(room_code,round) DO UPDATE SET
      question_id=excluded.question_id, category=excluded.category,
      statements_json=excluded.statements_json, fake_index=excluded.fake_index`)
    .run(room.code, room.round, q.id, q.category, j(q.statements), q.fakeIndex, now());
}

function endRound(room) {
  db.prepare('UPDATE rounds SET ended_at=? WHERE room_code=? AND round=?').run(now(), room.code, room.round);
}

function insertVote(room, playerId, choice) {
  db.prepare(`INSERT INTO votes (room_code,round,player_id,choice,gained,created_at)
    VALUES (?,?,?,?,0,?)
    ON CONFLICT(room_code,round,player_id) DO UPDATE SET choice=excluded.choice, created_at=excluded.created_at`)
    .run(room.code, room.round, playerId, choice, now());
}

function updateVoteResults(room) {
  for (const [playerId, d] of Object.entries(room.roundResult.deltas)) {
    if (d.choice === null || d.choice === undefined) continue;
    db.prepare('UPDATE votes SET gained=? WHERE room_code=? AND round=? AND player_id=?')
      .run(d.gained ? 1 : 0, room.code, room.round, playerId);
  }
}

function insertMessage(room, msg, filtered) {
  db.prepare('INSERT INTO messages (room_code,player_id,name,text,filtered,kind,color,ts) VALUES (?,?,?,?,?,?,?,?)')
    .run(room.code, msg.from || null, msg.name, msg.text, filtered ? 1 : 0, msg.kind || 'chat', msg.color || null, msg.ts);
}

function logEvent(roomCode, type, actor, payload) {
  db.prepare('INSERT INTO events (room_code,type,actor,payload_json,ts) VALUES (?,?,?,?,?)')
    .run(roomCode || null, type, actor || null, j(payload), now());
}

function all(sql, params = []) {
  return db.prepare(sql).all(...params);
}
function get(sql, params = []) {
  return db.prepare(sql).get(...params);
}
function run(sql, params = []) {
  return db.prepare(sql).run(...params);
}

// 只读 SQL 白名单（调试台用）
function queryReadOnly(sql) {
  const trimmed = String(sql || '').trim().replace(/;+\s*$/, '');
  if (!/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed)) throw new Error('仅允许 SELECT / WITH / PRAGMA 查询');
  if (/;\s*\S/.test(trimmed)) throw new Error('仅允许单条语句');
  const stmt = db.prepare(trimmed);
  const columns = stmt.columns().map(c => c.name);
  return { columns, rows: stmt.all() };
}

function stats() {
  const tables = ['rooms', 'players', 'rounds', 'votes', 'messages', 'events'];
  const out = {};
  for (const t of tables) out[t] = get(`SELECT COUNT(*) AS n FROM ${t}`).n;
  return { path: DB_PATH, tables: out };
}

module.exports = {
  DB_PATH, db, upsertRoom, upsertPlayer, insertRound, endRound, insertVote,
  updateVoteResults, insertMessage, logEvent, all, get, run, queryReadOnly, stats,
};
