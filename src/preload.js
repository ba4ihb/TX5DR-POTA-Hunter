'use strict';
/**
 * preload.js — 渲染层与主进程的安全 IPC 桥。
 * 使用 contextBridge 暴露最小 API，绝不直接开放 node。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // 连接层
  login: (payload) => ipcRenderer.invoke('login', payload),
  connect: () => ipcRenderer.invoke('connect'),
  getPresets: () => ipcRenderer.invoke('get-presets'),
  // 控制
  setFrequency: (f) => ipcRenderer.invoke('set-frequency', f),
  selectVfo: (v) => ipcRenderer.invoke('select-vfo', v),
  transmit: (tx) => ipcRenderer.invoke('transmit', tx),
  sendText: (t) => ipcRenderer.invoke('send-text', t),
  // 业务
  toggleArmed: (id) => ipcRenderer.invoke('toggle-armed', id),
  pollPota: () => ipcRenderer.invoke('poll-pota'),
  // 操作员(呼号)选择 / 监听
  getOperators: () => ipcRenderer.invoke('get-operators'),
  startOperator: (op) => ipcRenderer.invoke('start-operator', op),
  stopOperator: (op) => ipcRenderer.invoke('stop-operator', op),
  // 自动呼叫开关
  getAutoCall: () => ipcRenderer.invoke('get-auto-call'),
  toggleAutoCall: (on) => ipcRenderer.invoke('toggle-auto-call', on),
  // 事件订阅（主进程 -> 渲染层）
  onRf: (cb) => ipcRenderer.on('rf', (_e, p) => cb(p)),
  onDecode: (cb) => ipcRenderer.on('decode', (_e, p) => cb(p)),
  onSpotUpdate: (cb) => ipcRenderer.on('spot-update', (_e, p) => cb(p)),
  onPotaError: (cb) => ipcRenderer.on('pota-error', (_e, p) => cb(p)),
  onEngineState: (cb) => ipcRenderer.on('engine-state', (_e, p) => cb(p)),
  onLoginError: (cb) => ipcRenderer.on('login-error', (_e, p) => cb(p)),
  onReconnect: (cb) => ipcRenderer.on('reconnect-status', (_e, p) => cb(p)),
  onOperatorsList: (cb) => ipcRenderer.on('operators-list', (_e, p) => cb(p)),
  onOperatorStatus: (cb) => ipcRenderer.on('operator-status', (_e, p) => cb(p)),
  onRadioStatus: (cb) => ipcRenderer.on('radio-status', (_e, p) => cb(p)),
  onAutoCall: (cb) => ipcRenderer.on('auto-call', (_e, p) => cb(p)),
  onAutoCallState: (cb) => ipcRenderer.on('auto-call-state', (_e, p) => cb(p)),
});
