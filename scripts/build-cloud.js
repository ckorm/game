#!/usr/bin/env node
'use strict';
// 云下发密文管线：src-client 明文 -> 混淆 -> AES-256-GCM 加密 -> 单密文包 + SHA-256 指纹
// public/ 只含 index.html 与 loader.js，不含任何业务明文源码。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src-client');
const OUT = path.join(ROOT, 'public', 'cloud');
const DATA = path.join(ROOT, 'server', 'data');
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(DATA, { recursive: true });

const KEY_FILE = path.join(DATA, '.bundle-key');
let keyHex = process.env.BUNDLE_KEY;
if (!keyHex) {
  if (fs.existsSync(KEY_FILE)) keyHex = fs.readFileSync(KEY_FILE, 'utf8').trim();
  else { keyHex = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(KEY_FILE, keyHex, { mode: 0o600 }); }
}
if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error('BUNDLE_KEY 必须是 64 位十六进制');
const key = Buffer.from(keyHex, 'hex');
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const b64 = (b) => Buffer.from(b).toString('base64');
const enc = (plain) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const out = Buffer.concat([c.update(plain), c.final()]);
  return b64(iv) + ':' + c.getAuthTag().toString('base64') + ':' + out.toString('base64');
};

function walk(dir, base = '') {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? base + '/' + ent.name : ent.name;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full, rel));
    else out.push(rel);
  }
  return out.sort();
}

// 混淆：逐字符扫描，安全去除注释并压缩代码区空白；字符串/模板/正则字面量原样保留，不重命名标识符以免破坏 ESM 与文本
function obfuscate(code, isVendor) {
  if (isVendor) return code;
  let out = '';
  let i = 0;
  const n = code.length;
  let prevSig = ''; // 上一个非空白代码字符，用于判断 / 是正则还是除号
  const isId = (c) => /[A-Za-z0-9_$]/.test(c);
  while (i < n) {
    const c = code[i], d = code[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && d === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; let j = i + 1;
      while (j < n) {
        if (code[j] === '\\') { j += 2; continue; }
        if (code[j] === q) { j++; break; }
        j++;
      }
      out += code.slice(i, j);
      i = j; prevSig = q;
      continue;
    }
    if (c === '/' && (prevSig === '' || '=(,:[!&|?{};+-*%<>~^'.includes(prevSig))) {
      // 正则字面量：原样复制到未转义的 /
      let j = i + 1; let inClass = false;
      while (j < n) {
        const ch = code[j];
        if (ch === '\\') { j += 2; continue; }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) { j++; break; }
        else if (ch === '\n') break;
        j++;
      }
      while (j < n && /[a-z]/i.test(code[j])) j++;
      out += code.slice(i, j);
      i = j; prevSig = '/';
      continue;
    }
    if (c === '\n') {
      if (out && !out.endsWith('\n')) out += '\n';
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      if (out && !/[\s\n]/.test(out[out.length - 1])) out += ' ';
      i++;
      continue;
    }
    out += c;
    prevSig = c;
    i++;
  }
  return out.trim();
}

const files = walk(SRC);
const modules = {};
let css = '';
let html = '';
const plainHashes = {};
const cipherHashes = {};
for (const rel of files) {
  const raw = fs.readFileSync(path.join(SRC, rel));
  plainHashes[rel] = sha(raw).toString('hex');
  const obf = obfuscate(raw.toString('utf8'), rel.startsWith('vendor/'));
  const token = enc(zlib.gzipSync(Buffer.from(obf, 'utf8'), { level: 9 }));
  cipherHashes[rel] = sha(Buffer.from(token)).toString('hex');
  if (rel.endsWith('.css')) css += token + '\n';
  else if (rel.endsWith('.html')) html = token;
  else if (rel.endsWith('.js')) modules[rel] = token;
}

// 改写模块间相对导入为 blob URL 映射（运行时由 loader 注入）
const moduleSources = {};
for (const rel of Object.keys(modules)) {
  moduleSources[rel] = modules[rel];
}
const sig = sha(Buffer.from(JSON.stringify({ plainHashes, cipherHashes, files }))).toString('hex');
const bundle = {
  v: Date.now(), alg: 'AES-256-GCM',
  sig: (() => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const out = Buffer.concat([c.update(Buffer.from(sig, 'utf8')), c.final()]);
    return b64(iv) + ':' + c.getAuthTag().toString('base64') + ':' + out.toString('base64');
  })(),
  html, css, modules: moduleSources,
  plainHashes, cipherHashes,
};
const bundleJson = JSON.stringify(bundle);
fs.writeFileSync(path.join(OUT, 'bundle.json'), bundleJson);
fs.writeFileSync(path.join(DATA, 'bundle-manifest.json'), JSON.stringify({
  v: bundle.v, sig, plainHashes, cipherHashes,
  bundleSha256: sha(Buffer.from(bundleJson)).toString('hex'),
}, null, 2));
console.log(`cloud bundle: ${files.length} files -> public/cloud/bundle.json (${(bundleJson.length / 1024).toFixed(1)} KB)`);
