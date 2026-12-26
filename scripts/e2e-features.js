'use strict';
// 新功能端到端：2 人开局、提示卡、玩家颜色、提前结束（>半数）、打满轮次进休息室、领奖台
const assert = require('assert');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = 31988;
const BASE = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}/ws`;

let server = null, log = '';
function startServer() {
  try {
    server = spawn(process.execPath, [require('path').join(__dirname, '..', 'server', 'index.js')], {
      env: Object.assign({}, process.env, { PORT: String(PORT), DISCUSS_MS: '1500', VOTE_MS: '1500', REVEAL_MS: '400', ROUNDS: '2' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', d => log += d);
    server.stderr.on('data', d => log += d);
  } catch (e) {
    process.env.PORT = String(PORT); process.env.DISCUSS_MS = '1500'; process.env.VOTE_MS = '1500';
    process.env.REVEAL_MS = '400'; process.env.ROUNDS = '2';
    require('../server/index');
  }
}
const wait = ms => new Promise(r => setTimeout(r, ms));
async function waitServer() {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/config')).ok) return; } catch (_) {} await wait(100); }
  throw new Error('server not up: ' + log);
}
function client() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS);
    const c = { ws, id: null, code: null, states: [], chats: [], errors: [], notices: [] };
    ws.on('message', b => {
      const m = JSON.parse(b);
      if (m.t === 'joined') { c.id = m.you; c.code = m.code; }
      else if (m.t === 'state') c.states.push(m);
      else if (m.t === 'chat') c.chats.push(m);
      else if (m.t === 'error') c.errors.push(m.msg);
      else if (m.t === 'notice') c.notices.push(m.text);
    });
    ws.on('open', () => resolve(c)); ws.on('error', reject);
  });
}
const send = (c, o) => c.ws.send(JSON.stringify(o));
const last = c => c.states[c.states.length - 1];
const waitFor = async (fn, label, ms = 10000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return; await wait(40); }
  throw new Error('timeout: ' + label + ' | last=' + JSON.stringify(last(arguments?.c || {}) || {}));
};
async function ticket() {
  const m = await (await fetch(BASE + '/cloud/manifest')).json();
  return (await (await fetch(BASE + '/cloud/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sig: m.sig, ms: 50 }) })).json()).nonce;
}

(async () => {
  startServer(); await waitServer();
  const cfg = await (await fetch(BASE + '/config')).json();
  assert.strictEqual(cfg.minPlayers, 2, '最少 2 人开局');
  console.log('✓ 最少 2 人开局配置');

  const a = await client(), b = await client();
  send(a, { t: 'create', name: '甲' });
  await waitFor(() => a.code, 'room');
  send(b, { t: 'join', code: a.code, name: '乙' });
  await waitFor(() => last(a).players.length === 2, '2 players');
  assert.strictEqual(last(a).players.length, 2, '2 人即可入房');
  assert.notStrictEqual(last(a).players[0].color, last(a).players[1].color, '玩家专属颜色不同');
  console.log('✓ 2 人入房且各有专属颜色: ' + last(a).players.map(p => p.color).join(' / '));

  // 未校验票据不能开局
  send(a, { t: 'start' });
  await waitFor(() => a.errors.length > 0, 'start rejected');
  assert.ok(a.errors[0].includes('校验'), '未通过云校验禁止开局: ' + a.errors[0]);
  console.log('✓ 未完成云密文比对禁止开局');

  send(a, { t: 'start', nonce: await ticket() });
  await waitFor(() => last(a).phase === 'discuss', 'discuss');
  assert.ok(last(a).earlyEnd && last(a).earlyEnd.need === 2, '2 人时提前结束需 2 票');
  console.log('✓ 通过云校验后开局，提前结束门槛 = 过半(2/2)');

  // 提示卡：带颜色与 kind=prompt 进入聊天/牌堆记录
  send(b, { t: 'chat', text: '我觉得第二条不对', kind: 'prompt' });
  await waitFor(() => a.chats.length > 0, 'prompt card');
  assert.strictEqual(a.chats[0].kind, 'prompt', '提示卡 kind=prompt');
  assert.strictEqual(a.chats[0].color, last(a).players[1].color, '提示卡带玩家专属颜色');
  console.log('✓ 提示卡带专属颜色进入牌堆与聊天记录');

  // 提前结束：1/2 不通过，2/2 通过 -> 休息室
  send(a, { t: 'earlyEnd' });
  await waitFor(() => last(a).earlyEnd.yes === 1, 'early 1');
  assert.strictEqual(last(a).phase, 'discuss', '半数未过不结束');
  send(b, { t: 'earlyEnd' });
  await waitFor(() => last(a).phase === 'lounge', 'lounge by early end');
  assert.ok(last(a).earlyEnd, '休息室仍保留统计结构');
  console.log('✓ 提前结束：超过半数（2/2）同意进入休息室');

  // 休息室：房主再来一局
  assert.strictEqual(last(a).hostId, a.id);
  send(a, { t: 'restart' });
  await waitFor(() => last(a).phase === 'waiting', 'restart');
  console.log('✓ 休息室可再来一局');

  // 完整打满 2 轮自动进休息室
  send(a, { t: 'start', nonce: await ticket() });
  await waitFor(() => last(a).phase === 'discuss', 'discuss 2');
  // 自动等待每轮：讨论 1.5s -> 投票 1.5s -> 揭晓 0.4s
  await waitFor(() => last(a).phase === 'lounge', 'lounge after full rounds', 20000);
  assert.strictEqual(last(a).round, 2, '完整打满 2 轮');
  console.log('✓ 打满全部轮次后进入休息室（第 2 轮结束）');

  for (const c of [a, b]) c.ws.close();
  console.log('\n新功能检查全部通过');
  if (server) server.kill(); else process.exit(0);
})().catch(e => { console.error(e); console.error(log); if (server) server.kill(); process.exit(1); });
