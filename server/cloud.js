'use strict';
// 云下发服务：密钥下发、密文清单、文件比对与会话票据
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');

const router = express.Router();
const DATA = path.join(__dirname, 'data');
const KEY_FILE = path.join(DATA, '.bundle-key');
const MANIFEST = path.join(DATA, 'bundle-manifest.json');
const BUNDLE = path.join(__dirname, '..', 'public', 'cloud', 'bundle.json');
const DB_FILE = process.env.DB_PATH || path.join(DATA, 'game.sqlite');
const db = new DatabaseSync(DB_FILE);
db.exec(`CREATE TABLE IF NOT EXISTS cloud_verifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT, sig TEXT NOT NULL, ms INTEGER NOT NULL,
  nonce TEXT NOT NULL, verified_at INTEGER NOT NULL
)`);

// 密钥优先取 BUNDLE_KEY 环境变量（部署平台配置），否则读取本地构建密钥文件
const key = process.env.BUNDLE_KEY
  ? Buffer.from(process.env.BUNDLE_KEY.trim(), 'hex')
  : (fs.existsSync(KEY_FILE) ? Buffer.from(fs.readFileSync(KEY_FILE, 'utf8').trim(), 'hex') : crypto.randomBytes(32));
const tickets = new Map(); // nonce -> {sig, at, expires}

function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
}
function readBundle() {
  return JSON.parse(fs.readFileSync(BUNDLE, 'utf8'));
}
function decryptSig(token) {
  const [iv, tag, ct] = token.split(':');
  const c = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  c.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([c.update(Buffer.from(ct, 'base64')), c.final()]).toString('utf8');
}

// 前端通过此密钥解密 AES-256-GCM 密文（仅下发密钥，不下发明文）
router.get('/key', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('application/octet-stream').send(key);
});

// 密文清单（CSS/JS 全部为 base64 密文 token，不含明文业务代码）
router.get('/manifest', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const m = readManifest();
  const b = readBundle();
  res.json({ v: m.v, sig: m.sig, html: b.html, css: b.css, modules: b.modules, count: Object.keys(b.modules).length });
});

// 完整密文包（文件比对用）
router.get('/bundle', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('text/plain').send(fs.readFileSync(BUNDLE, 'utf8'));
});

// 签名密文 token（AES-256-GCM）供前端解密后与清单比对
router.get('/sig', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('text/plain').send(readBundle().sig);
});

// 比对通过 -> 签发一次性开局票据（服务端据此校验 /ws start）
router.post('/verify', (req, res) => {
  const m = readManifest();
  const sig = String(req.body?.sig || '');
  const ms = Number(req.body?.ms || 0);
  if (!sig || sig !== m.sig) return res.status(400).json({ ok: false, error: '文件比对失败' });
  const nonce = crypto.randomBytes(16).toString('hex');
  const expires = Date.now() + 1000 * 60 * 30;
  tickets.set(nonce, { sig, at: Date.now(), expires });
  db.prepare('INSERT INTO cloud_verifications (sig,ms,nonce,verified_at) VALUES (?,?,?,?)')
    .run(sig, ms, nonce, Date.now());
  // 清理过期票据
  for (const [k, v] of tickets) if (v.expires < Date.now()) tickets.delete(k);
  res.json({ ok: true, sig: m.sig, nonce, ms, expires });
});

function consume(nonce, sig) {
  const t = tickets.get(nonce);
  if (!t || t.sig !== sig || t.expires < Date.now()) return false;
  tickets.delete(nonce);
  return true;
}

module.exports = { router, readManifest, consume };
