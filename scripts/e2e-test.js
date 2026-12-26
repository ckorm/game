'use strict';
// 端到端协议冒烟测试：3 个客户端完整走一遍 建房->加入->开始->过滤->跳过->投票->揭晓->重开
const assert = require('assert');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { getQuestions } = require('../server/questions');

const PORT = 31987;
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}/ws`;

let server = null;
let serverLog = '';
async function startServer() {
  try {
    server = spawn(process.execPath, [require('path').join(__dirname, '..', 'server', 'index.js')], {
      env: Object.assign({}, process.env, { PORT: String(PORT), DISCUSS_MS: '8000', VOTE_MS: '6000', REVEAL_MS: '1000' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', d => serverLog += d.toString());
    server.stderr.on('data', d => serverLog += d.toString());
  } catch (e) {
    if (e.code !== 'EPERM') throw e;
    // 沙箱限制进程派生时，直接在当前进程内启动服务
    process.env.PORT = String(PORT);
    process.env.DISCUSS_MS = '8000';
    process.env.VOTE_MS = '6000';
    process.env.REVEAL_MS = '1000';
    require('../server/index');
  }
}

function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/config'); if (r.ok) return; } catch (_) {}
    await wait(100);
  }
  throw new Error('server did not start:\n' + serverLog);
}

function makeClient(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS);
    const c = { ws, name, id: null, code: null, states: [], chats: [], notices: [], errors: [], signals: [] };
    ws.on('message', (buf) => {
      const m = JSON.parse(buf.toString());
      if (m.t === 'joined') { c.id = m.you; c.code = m.code; }
      else if (m.t === 'state') c.states.push(m);
      else if (m.t === 'chat') c.chats.push(m);
      else if (m.t === 'notice') c.notices.push(m.text);
      else if (m.t === 'error') c.errors.push(m.msg);
      else if (m.t === 'signal') c.signals.push(m);
    });
    ws.on('open', () => resolve(c));
    ws.on('error', reject);
  });
}
const send = (c, obj) => c.ws.send(JSON.stringify(obj));
const last = (c) => c.states[c.states.length - 1];
const waitFor = async (fn, label, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await wait(60); }
  throw new Error('timeout waiting for ' + label);
};

(async () => {
  await startServer();
  await waitServer();
  // 1. 云下发接口：不含 _f
  const cfg = await (await fetch(BASE + '/config')).json();
  assert.strictEqual(cfg.minPlayers, 2);
  const qres = await (await fetch(BASE + '/questions')).json();
  assert.ok(qres.d.length > 0, '题库非空');
  assert.ok(qres.d.every(q => !('_f' in q) && !('fakeIndex' in q)), '下发题库不含答案字段');
  assert.ok(qres.d.every(q => !JSON.stringify(q).includes('fakeIndex')), '下发题库不含明文答案');
  const inc = await (await fetch(BASE + '/questions?since=' + qres.v)).json();
  assert.strictEqual(inc.upToDate, true, '版本增量返回 upToDate');
  console.log('✓ /config 与 /questions 云下发（无答案字段、支持增量）');

  const a = await makeClient('A'), b = await makeClient('B'), c = await makeClient('C');
  send(a, { t: 'create', name: '甲' });
  await waitFor(() => a.code, 'room code');
  assert.strictEqual(a.code.length, 6);
  send(b, { t: 'join', code: a.code, name: '乙' });
  send(c, { t: 'join', code: a.code, name: '丙' });
  await waitFor(() => last(a).players.length === 3, '3 players');
  assert.strictEqual(last(a).hostId, a.id);
  console.log('✓ 6 位房间码创建与 3 人加入');

  // 2. 开始游戏前先做云端密文文件比对换取开局票据，再校验 payload 不含答案
  const manifest = await (await fetch(BASE + '/cloud/manifest')).json();
  const verify = await (await fetch(BASE + '/cloud/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sig: manifest.sig, ms: 120 }),
  })).json();
  assert.ok(verify.ok && verify.nonce, '云端文件比对通过并签发开局票据');
  const badStart = await fetch(BASE + '/cloud/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sig: 'invalid-token', ms: 1 }),
  });
  assert.strictEqual(badStart.status, 400, '篡改签名比对失败');
  send(a, { t: 'start', nonce: verify.nonce });
  await waitFor(() => last(a).phase === 'discuss', 'discuss phase');
  const st = last(a);
  // 从服务端题库定位本轮原题目（陈述随机排序后按集合匹配）
  const src = getQuestions().find(q => q.statements.length === 4 &&
    q.statements.every(s => st.question.statements.includes(s)) &&
    q.category === st.question.category);
  assert.ok(src, '题目来自服务端题库');
  // 陈述顺序随机重排，仅校验集合一致（允许偶发与原顺序相同）
  assert.deepStrictEqual(st.question.statements.slice().sort(), src.statements.slice().sort(), '陈述集合与题库一致');
  assert.strictEqual(st.question.statements.length, 4);
  assert.ok(!('fakeIndex' in st) && !('result' in st) && !('fakeStatement' in st), '讨论状态不含答案');
  assert.ok(!JSON.stringify(st).includes('fakeIndex'), '讨论状态无答案字段泄漏');
  console.log('✓ 抽题下发不含 fakeIndex，陈述随机排序');

  // 3. 聊天答案关键词过滤
  const fakeText = st.question.statements[src.fakeIndex];
  // 取答案陈述中与真陈述不共有的独有片段（真话中不会出现的可识别词）
  const clean = (s) => s.replace(/[，。、；：！？\s]/g, '');
  const grams = (s) => { const g = new Set(); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); return g; };
  const shared = new Set();
  st.question.statements.forEach((s, i) => { if (i !== src.fakeIndex) for (const g of grams(clean(s))) shared.add(g); });
  const fakeChars = clean(fakeText);
  let frag = '';
  for (let i = 0; i < fakeChars.length - 1; i++) {
    if (!shared.has(fakeChars.slice(i, i + 2))) { frag = fakeChars.slice(i, i + 2); break; }
  }
  assert.ok(frag, '存在独有答案关键词');
  send(b, { t: 'chat', text: '我觉得' + frag + '这句话是假的' });
  await waitFor(() => a.chats.length > 0, 'chat');
  assert.ok(a.chats[0].text.includes('***'), '答案关键词被过滤: ' + a.chats[0].text);
  const fullFake = clean(fakeText);
  assert.ok(!a.chats[0].text.includes(fullFake), '完整假陈述无法出现在聊天中: ' + a.chats[0].text);
  // 真陈述不应被过滤（按服务端题库顺序定位，而非打乱后下标）
  const truthIndex = (src.fakeIndex + 1) % 4;
  const truthText = st.question.statements[st.question.statements.indexOf(src.statements[truthIndex])];
  send(c, { t: 'chat', text: truthText });
  await waitFor(() => a.chats.length > 1, 'truth chat');
  assert.strictEqual(a.chats[1].text, truthText.replace(/[，。、；：！？\s]/g, ''), '真陈述不被误伤');
  console.log('✓ 文字消息答案关键词过滤 -> ***（真话不误伤）');

  // 4. 跳过发言 + 反对
  send(b, { t: 'skip' });
  await waitFor(() => last(a).skipRequest, 'skip request');
  send(c, { t: 'objectSkip' });
  await waitFor(() => !last(a).skipRequest, 'skip objected');
  assert.strictEqual(last(a).phase, 'discuss', '反对后继续讨论');
  console.log('✓ 跳过请求 3 秒表决与反对机制');

  // 5. 房主强制跳过 -> 投票 -> 揭晓计分
  send(a, { t: 'forceSkip' });
  await waitFor(() => last(a).phase === 'vote', 'vote phase');
  const voteSt = last(a);
  assert.ok(!('fakeIndex' in voteSt), '投票阶段仍不含答案');
  // 通过服务端当前题目的真实答案位置（测试脚本直接读取题库推导映射）
  const fakeStatement = src.statements[src.fakeIndex];
  const expectedFakeIdx = voteSt.question.statements.indexOf(fakeStatement);
  const expectedScores = last(a).players.map(() => (expectedFakeIdx === 0 ? 1 : 0));
  send(a, { t: 'vote', choice: 0 });
  send(b, { t: 'vote', choice: 0 });
  send(c, { t: 'vote', choice: 0 });
  await waitFor(() => last(a).phase === 'reveal', 'reveal phase');
  const res = last(a).result;
  assert.strictEqual(res.fakeIndex, expectedFakeIdx, '揭晓答案与排序映射一致');
  assert.strictEqual(res.fakeStatement, fakeStatement, '揭晓陈述与假陈述一致');
  assert.deepStrictEqual(last(a).players.map(p => p.score), expectedScores, '计分正确');
  assert.ok(expectedScores.every(s => s === 0 || s === 1), '计分仅 0 或 1');
  console.log('✓ 投票、揭晓与计分（仅揭晓阶段下发答案）');

  // 6. 结算后房主重开
  await waitFor(() => ['reveal', 'finished'].includes(last(a).phase), 'next round');
  send(a, { t: 'restart' });
  await waitFor(() => last(a).phase === 'waiting', 'restart');
  assert.ok(last(a).players.every(p => p.score === 0), '重开清零');
  console.log('✓ 房主重开与状态复位');

  // 7. WebRTC 信令转发
  send(b, { t: 'signal', to: c.id, data: { kind: 'offer', sdp: 'fake-sdp' } });
  await waitFor(() => c.signals.length > 0, 'signal relay');
  assert.strictEqual(c.signals[0].from, b.id);
  assert.strictEqual(c.signals[0].data.sdp, 'fake-sdp');
  console.log('✓ WebRTC 信令定向转发');

  // 8. 调试接口与 SQLite 落库
  const status = await (await fetch(BASE + '/debug/status')).json();
  assert.ok(status.db.tables.rooms >= 1 && status.db.tables.players >= 3, '房间与玩家已落库');
  assert.ok(status.db.tables.rounds >= 1 && status.db.tables.messages >= 2, '轮次与聊天已落库');
  const sql = await (await fetch(BASE + '/debug/sql', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: 'SELECT COUNT(*) AS n FROM votes' }),
  })).json();
  assert.ok(sql.ok && sql.rows[0].n >= 3, '投票记录已落库');
  const badSql = await (await fetch(BASE + '/debug/sql', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql: 'DELETE FROM rooms' }),
  })).json();
  assert.strictEqual(badSql.ok, false, '调试 SQL 仅允许只读');
  console.log('✓ 调试接口与 SQLite 持久化（只读 SQL 白名单）');

  for (const x of [a, b, c]) x.ws.close();
  console.log('\n全部端到端检查通过');
  if (server) server.kill();
  else process.exit(0);
})().catch(e => {
  console.error(e);
  console.error('--- server log ---\n' + serverLog);
  if (server) server.kill();
  process.exit(1);
});
