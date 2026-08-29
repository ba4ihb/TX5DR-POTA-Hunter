'use strict';
/**
 * renderer.js — 前端逻辑：连接表单 + POTA spot 分区展示(当前频率/其他频率) + 方格追踪 + 告警。
 * 不再展示 RX 解码表：解电台内静默由主进程处理，仅供自动通联判断；这里聚焦 spot 列表与追踪。
 * 通过 window.api（preload 注入）与主进程通信，contextBridge 已把 'api' 暴露为全局绑定，
 * 故本地用别名 bridge 避免词法声明冲突。
 */

const $ = (id) => document.getElementById(id);
const bridge = window.api;

const state = {
  connected: false,
  freq: 0,
  vfo: '',
  modes: [],
  spots: [],
  armed: new Set(),
  myBandOnly: false,
  doneCalls: new Set(),      // 已通联呼号(来自 engine qsoDone/doneCalls)
  otherBand: '',             // 其他频率-波段筛选(''=全部)
  otherMode: '',             // 其他频率-模式筛选(''=全部)
  otherCountry: '',          // 其他频率-国家筛选(''=全部)
  otherCall: '',             // 其他频率-呼号过滤(''=全部)
  operators: [],             // 可用操作员(呼号)列表 {id, callsign}
  listening: false,          // 是否已在监听
  autoCall: false,           // 自动呼叫开关(默认关闭)
};

// 波段标准顺序(用于下拉排序)
const BAND_ORDER = ['160m', '80m', '40m', '30m', '20m', '17m', '15m', '12m', '10m', '6m', '2m', '70cm'];
function bandRank(b) {
  const i = BAND_ORDER.indexOf(b);
  return i === -1 ? 999 : i;
}

// ---------- 工具 ----------
function fmtFreq(hz) {
  if (!hz) return '--';
  const mhz = hz / 1e6;
  return mhz.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') + ' MHz';
}
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function bandFromMhz(mhz) {
  if (!mhz || !isFinite(mhz)) return '';
  // TX-5DR / IARU 波段频率表(与 TX-5DR bundle 一致)
  if (mhz >= 1.8 && mhz < 2.0) return '160m';
  if (mhz >= 3.5 && mhz < 4.0) return '80m';
  if (mhz >= 5.0 && mhz < 5.5) return '60m';
  if (mhz >= 7.0 && mhz < 7.4) return '40m';
  if (mhz >= 10.1 && mhz < 10.2) return '30m';
  if (mhz >= 14.0 && mhz < 14.4) return '20m';
  if (mhz >= 18.068 && mhz < 18.17) return '17m';
  if (mhz >= 21.0 && mhz < 21.45) return '15m';
  if (mhz >= 24.89 && mhz < 25.0) return '12m';
  if (mhz >= 28.0 && mhz < 30.0) return '10m';
  if (mhz >= 50 && mhz < 54) return '6m';
  if (mhz >= 144 && mhz < 148) return '2m';
  if (mhz >= 420 && mhz < 450) return '70cm';
  return '';
}
function myBand(band) {
  const cur = bandFromMhz(state.freq / 1e6);
  return cur && band === cur;
}
function onNowFreq(s) {
  // 按波段划分: 当前频率属于哪个波段, 该波段内所有 spot 都算"当前频率"(不再用5kHz绝对差)
  if (!s || !s.frequencyMHz) return false;
  if (!state.freq) return false;
  const curBand = bandFromMhz(state.freq / 1e6);
  if (!curBand) return false;
  return bandFromMhz(s.frequencyMHz) === curBand;
}

// ---------- 连接预设 ----------
async function loadPresets() {
  try {
    const res = await bridge.getPresets();
    const presets = (res && res.presets) || [];
    const sel = $('presetSel');
    // 保留手动项，追加预设
    presets.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.preset || '';
      opt.textContent = p.label || p.preset;
      opt.dataset.url = p.remoteUrl || '';
      opt.dataset.user = p.username || '';
      opt.dataset.mycall = p.myCall || '';
      sel.appendChild(opt);
    });
    sel.addEventListener('change', () => {
      const opt = sel.options[sel.selectedIndex];
      if (opt && opt.dataset.url) {
        $('baseUrl').value = opt.dataset.url;
        $('username').value = opt.dataset.user;
        state.myCall = opt.dataset.mycall || 'MYCALL';
        $('footInfo').textContent = '呼号: ' + state.myCall;
      }
    });
  } catch (e) { /* 预设加载失败不致命 */ }
}

function bindConn() {
  $('authMode').addEventListener('change', () => {
    const mode = $('authMode').value;
    $('userField').classList.toggle('hidden', mode !== 'password');
    $('passField').classList.toggle('hidden', mode !== 'password');
    $('tokenField').classList.toggle('hidden', mode !== 'token');
  });

  $('btnLogin').addEventListener('click', async () => {
    const baseUrl = $('baseUrl').value.trim();
    const mode = $('authMode').value;
    const payload = { baseUrl };
    if (mode === 'password') { payload.username = $('username').value.trim(); payload.password = $('password').value; }
    else { payload.token = $('token').value.trim(); }
    setConnError('');
    try {
      await bridge.login(payload);
      await bridge.connect();
      state.connected = true;
      // 登录后只点亮圆点，不折叠(保持连接区展开，方便"测试连接→选呼号")。
      // 折叠发生在「开始监听」成功后。
      setConnLight(true);
      $('connError').classList.add('hidden');
      // 自动触发测试连接(拉呼号)，减少一步
      setTimeout(doTest, 900); // 登录成功后延迟拉呼号, 等 WS 就绪避免断开
    } catch (e) {
      setConnLight(false);
      setConnError(e.message || '登录/连接失败');
    }
  });

  $('btnDisconnect').addEventListener('click', async () => {
    state.connected = false;
    setConn(false);
  });
  // 展开连接面板(从折叠状态条)
  const expandBtn = $('btnExpandConn');
  if (expandBtn) expandBtn.addEventListener('click', () => toggleConnPanel(true));
}

function setConn(on) {
  const dot = $('connDot');
  dot.classList.toggle('on', on);
  $('btnLogin').classList.toggle('hidden', on);
  $('btnDisconnect').classList.toggle('hidden', !on);
  // 连接成功后折叠连接面板，只留一条状态条，减少杂乱；断开时展开
  const panel = $('connPanel');
  if (panel) {
    panel.classList.toggle('collapsed', on);
    if (on) { const t = $('connBarText'); if (t) t.textContent = '已连接'; const d = $('connBarDot'); if (d) d.classList.add('on'); }
    else { const t = $('connBarText'); if (t) t.textContent = '未连接'; const d = $('connBarDot'); if (d) d.classList.remove('on'); }
  }
}
// 展开/收起连接面板
function toggleConnPanel(expand) {
  const panel = $('connPanel');
  if (panel) panel.classList.toggle('collapsed', !expand);
}
// 轻量连接状态：只点亮圆点/切换登录按钮，不折叠面板(便于后续测试连接+选呼号)
function setConnLight(on) {
  const dot = $('connDot');
  dot.classList.toggle('on', on);
  $('btnLogin').classList.toggle('hidden', on);
  $('btnDisconnect').classList.toggle('hidden', !on);
}
function setConnError(msg) {
  const el = $('connError');
  if (msg) { el.textContent = msg; el.classList.remove('hidden'); }
  else { el.classList.add('hidden'); }
}

// ---------- 测试连接 / 选呼号 / 开始监听 ----------
async function doTest() {
  setConnError('');
  try {
    // 用已登录 client 拉操作员列表(即测试连通 + 获取呼号)
    const res = await bridge.getOperators();
    const ops = (res && res.operators) || [];
    state.operators = ops;
    fillOperatorSel(ops);
    if (!ops.length) {
      setConnError('已连接，但未获取到可用呼号（请确认面板已配置操作员）');
      $('btnListen').disabled = true;
    } else {
      $('btnListen').disabled = !state.connected;
      $('listenStatus').textContent = '已连接，共 ' + ops.length + ' 个呼号';
      $('listenStatus').classList.add('on');
    }
  } catch (e) {
    $('btnListen').disabled = true;
    setConnError('测试连接失败: ' + (e.message || '未知错误'));
  }
}

function fillOperatorSel(ops) {
  const sel = $('operatorSel');
  sel.innerHTML = '<option value="">请选择呼号…</option>' +
    ops.map((o) => '<option value="' + esc(o.id) + '">' + esc(o.callsign) + '</option>').join('');
  if (ops.length === 1) { sel.value = ops[0].id; }
}

async function doListen() {
  const sel = $('operatorSel');
  const op = state.operators.find((o) => String(o.id) === sel.value) || sel.value;
  if (!op) { setConnError('请先选择呼号'); return; }
  setConnError('');
  try {
    const r = await bridge.startOperator(op);
    state.listening = true;
    setListenState(true);
    $('listenStatus').textContent = '监听中：' + (typeof op === 'object' ? op.callsign : String(op));
    $('listenStatus').classList.add('on');
    setConn(true);   // 开始监听成功 → 折叠连接面板(呼号已选好)
  } catch (e) {
    setConnError('开始监听失败: ' + (e.message || '未知错误'));
  }
}

function doStopListen() {
  const sel = $('operatorSel');
  const op = state.operators.find((o) => String(o.id) === sel.value) || sel.value;
  if (op) bridge.stopOperator(op);
  state.listening = false;
  setListenState(false);
  $('listenStatus').textContent = '已停止监听';
  $('listenStatus').classList.remove('on');
}

function setListenState(on) {
  $('btnListen').disabled = !on;      // 监听中则禁用开始
  $('btnStopListen').disabled = !on;  // 监听中则启用停止
  $('operatorSel').disabled = on;     // 监听中锁定呼号选择
}

// ---------- spot 渲染（分区）----------
function spotRowHtml(s, isNow) {
  const armed = state.armed.has(s.id);
  const call = s.activator || s.callsign || '';
  const done = s.done || state.doneCalls.has(String(call).toUpperCase());
  // 完成态标记：不再显示方格，改成「已通联」徽标
  const mark = done
    ? '<span class="dot-done" title="已通联">●</span>'
    : (armed
        ? '<span class="checkbox armed" data-check role="checkbox" aria-checked="true">✓</span>'
        : '<span class="checkbox" data-check role="checkbox" aria-checked="false"></span>');
  const doneTag = done ? ' <span class="done-badge">已通联</span>' : '';
  const freqTxt = s.frequencyMHz != null ? s.frequencyMHz.toFixed(3) : '--';
  return `<div class="spot-row ${armed ? 'armed' : ''} ${done ? 'done' : ''} ${isNow ? 'nowfreq' : ''}" data-id="${esc(s.id)}" data-armed="${armed ? '1' : '0'}">
    <span class="cell-mark">${mark}</span>
    <span class="call">${esc(call)}${s.parkRef ? ' <span class="park">' + esc(s.parkRef) + '</span>' : ''}` +
    `<span class="park"> · ${esc(s.parkName || s.name || '')}</span></span>
    <span class="freq">${freqTxt}</span>
    <span class="mode">${esc(s.mode || '')}</span>
    <span class="track">${done ? doneTag : (armed ? '<span class="armed-tag">追台</span>' : '')}</span>
  </div>`;
}

function renderSpots() {
  let spots = state.spots;
  if (state.myBandOnly) spots = spots.filter((s) => myBand(s.band));
  $('spotCount').textContent = spots.length + ' 条';

  // 当前频率区主波段: 优先用用户手动选的波段筛选(otherBand); 未选时用面板实际频率的波段
  const nowBand = state.otherBand || (bandFromMhz(state.freq / 1e6) || '');
  const onNow = (s) => !!(nowBand && s.band === nowBand);
  const now = spots.filter(onNow);
  let other = spots.filter((s) => !onNow(s));

  // 统一的筛选(波段/模式/国家/呼号) —— 同时作用于 当前频率 与 其他频率
  const applyFilters = (arr) => {
    let r = arr;
    if (state.otherBand) r = r.filter((s) => s.band === state.otherBand);
    if (state.otherMode) r = r.filter((s) => s.mode === state.otherMode);
    if (state.otherCountry) r = r.filter((s) => s.country === state.otherCountry);
    if (state.otherCall) { const q = state.otherCall.toUpperCase(); r = r.filter((s) => (s.activator || '').toUpperCase().includes(q)); }
    return r;
  };
  let nowF = applyFilters(now);
  other = applyFilters(other);

  // 当前频率提示(应用筛选后)
  $('myBandHint').textContent = state.myBandOnly ? '仅 ' + (bandFromMhz(state.freq / 1e6) || '—') : '';

  const nowBox = $('nowFreqList');
  nowBox.innerHTML = nowF.length
    ? nowF.map((s) => spotRowHtml(s, true)).join('')
    : '<div class="empty">当前频率暂无符合条件的 POTA spot（或已全部通联/QRT）。</div>';

  const otherBox = $('otherFreqList');
  otherBox.innerHTML = other.length
    ? other.map((s) => spotRowHtml(s, false)).join('')
    : '<div class="empty">其他频率暂无符合条件的 POTA spot。</div>';

  $('nowGroupNote').textContent = '（点方格加对号 → 自动追台；完成通联后变 ● 已通联）';
  $('otherGroupNote').textContent = '共 ' + other.length + ' 条';

  populateOtherFilters(spots);
}

// 从当前(未筛选)spot 集合提取唯一 波段/模式/国家, 填充其他频率下拉; 保留当前选中值
function populateOtherFilters(spots) {
  const bands = [...new Set(spots.map((s) => s.band).filter(Boolean))].sort((a, b) => bandRank(a) - bandRank(b));
  const modes = [...new Set(spots.map((s) => s.mode).filter(Boolean))].sort();
  // 只显示当前出现过的国家(码 · 中文名)，按出现次数降序
  const cnt = new Map();
  spots.forEach((s) => { if (s.country) cnt.set(s.country, (cnt.get(s.country) || 0) + 1); });
  const countries = [...cnt.keys()].sort((a, b) => (cnt.get(b) - cnt.get(a)) || a.localeCompare(b));
  fillSelect($('otherBandSel'), bands, state.otherBand, '全部波段');
  fillSelect($('otherModeSel'), modes, state.otherMode, '全部模式');
  // 国家下拉：value=code，label=code · 中文名
  fillSelect($('otherCountrySel'), countries, state.otherCountry, '全部国家', (c) => {
    const label = (c + ' · ') + (countryNameFromCode(c) || c);
    return label;
  });
}

// 从国家码推断中文名(bundle 外简单查表；renderer 侧不引入 countries 全量，用 spot 自带 countryName 兜底)
function countryNameFromCode(code) {
  // 从当前 spots 里找一条带该国家码的，取其 countryName
  const hit = state.spots.find((s) => s.country === code && s.countryName);
  return hit ? hit.countryName : '';
}

function fillSelect(sel, items, current, placeholder, labelFn) {
  // 若当前值不在候选里(如筛选后该波段无 spot), 复位为空
  let cv = current;
  if (cv && items.indexOf(cv) === -1) { cv = null; }
  const lbl = labelFn || ((v) => v);
  sel.innerHTML = '<option value="">' + placeholder + '</option>' +
    items.map((v) => '<option value="' + esc(v) + '">' + esc(lbl(v)) + '</option>').join('');
  sel.value = cv || '';
}

// 方格点击：用事件委托(绑定一次)。armed 状态直接存 DOM(html data-armed)，不依赖 JS 状态同步(避免闭包/时序问题)。
function bindSpotClicks() {
  for (const boxId of ['nowFreqList', 'otherFreqList']) {
    const box = $(boxId);
    if (!box || box.getAttribute('data-bound')) continue;
    box.setAttribute('data-bound', '1');
    box.addEventListener('click', async (e) => {
      const chk = e.target.closest('[data-check]');
      if (!chk) return;
      e.preventDefault();
      e.stopPropagation();
      const row = chk.closest('.spot-row');
      if (!row) return;
      const id = row.getAttribute('data-id');
      const wasArmed = row.getAttribute('data-armed') === '1';
      const nextArmed = !wasArmed;
      row.setAttribute('data-armed', nextArmed ? '1' : '0');
      row.classList.toggle('armed', nextArmed);
      // 更新标记(checkbox.armed / dot-done)与追台标签
      const checkSpan = row.querySelector('[data-check]');
      if (checkSpan) { checkSpan.classList.toggle('armed', nextArmed); checkSpan.textContent = nextArmed ? '✓' : ''; checkSpan.setAttribute('aria-checked', String(nextArmed)); }
      const track = row.querySelector('.track');
      if (track) track.innerHTML = nextArmed ? '<span class="armed-tag">追台</span>' : '';
      // 同步到后端 main.js(armedIds) 供追台引擎使用
      try { await bridge.toggleArmed(id); } catch (_) {}
    });
  }
}

// ---------- 自动呼叫开关展示 ----------
function renderAutoCall() {
  const btn = $('btnAutoCall');
  const sp = $('autoCallState');
  if (sp) sp.textContent = state.autoCall ? '开' : '关';
  if (btn) btn.classList.toggle('on', state.autoCall);
}
function toast(msg) {
  const bar = $('alertBar');
  if (bar) { bar.insertAdjacentHTML('beforeend', '<span class="toast">' + msg + '</span>'); setTimeout(() => { const t = document.querySelector('.toast'); if (t) t.remove(); }, 5000); }
}

// ---------- 告警展示 ----------
function renderAlert(res) {
  const bar = $('alertBar');
  const alerts = (res && res.alerts) || [];
  // 刷新已通联集合
  if (res && res.doneCalls) {
    state.doneCalls = new Set(res.doneCalls.map((c) => String(c).toUpperCase()));
  }
  $('doneCount').textContent = state.doneCalls.size;
  if (!alerts.length) { bar.innerHTML = ''; return; }
  bar.innerHTML = alerts.slice(-6).map((a) => {
    let cls = 'warn';
    if (a.kind === 'QSO_DONE') cls = 'ok';
    else if (a.kind === 'QRT_REMOVE') cls = 'ok';
    else if (a.kind === 'CALL_READY') cls = 'ok';
    return `<div class="alert-item ${cls}">${esc(a.message)}</div>`;
  }).join('');
  $('engineChip').textContent = '追台 · 空闲' + (res.stats ? res.stats.silenceCycles : 0);
}

// ---------- 事件订阅 ----------
function bindEvents() {
  bridge.onRf((rf) => {
    state.freq = rf.frequency || 0;
    state.vfo = rf.vfo || '';
    state.modes = rf.modes || [];
    $('rfStatus').textContent = '频率 ' + fmtFreq(state.freq);
    $('freqNow').textContent = fmtFreq(state.freq);
    $('modeInfo').textContent = (state.modes && state.modes.length) ? state.modes.join('/') : '—';
    renderSpots();
  });

  bridge.onSpotUpdate((p) => {
    state.spots = p.spots || [];
    renderSpots();
  });
  bridge.onPotaError(() => {
    $('spotChip').textContent = 'POTA 获取失败';
    $('spotCount').textContent = '获取失败';
  });
  bridge.onEngineState((res) => { renderAlert(res); });
  bridge.onLoginError((p) => { setConnError(p.message); setConn(false); state.connected = false; });
  bridge.onReconnect((s) => { setConnLight(!!s.connected); state.connected = !!s.connected; });

  $('btnPoll').addEventListener('click', () => bridge.pollPota());
  $('btnClearArmed').addEventListener('click', async () => {
    const ids = Array.from(state.armed);
    for (const id of ids) { await bridge.toggleArmed(id); }
    state.armed.clear();
    renderSpots();
  });
  $('btnMyBand').addEventListener('click', () => {
    state.myBandOnly = !state.myBandOnly;
    $('btnMyBand').classList.toggle('primary', state.myBandOnly);
    renderSpots();
  });

  // 其他频率 波段/模式 筛选
  $('otherBandSel').addEventListener('change', (e) => {
    state.otherBand = e.target.value;
    renderSpots();
  });
  $('otherModeSel').addEventListener('change', (e) => {
    state.otherMode = e.target.value;
    renderSpots();
  });
  $('otherCountrySel').addEventListener('change', (e) => {
    state.otherCountry = e.target.value;
    renderSpots();
  });
  $('otherCallFilter').addEventListener('input', (e) => {
    state.otherCall = e.target.value;
    renderSpots();
  });
  $('otherClearFilter').addEventListener('click', () => {
    state.otherBand = '';
    state.otherMode = '';
    state.otherCountry = '';
    state.otherCall = '';
    $('otherBandSel').value = '';
    $('otherModeSel').value = '';
    $('otherCountrySel').value = '';
    $('otherCallFilter').value = '';
    renderSpots();
  });

  // 自动呼叫开关（默认关；开启=会真实发射，高亮警示）
  $('btnAutoCall').addEventListener('click', async () => {
    const next = !state.autoCall;
    const r = await bridge.toggleAutoCall(next);
    state.autoCall = !!(r && r.enabled);
    renderAutoCall();
  });
  bridge.onAutoCallState((p) => { state.autoCall = !!(p && p.enabled); renderAutoCall(); });
  bridge.onAutoCall((p) => { if (p && p.callsign) toast('自动呼叫 → ' + p.callsign); });

  // 测试连接 / 选呼号 / 开始监听
  $('btnTest').addEventListener('click', doTest);
  $('btnListen').addEventListener('click', doListen);
  $('btnStopListen').addEventListener('click', doStopListen);

  bridge.onOperatorsList((p) => {
    const ops = (p && p.operators) || [];
    state.operators = ops;
    fillOperatorSel(ops);
  });
  bridge.onOperatorStatus((st) => {
    // 操作员状态更新(供展示, 可选)
  });
  bridge.onRadioStatus((st) => {
    // 面板电台连接状态: 未连接时醒目提示(否则用户以为在追台其实是空转)
    const el = document.getElementById('radioWarn');
    if (st && st.connected === false) {
      if (el) { el.classList.remove('hidden'); el.textContent = '⚠ 面板电台未连接！无法真正发射/通联（请在 TX-5DR 面板确认 Radio 已连上电台）'; }
      if (st.warn) console.warn('[radio] ' + st.warn);
    } else {
      if (el) el.classList.add('hidden');
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  bindConn();
  bindEvents();
  loadPresets();
  bindSpotClicks();
  bridge.pollPota();
  // 初始化自动呼叫开关状态
  bridge.getAutoCall().then((r) => { state.autoCall = !!(r && r.enabled); renderAutoCall(); });
});
