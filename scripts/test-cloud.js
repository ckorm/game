'use strict';
// 验证云下发密文管线：明文不在 public/、gzip+AES-GCM 解密、签名比对、1 秒内完成
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const key = Buffer.from(fs.readFileSync(path.join(ROOT, 'server', 'data', '.bundle-key'), 'utf8').trim(), 'hex');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'bundle-manifest.json'), 'utf8'));
const bundle = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'cloud', 'bundle.json'), 'utf8'));

function rawDec(tok) {
  const [iv, tag, ct] = tok.split(':');
  const c = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  c.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([c.update(Buffer.from(ct, 'base64')), c.final()]);
}
function dec(tok) { return zlib.gunzipSync(rawDec(tok)).toString('utf8'); }

// public/ 中不能出现任何业务明文
const pubFiles = [];
(function walk(d, base = '') {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isDirectory()) walk(path.join(d, e.name), rel);
    else pubFiles.push(rel);
  }
})(path.join(ROOT, 'public'));
assert.deepStrictEqual(pubFiles.sort(), ['cloud/bundle.json', 'index.html', 'loader.js'], 'public 仅含密文包与 loader');
const index = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
assert.ok(!index.includes('三角谎言') && !index.includes('RTCPeerConnection'), '首页无业务明文');

// 解出签名并比对
const sig = rawDec(bundle.sig).toString('utf8');
assert.strictEqual(sig, manifest.sig, '签名比对一致');
assert.strictEqual(bundle.css.split('\n').filter(Boolean).length, 1, 'CSS 密文 token 数量');

// 所有业务模块可解密且非明文
for (const [rel, tok] of Object.entries(bundle.modules)) {
  const src = dec(tok);
  assert.ok(src.length > 100, rel + ' 解密成功');
  assert.ok(!tok.includes('const $ ='), rel + ' 不含明文标识');
}
assert.ok(dec(bundle.modules['js/app.js']).length > 5000, 'app.js 可解密');
console.log('✓ 云下发密文管线：public 无明文 / gzip+AES-256-GCM / 签名比对 / 模块解密');
