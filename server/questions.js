'use strict';
// 题库解码与答案过滤（仅后端）
const fs = require('fs');
const path = require('path');

const SALT = 0x5b ^ 0x3d;
const FILE = process.env.QUESTIONS_FILE || path.join(__dirname, 'data', 'questions.json');

function dec(s) {
  const hex = Buffer.from(s, 'base64').toString('hex');
  let out = '';
  for (let i = 0; i < hex.length; i += 4) {
    const c = parseInt(hex.slice(i, i + 4), 16) ^ (SALT + ((i / 4) % 7));
    out += String.fromCharCode(c);
  }
  return out;
}

function load() {
  const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return (raw._d || []).map((item) => ({
    id: 'q' + String(item._i + 1).padStart(2, '0'),
    category: dec(item._c),
    statements: (item._s || []).map(dec),
    fakeIndex: (item._f - item._i - 3 + 400) % 4,
  }));
}

const cache = { mtime: 0, list: [] };
function getQuestions() {
  const st = fs.statSync(FILE);
  if (st.mtimeMs !== cache.mtime) {
    cache.mtime = st.mtimeMs;
    cache.list = load();
  }
  return cache.list;
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 按随机顺序抽题，不重复；抽完重置。返回打乱后的陈述，不含 fakeIndex
function createDeck() {
  const order = shuffle(getQuestions().map((_, i) => i));
  return { order, cursor: 0 };
}

function draw(deck) {
  if (!deck || !deck.order.length) return null;
  if (deck.cursor >= deck.order.length) {
    deck.order = shuffle(deck.order);
    deck.cursor = 0;
  }
  const q = getQuestions()[deck.order[deck.cursor++]];
  const order = shuffle(q.statements.map((_, i) => i));
  return {
    id: q.id,
    category: q.category,
    statements: order.map((i) => q.statements[i]),
    fakeIndex: order.indexOf(q.fakeIndex), // 仅服务端持有
  };
}

// 过滤答案关键词：过滤假陈述中「真陈述未出现」的独有 2 字片段与指向性措辞，
// 命中替换 ***；真话中的公共片段不受影响，同时无法靠聊天反推答案
function buildFilter(question) {
  if (!question) return (t) => t;
  const clean = (s) => String(s || '').replace(/[，。、；：！？\s]/g, '');
  const grams = (s) => {
    const g = new Set();
    for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2));
    return g;
  };
  const fake = clean(question.statements[question.fakeIndex]);
  const shared = new Set();
  question.statements.forEach((st, i) => {
    if (i === question.fakeIndex) return;
    for (const g of grams(clean(st))) shared.add(g);
  });
  const terms = new Set([
    '这是假的', '是假的', '假的是', '答案是', '选第', '投第', '假陈述', '谎言是',
    '选A', '选B', '选C', '选D', '投A', '投B', '投C', '投D',
    'A是假', 'B是假', 'C是假', 'D是假', '***',
  ]);

  for (const g of grams(fake)) if (!shared.has(g)) terms.add(g);
  const list = Array.from(terms).sort((a, b) => b.length - a.length);
  return (text) => {
    let out = clean(text);
    for (const t of list) {
      if (out.includes(t)) out = out.split(t).join('***');
    }
    return out;
  };
}

module.exports = { getQuestions, createDeck, draw, buildFilter, shuffle };
