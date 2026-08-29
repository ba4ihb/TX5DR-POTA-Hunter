'use strict';
// test-hunt-engine.js — 追台状态机离线模拟（真实验证核心业务规则）
const { HuntEngine } = require('../src/core/hunt-engine');

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  :: ' + extra : '')); }
}
function kinds(alerts) { return (alerts || []).map((a) => a.kind); }

// 构造一个 spot
const mkSpot = (id, call, mhz, ref, name, qrt) => ({
  id, activator: call, frequencyMHz: mhz, frequencyHz: Math.round(mhz * 1e6),
  band: '40m', mode: 'FT8', parkRef: ref, parkName: name, name, seen: Date.now(), qrt: !!qrt,
});

// 构造一帧解码（含某呼号/是否 POTA/CQ）
function feed(cycle, lines) {
  const rows = lines.map(([msg, db = 'RX']) => ({
    utc: '000000', db, dt: 0.1, freq: null, message: msg,
  }));
  return { cycle, rows };
}

console.log('== 场景1：有瞄准目标，当前频率空闲两时序后切换追台 ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB', idleThreshold: 2 });
  const spot = mkSpot(11, 'K1ABC', 7.075, 'US-0362', 'Litchfield');
  // 当前在 7.058，目标 7.075
  let res;
  res = e.step(feed(1, [['CQ POTA AA1AA', 'RX']]), { currentFreqHz: 7058000, armedIds: new Set([11]), spots: [spot] });
  assert('切频前：静默1，持有HOLD', anyK(res.alerts, 'HOLD'));
  res = e.step(feed(2, []), { currentFreqHz: 7058000, armedIds: new Set([11]), spots: [spot] });
  assert('切频前：静默1', res.stats.silenceCycles === 1);
  res = e.step(feed(3, []), { currentFreqHz: 7058000, armedIds: new Set([11]), spots: [spot] });
  assert('切频：触发SWITCH_FREQ', anyK(res.alerts, 'SWITCH_FREQ'));
  assert('切频动作到目标频率', res.action && res.action.kind === 'switchFreq' && res.action.toHz === 7075000);
}
function anyK(a, k) { return (a || []).some((x) => x.kind === k); }

console.log('\n== 场景2：有 spot，已对准频率但未出现 POTA → 请检查时序和查看传播 ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB', idleThreshold: 2 });
  const spot = mkSpot(12, 'W9XYZ', 7.058, 'US-1234', 'X Park');
  const res = e.step(feed(1, [['caller 12345', 'RX']]), { currentFreqHz: 7058000, armedIds: new Set([12]), spots: [spot] });
  assert('TIMING_CHECK 提示', anyK(res.alerts, 'TIMING_CHECK'));
}

console.log('\n== 场景3：当前频率直接出现 CQ POTA → 可直接呼叫 ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB' });
  const spot = mkSpot(13, 'K2B', 7.058, 'US-0001', 'Y Park');
  const res = e.step(feed(1, [['CQ POTA K2B', 'RX']]), { currentFreqHz: 7058000, armedIds: new Set([]), spots: [spot] });
  assert('CALL_READY 提示', anyK(res.alerts, 'CALL_READY'));
}

console.log('\n== 场景4：spot 发 QRT → 右侧列表删除 + QRT_REMOVE 提示 ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB' });
  const s1 = mkSpot(21, 'AA1AA', 7.075, 'US-1', 'P1', false);
  const s2 = mkSpot(22, 'BB2BB', 7.158, 'US-2', 'P2', true);  // QRT
  const res = e.step(feed(1, [['CQ AA1AA', 'RX']]), { currentFreqHz: 7058000, armedIds: new Set([22]), spots: [s1, s2] });
  const present = res.rightList.some((x) => x.id === 22);
  assert('QRT 目标未出现在右侧', !present);
  assert('QRT_REMOVE 提示', anyK(res.alerts, 'QRT_REMOVE'));
}

console.log('\n== 场景5：收到【POTA电台】【呼叫电台】格式 → 请检查时序 ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB' });
  // 对方呼号 + 本台呼号在同一条解码（表明在呼叫本台）
  const res = e.step(feed(1, [['KILLER K2B BA4IHB -10', 'RX']]), { currentFreqHz: 7058000, armedIds: new Set([]), spots: [] });
  assert('CALL_PATTERN 提示(命中本台呼号)', anyK(res.alerts, 'CALL_PATTERN'));
}

console.log('\n== 场景6：瞄准到最近目标（多个勾选） ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB', idleThreshold: 2 });
  const old = mkSpot(31, 'OLD', 7.158, 'US-3', 'O', false); old.seen = Date.now() - 1e7;
  const fresh = mkSpot(32, 'NEW', 7.075, 'US-4', 'F', false); fresh.seen = Date.now();
  let res;
  res = e.step(feed(2, []), { currentFreqHz: 7000000, armedIds: new Set([31, 32]), spots: [old, fresh] });
  res = e.step(feed(3, []), { currentFreqHz: 7000000, armedIds: new Set([31, 32]), spots: [old, fresh] });
  assert('切频选中最近(新)目标', res.action && res.action.toHz === fresh.frequencyHz);
}

console.log('\n== 场景7：报 73/RR73 后，该呼号标记为已通联(done)，方格变已通联 ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB' });
  const spot = mkSpot(41, 'K9ABC', 7.075, 'US-0001', 'Z Park', false);
  // 第一步：普通解码（未通联）
  let res = e.step(feed(1, [['CQ POTA K9ABC', 'RX']]), { currentFreqHz: 7075000, armedIds: new Set([]), spots: [spot] });
  assert('未通联前 done=false', res.rightList[0] && res.rightList[0].done === false);
  // 第二步：本台向 K9ABC 报 RR73 → 触发通联
  res = e.step(feed(2, [['BA4IHB K9ABC RR73', 'TX']]), { currentFreqHz: 7075000, armedIds: new Set([]), spots: [spot] });
  assert('报 RR73 后触发 QSO_DONE 提示', kinds(res.alerts).includes('QSO_DONE'));
  assert('报 RR73 后该 spot done=true', res.rightList[0] && res.rightList[0].done === true);
  assert('doneCalls 含 K9ABC', Array.isArray(res.doneCalls) && res.doneCalls.includes('K9ABC'));
}
console.log('\n== 场景8：对方报 73 收尾（RX），同样标记已通联 ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB' });
  const spot = mkSpot(51, 'N7XYZ', 7.158, 'US-9999', 'Y Park', false);
  let res = e.step(feed(1, [['N7XYZ BA4IHB 73', 'RX']]), { currentFreqHz: 7158000, armedIds: new Set([]), spots: [spot] });
  assert('对方报 73 触发 QSO_DONE', kinds(res.alerts).includes('QSO_DONE'));
  assert('该 spot done=true', res.rightList[0] && res.rightList[0].done === true);
}
console.log('\n== 场景9：普通呼号对话(非 73)不误判为通联 ==');
{
  const e = new HuntEngine({ myCall: 'BA4IHB' });
  const spot = mkSpot(61, 'K2B', 7.075, 'US-0002', 'A Park', false);
  let res = e.step(feed(1, [['K2B BA4IHB -10', 'RX']]), { currentFreqHz: 7075000, armedIds: new Set([]), spots: [spot] });
  assert('无 73 不触发 QSO_DONE', !kinds(res.alerts).includes('QSO_DONE'));
  assert('该 spot done=false', res.rightList[0] && res.rightList[0].done === false);
}

console.log('\nRESULT: pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
