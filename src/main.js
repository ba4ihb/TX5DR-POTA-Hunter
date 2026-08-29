'use strict';
/**
 * main.js — Electron 主进程。
 *
 * 职责：
 *   - 创建原生窗口、安全加载渲染层
 *   - 通过 IPC 向渲染层暴露「协议/业务」能力（登录、连接、解码监听、spot 拉取、切频、发射）
 *   - 持有 singletons：TX5DRClient、POTA spot 轮询、HuntEngine
 *
 * 安全注意（开源/隐私）：
 *   - 凭证仅在运行时由用户在界面输入，绝不写盘明文；也绝不写进仓库。
 *   - 本进程不做任何遥测/上传；仅连接用户填写的 TX-5DR 地址与 pota.app。
 */

const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');

const TX5DRClient = require('./core/tx5dr-client');
const { parseDecodeFeed, adaptDecodeRows } = require('./core/decode-parser');
const { fetchSpots } = require('./core/pota-spot');
const { HuntEngine } = require('./core/hunt-engine');
const { loadPresets } = require('./config');

let mainWindow = null;
let client = null;          // TX5DRClient 单例
let engine = new HuntEngine({ myCall: 'BA4IHB' });
let potaTimer = null;
let potaSpots = [];         // 最近一次成功拉取的 spots
let armedIds = new Set();   // 已勾选的 spot id
let lastRf = { frequency: 0, vfo: '', modes: [] };
let autoCallEnabled = false;   // 自动呼叫开关(默认关闭，防误发射)

function pushToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// ---------- POTA spot 轮询 ----------
async function pollPota() {
  try {
    const r = await fetchSpots({});
    potaSpots = r.spots || [];
    pushToRenderer('spot-update', { spots: potaSpots, count: potaSpots.length, fetchedAt: r.fetchedAt });
  } catch (e) {
    pushToRenderer('pota-error', { message: e.message });
  }
}

// ---------- 引擎心跳：驱动 hunt-engine ----------
let lastAutoCall = { call: '', at: 0 };
function engineTick() {
  // 用最近一次 RF 频率 + 最近解码帧作为引擎输入；无解码数据时仍输出右侧列表/状态
  const feed = engine._lastFeed || { cycle: 0, rows: [] };
  const res = engine.step(feed, {
    currentFreqHz: lastRf.frequency,
    armedIds,
    spots: potaSpots,
  });
  pushToRenderer('engine-state', res);
  // 若引擎建议切频（且当前未在做，避免重复），通过 client 下发
  if (res.action && res.action.kind === 'switchFreq' && client && client.connected) {
    client.setFrequency(res.action.toHz);
  }
  // ★ 自动呼叫(需开关开启)：当前频率解出 POTA 台(且已选呼号开始监听) → 调用面板自动呼叫。
  // 同一呼号 60s 内不重复；CALL_READY 才是"当前频率出现"。
  if (autoCallEnabled && res.autoCallTarget && client && client.connected && client.operatorId) {
    const call = res.autoCallTarget.callsign || '';
    const now = Date.now();
    if (call && !(call === lastAutoCall.call && now - lastAutoCall.at < 60000)) {
      console.log('[auto-call] → ' + call + ' (' + (res.autoCallTarget.text || '') + ')');
      client.requestCall(call);
      pushToRenderer('auto-call', { callsign: call });
      lastAutoCall = { call, at: now };
    }
  }
  // 开关关闭时，若正处于自动呼叫中，主动取消（避免误发射残留）
  if (!autoCallEnabled && client && client.operatorId && lastAutoCall.call) {
    client.cancelRequestCall();
    lastAutoCall = { call: '', at: 0 };
  }
}

function startEngine() {
  // 解码以 ~2s 一节拍喂入；引擎对"缺时序"按 cycle 增量判定。
  setInterval(engineTick, 500);
}

// ---------- IPC ----------
function regIpc() {
  // 连接预设(自用/局域网) → 渲染层填充下拉框
  ipcMain.handle('get-presets', async () => {
    const presets = loadPresets();
    return { ok: true, presets };
  });

  // 获取可用操作员(呼号)列表
  ipcMain.handle('get-operators', async () => {
    if (!client) throw new Error('请先登录连接');
    const ops = await client.getOperators();
    return { ok: true, operators: ops };
  });

  // 按呼号/操作员 开始监听
  ipcMain.handle('start-operator', async (_e, op) => {
    if (!client) throw new Error('请先登录连接');
    const r = await client.startOperator(op);
    return { ok: true, how: r && r.how };
  });

  // 停止监听
  ipcMain.handle('stop-operator', (_e, op) => {
    if (client) client.stopOperator(op);
    return { ok: true };
  });

  // 自动呼叫开关
  ipcMain.handle('get-auto-call', () => ({ ok: true, enabled: autoCallEnabled }));
  ipcMain.handle('toggle-auto-call', (_e, on) => {
    autoCallEnabled = !!on;
    if (!autoCallEnabled && client) client.cancelRequestCall();
    pushToRenderer('auto-call-state', { enabled: autoCallEnabled });
    return { ok: true, enabled: autoCallEnabled };
  });

  ipcMain.handle('login', async (_e, payload) => {
    const { baseUrl, username, password, token } = payload || {};
    client = new TX5DRClient({ baseUrl, username, password, token });
    const jwt = await client.login();
    client.setAutoReconnect(true);   // 开启自动重连(结合心跳，解决随时掉线)
    client.on('rf', (rf) => { lastRf = rf; pushToRenderer('rf', rf); engineTick(); });
    client.on('decode', (rows, pack) => {
      // 解码不再在 UI 展示（用户要求）；仅内部驱动 hunt-engine。
      // rows = tx5dr-client 结构化解码行(_parseDecodeLine 输出)，pack = slotPackUpdated.data。
      const cycle = (pack && pack.slotId) || 0;
      const adapted = adaptDecodeRows(rows, cycle);
      engine._lastFeed = { cycle, rows: adapted };
    });
    client.on('status', (s) => pushToRenderer('reconnect-status', s));
    client.on('error', (e) => pushToRenderer('login-error', { message: e.message }));
    client.on('operatorsList', (ops) => pushToRenderer('operators-list', { operators: ops }));
    client.on('operatorStatus', (st) => pushToRenderer('operator-status', st));
    client.on('radioStatus', (rs) => {
      // 面板电台连接状态: 未连接时明确提示(否则用户以为在追台其实是空的)
      const disconnected = rs && (rs.connected === false || rs.disconnected || /disconnected|not connected|未连接/i.test(String(rs.status||'')));
      pushToRenderer('radio-status', { connected: !(disconnected), status: rs && (rs.status || rs.connected) });
    });
    client.on('pluginLog', (pl) => {
      if (pl && pl.message && /电台未连接|not connected|radioDisconnected/i.test(pl.message)) {
        pushToRenderer('radio-status', { connected: false, warn: pl.message });
      }
    });
    return { ok: true, jwtLen: jwt ? jwt.length : 0 };
  });

  ipcMain.handle('connect', async () => {
    if (!client) throw new Error('请先登录');
    await client.connect();
    return { ok: true };
  });

  ipcMain.handle('set-frequency', (_e, f) => {
    if (!client) throw new Error('未连接');
    client.setFrequency(f);
    return { ok: true };
  });

  ipcMain.handle('select-vfo', (_e, vfo) => {
    if (client) client.selectVfo(vfo);
    return { ok: true };
  });

  ipcMain.handle('transmit', (_e, tx) => {
    if (client) client.transmit(tx);
    return { ok: true };
  });

  ipcMain.handle('send-text', (_e, text) => {
    if (client) client.sendText(text);
    return { ok: true };
  });

  // 勾选/取消 spot（方格对号）
  // 勾选/取消 spot（方格对号）——勾选时将该台加入面板追台队列(面板 standard-qso 插件自动QSO+QSY)
  ipcMain.handle('toggle-armed', (_e, id) => {
    if (armedIds.has(id)) { armedIds.delete(id); } else { armedIds.add(id);
      // 找到该 spot 的呼号, 加入追台队列
      const spot = potaSpots.find((s) => s.id === id);
      const call = spot && (spot.activator || spot.callsign);
      if (call && client && client.connected && client.operatorId) { client.enqueueOperatorQueueTarget(call); console.log('[hunt] 加入追台队列 -> ' + call); }
    }
    return { ok: true, armed: Array.from(armedIds) };
  });
  ipcMain.handle('poll-pota', async () => {
    try {
      const r = await fetchSpots({});
      potaSpots = r.spots || [];
      pushToRenderer('spot-update', { spots: potaSpots, count: potaSpots.length, fetchedAt: r.fetchedAt });
      return { ok: true, count: potaSpots.length, fetchedAt: r.fetchedAt };
    } catch (e) {
      pushToRenderer('pota-error', { message: e.message });
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('get-engine', () => engine.statust ? {} : {});
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 620,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#101418' : '#f7f8fa',
    title: 'TX-5DR POTA 追台助手',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow.removeMenu();
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  regIpc();
  createWindow();
  pollPota();
  startEngine();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 断开时清理
app.on('before-quit', () => {
  if (client) client.close();
  if (potaTimer) clearInterval(potaTimer);
});
