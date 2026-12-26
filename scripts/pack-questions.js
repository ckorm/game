#!/usr/bin/env node
// 把可读题库编码为仅后端持有的混淆题库（字段混淆 + 陈述编码 + 答案索引偏移）
// 用法: node server/tools/pack-questions.js
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, '..', 'server', 'data');
const SRC = path.join(DATA, 'questions.source.json');
const OUT = path.join(DATA, 'questions.json');

const raw = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const SALT = 0x5b ^ 0x3d; // 简单混淆，仅防肉眼/前端直接读取

function enc(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i) ^ (SALT + (i % 7));
    out += c.toString(16).padStart(4, '0');
  }
  return Buffer.from(out, 'hex').toString('base64');
}

const packed = raw.map((q, idx) => ({
  _i: idx,
  _c: q.category || '常识',
  _s: q.statements.map(enc),
  _f: (q.fakeIndex + idx + 3) % 4,
}));

fs.writeFileSync(OUT, JSON.stringify({ _v: 1, _n: packed.length, _d: packed }, null, 2), 'utf8');
console.log(`packed ${packed.length} questions -> ${OUT}`);
