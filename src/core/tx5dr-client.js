'use strict';
/**
 * tx5dr-client.js — 与 TX-5DR（TX-5DR 远程电台面板，OpenWebRX+ 衍生）通信的协议客户端。
 *
 * ★ 协议经真实链接实测确认（非猜测）：
 *   消息格式为 { type, timestamp, data }（不是 {type,params}）。
 *   WS 鉴权流程：
 *     连上 WS(?token=&operatorId=) → 服务器回 {type:"authRequired"}
 *     → 客户端发 {type:"authToken", data:{ jwt }}  → 服务器回 {type:"authResult", data:{success,role,label,operatorIds}}
 *     → 进入会话，收到握手/状态消息。
 *
 *   关键 server→client 消息（data 承载）：
 *     authResult          鉴权结果 {success, role, label(呼号), operatorIds[]}
 *     bootstrapStatusChanged  启动完成 {lifecycle, bootSessionId, ...}
 *     systemStatus        解码状态 {isRunning, isDecoding, currentMode:{name:"FT8",slotMs,...}}
 *     frequencyChanged    当前频率 {frequency(Hz), mode...}
 *     modeChanged         当前模式 {name, slotMs, ...}
 *     radioStatusChanged  电台连接 {connected, status...}
 *     operatorsList       操作员列表 {operators:[{id, isActive, isTransmitting, hasTransmitIntent, current...}]}
 *     cwDecoderStatus     CW解码器状态 {enabled, state, config...}
 *     slotStart / subWindow   FT8 时序 {slotInfo:{id, cycleNumber, utcSeconds, startMs, ...}}
 *     cwKeyerStatus       CW 键控器状态
 *     error               {message:"handshake_required"/"authentication_required", code}
 *     accessDenied        {reason}
 *
 *   关键 client→server 消息：
 *     authToken {jwt}           —— 完成 WS 鉴权(必须)
 *     clientHandshake {}        —— 触发会话握手(服务器可能要求)
 *     setClientSelectedOperator {selectedOperatorId}
 *     startOperator {operatorId} / stopOperator {operatorId}
 *     setFrequency / vfo_select / transmit / sendText / cwDecoderStart 等控制
 *
 * 鉴权(REST)：POST /api/auth/login-password {username,password} → {jwt, role}
 *             之后 REST 带 Authorization: Bearer <jwt>。
 */

const https = require('https');
const http = require('http');
const WebSocket = require('ws');
const EventEmitter = require('events');

function parseJson(s) { try { return JSON.parse(s); } catch (e) { return null; } }

class TX5DRClient extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.baseUrl = (opts.baseUrl || '').replace(/\/$/, '');
    this.username = opts.username || '';
    this.password = opts.password || '';
    this.token = opts.token || '';
    this.myCall = opts.myCall || '';
    this.ws = null;
    this.connected = false;
    this.handshaken = false;      // 会话握手完成
    this.authenticated = false;   // authResult success
    this.operators = [];
    this.status = { frequency: 0, mode: '', running: false, decoding: false };
    this._reconnectTimer = null;
    this._shouldReconnect = false;
    this.operatorId = null;       // 当前操作员 id
    // 客户端实例 id（服务器要求 clientHandshake 必带，≥1 字符即可）
    this.clientInstanceId = opts.clientInstanceId || ('pota-helper-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8));
  }

  // ---------- 底层 REST（http/https 自适应） ----------
  _rest(method, path, body, authHeader) {
    return new Promise((resolve, reject) => {
      let u;
      try { u = new URL(this.baseUrl + path); } catch (e) { return reject(new Error('无效的连接地址: ' + this.baseUrl)); }
      const isTLS = u.protocol === 'https:';
      const opts = { method, hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { 'Content-Type': 'application/json' } };
      if (isTLS) opts.rejectUnauthorized = false;
      if (authHeader) opts.headers.Authorization = authHeader;
      const lib = isTLS ? https : http;
      const r = lib.request(opts, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
      r.on('error', reject);
      r.setTimeout(20000, () => r.destroy(new Error('网络超时')));
      if (body) r.write(JSON.stringify(body)); r.end();
    });
  }

  async login() {
    if (this.token) { const r = await this._rest('POST', '/api/auth/login', { token: this.token }); return this._extractJwt(r); }
    const r = await this._rest('POST', '/api/auth/login-password', { username: this.username, password: this.password });
    return this._extractJwt(r);
  }

  _extractJwt(r) {
    const j = parseJson(r.body);
    const t = j && (j.jwt || j.token || j.accessToken || (j.data && (j.data.token || j.data.accessToken)));
    if (!t) throw new Error('登录失败(HTTP ' + r.status + '): ' + String(r.body).slice(0, 200));
    this.jwt = t; this.myCall = this.myCall || (j && j.callsign) || '';
    return t;
  }

  async me() { const r = await this._rest('GET', '/api/auth/me', null, 'Bearer ' + this.jwt); return { status: r.status, body: parseJson(r.body) }; }

  // ---------- WS 连接（真实协议：?token=&operatorId= + authToken 鉴权） ----------
  _wsUrl() {
    const u = new URL(this.baseUrl);
    const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams();
    if (this.jwt) params.set('token', this.jwt);
    if (this.operatorId) params.set('operatorId', this.operatorId);
    return proto + '//' + u.host + '/api/ws' + (params.toString() ? '?' + params.toString() : '');
  }

  connect() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const url = this._wsUrl();
      const wsOpts = url.startsWith('wss:') ? { rejectUnauthorized: false } : {};
      const ws = new WebSocket(url, wsOpts);
      this.ws = ws;
      ws.on('open', () => { this.connected = true; this.emit('status', { connected: true }); this._startHeartbeat(); resolve(); });
      ws.on('message', (m) => this._dispatch(m.toString()));
      ws.on('close', (code, reason) => { this.connected = false; this.handshaken = false; this._stopHeartbeat(); this.emit('status', { connected: false }); this.emit('closed', { code, reason: String(reason) }); this._maybeReconnect(); });
      ws.on('error', (e) => this.emit('error', new Error('WebSocket 连接失败: ' + (e && e.message ? e.message : url))));
      setTimeout(() => { if (!this.connected) { try { ws.close(); } catch (_) {} } }, 15000);
    });
  }

  // 心跳：定期发 ping() 保持会话活跃，避免被服务器因超时断开（掉线主因）
  _startHeartbeat() {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => { this.send('ping', {}); }, 15000);
  }
  _stopHeartbeat() { if (this._heartbeatTimer) { clearInterval(this._heartbeatTimer); this._heartbeatTimer = null; } }

  _maybeReconnect() {
    if (!this._shouldReconnect || this._reconnectTimer) return;
    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      if (this._shouldReconnect) {
        this.emit('reconnecting', {});
        try {
          await this.connect();
          // 重连后重新鉴权+握手+选操作员（保持会话状态）
          this.authenticate();
          if (this.operatorId) { this.handshake({ selectedOperatorId: this.operatorId, enabledOperatorIds: [this.operatorId] }); }
        } catch (e) { this.emit('error', new Error('重连失败: ' + e.message)); }
      }
    }, 3000);
  }

  // 发送 {type, data} 消息
  send(type, data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const msg = { type, timestamp: new Date().toISOString(), ...(data !== undefined && { data }) };
      this.ws.send(JSON.stringify(msg));
    }
  }

  // 完成 WS 鉴权
  authenticate() { this.send('authToken', { jwt: this.jwt }); }

  // ---------- server→client 消息分发 ----------
  _dispatch(raw) {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    const t = m.type || '';
    const d = m.data || {};
    switch (t) {
      case 'authRequired': this.authenticate(); break;
      case 'authResult':
        this.authenticated = !!(d && d.success);
        if (d && d.success) { this.emit('authenticated', { role: d.role, label: d.label, operatorIds: d.operatorIds }); }
        else { this.emit('error', new Error(d && d.error ? '鉴权失败: ' + d.error : '鉴权失败')); }
        break;
      case 'bootstrapStatusChanged': this.handshaken = true; this.emit('bootstrap', d); break;
      case 'serverHandshakeComplete': this.handshaken = true; this.emit('handshakeComplete', d); break;
      case 'systemStatus':
        this.status.decoding = !!(d && d.isDecoding); this.status.running = !!(d && d.isRunning);
        if (d && d.currentMode) this.status.modeName = d.currentMode.name;
        this.emit('systemStatus', d); break;
      case 'frequencyChanged': this.status.frequency = (d && d.frequency) || 0; this.emit('rf', { frequency: this.status.frequency }); break;
      case 'modeChanged': this.emit('modeChanged', d || {}); break;
      case 'radioStatusChanged': this.emit('radioStatus', d || {}); break;
      case 'operatorsList': { const ops = (d && d.operators) || []; this.operators = ops; this.emit('operatorsList', ops); break; }
      case 'slotStart': case 'subWindow': this.emit('slot', { type: t, data: d }); break;
      case 'slotPackUpdated':
        // FT8/FT4 解码帧数组 frames:[{message,snr,dt,freq,confidence,operatorId,logbookAnalysis}]
        this._onSlotPack(d || {});
        break;
      case 'transmissionLog': this.emit('transmission', d || {}); break;
      case 'operatorStatusUpdate': this.emit('operatorStatus', d || {}); break;
      case 'pttStatusChanged': this.emit('ptt', d || {}); break;
      case 'pluginLog': this.emit('pluginLog', d || {}); break;
      case 'cwDecoderStatus': this.emit('cwDecoder', d || {}); break;
      case 'cwKeyerStatus': this.emit('cwKeyer', d || {}); break;
      case 'error': this.emit('serverError', d || {}); break;
      case 'accessDenied': this.emit('accessDenied', d || {}); break;
      default: this.emit('message', { type: t, data: d }); break;
    }
  }

  // ---------- 控制 ----------
  // 完成会话握手(服务器要求 clientHandshake 必带 clientInstanceId ≥1字符)
  handshake(opts = {}) {
    const data = { clientInstanceId: this.clientInstanceId, enabledOperatorIds: opts.enabledOperatorIds || (this.operatorId ? [this.operatorId] : []), selectedOperatorId: opts.selectedOperatorId || this.operatorId || null };
    this.send('clientHandshake', data);
  }
  selectOperator(operatorId) { this.operatorId = operatorId; this.send('setClientSelectedOperator', { selectedOperatorId: operatorId }); }
  // 拉操作员列表：REST 优先(返回 {id,callsign}，myCallsign≥callsign)，失败回退 WS getOperators
  async getOperators() {
    try {
      const r = await this._rest('GET', '/api/operators', null, 'Bearer ' + this.jwt);
      const j = parseJson(r.body);
      const raw = (j && (j.data || j.operators)) || [];
      if (Array.isArray(raw)) {
        this.operators = raw.map((o) => ({ id: o.id, callsign: o.myCallsign || o.callsign || '', name: o.label || o.name || '', raw: o }));
        return this.operators;
      }
    } catch (e) { /* 回退 WS */ }
    this.send('getOperators', {});
    return this.operators;
  }
  startOperator(op) { const id = typeof op === 'object' ? op.id : op; this.operatorId = id; this.send('startOperator', { operatorId: id }); }
  stopOperator(op) { const id = typeof op === 'object' ? op.id : op; this.send('stopOperator', { operatorId: id }); }
  // 请求面板向 target 呼号发起自动呼叫(内建 FT8 standard-qso 插件会按时序发射)
  requestCall(callsign, opts = {}) { this.send('operatorRequestCall', { operatorId: this.operatorId, callsign, ...opts }); }
  // 中止当前自动呼叫
  cancelRequestCall() { this.send('operatorQueueClear', { operatorId: this.operatorId }); }
  // 追台队列：将目标台加入面板 standard-qso 插件的追台队列，面板自动QSO+QSY(实测影子限土头)
  enqueueOperatorQueueTarget(callsign, opts = {}) { this.send('operatorQueueEnqueue', { operatorId: this.operatorId, callsign, ...opts }); }
  enqueueQueueTarget(...a) { this.enqueueOperatorQueueTarget(...a); }
  reorderQueue(ids) { this.send('operatorQueueReorder', { operatorId: this.operatorId, order: ids }); }
  retryQueue(callsign) { this.send('operatorQueueRetry', { operatorId: this.operatorId, callsign }); }
  removeQueue(callsign) { this.send('operatorQueueRemove', { operatorId: this.operatorId, callsign }); }
  clearQueue() { this.send('operatorQueueClear', { operatorId: this.operatorId }); }

  // QT切频: 走 REST POST /api/radio/frequency (body {frequency: Hz})——实测有效; 无JWT时回退旧WS消息
  // QSY切频: 走 REST POST /api/radio/frequency (body {frequency: Hz}) —— 实测有效(success:true)
  setFrequency(freq) { this._setFrequencyREST(freq); }
  async _setFrequencyREST(freq) {
    if (!this.jwt) { this.send('setFrequency', { frequency: freq }); this.send('set_frequency', { value: freq }); return; }
    try { await this._rest('POST', '/api/radio/frequency', { frequency: freq }, 'Bearer ' + this.jwt); }
    catch (e) { this.send('setFrequency', { frequency: freq }); }
  }

  selectVfo(vfo) { this.send('vfo_select', { vfo: vfo === 'TX' ? 'TX' : 'RX' }); }
  transmit(tx) { this.send('transmit', { tx: !!tx }); }
  sendText(text) { this.send('sendText', { text }); }
  cwDecodeStart(config) { this.send('cwDecoderStart', config || {}); }
  cwDecodeStop() { this.send('cwDecoderStop', {}); }

  setAutoReconnect(on) { this._shouldReconnect = !!on; if (on) this._maybeReconnect(); }

  close() { this._shouldReconnect = false; if (this.ws) try { this.ws.close(); } catch (_) {} }

  // ---------- 解码帧解析（FT8/FT4） ----------
  // slotPackUpdated.data = { slotId, frames:[{message, snr, dt, freq, confidence, operatorId, logbookAnalysis}] }
  // 解析出解码行并 emit('decode', rows)。rows 元素: { callRx, callTx, text, snr, freqOffsetHz, isCq, isPota, mentionsMyCall, isRR }
  _onSlotPack(p) {
    const frames = (Array.isArray(p.frames) && p.frames) || (Array.isArray(p.decoded) && p.decoded) || [];
    if (!frames.length) return;
    const out = [];
    for (const f of frames) {
      const text = (f && (f.message || f.text || '') || '').trim();
      if (!text) continue;
      const row = this._parseDecodeLine(text, f);
      out.push(row);
    }
    if (out.length) this.emit('decode', out, p);
  }

  // 单条 FT8 解码文本 → 结构化行（供 hunt-engine 判断）
  _parseDecodeLine(text, f) {
    const parts = text.split(/\s+/).filter(Boolean);
    const words = parts.map((w) => w.replace(/[^A-Z0-9]/g, '').toUpperCase()).filter(Boolean);
    let callRx = '', callTx = '', isCq = false, mentionsMyCall = false;
    // CK 形式
    if (words.length >= 2 && /^CQ$/.test(words[0])) { isCq = true; callTx = words[1] || ''; }
    else if (words.length >= 2) { callRx = words[0] || ''; callTx = words[1] || ''; }
    const myCallU = (this.myCall || '').toUpperCase();
    mentionsMyCall = !!myCallU && words.some((w) => w === myCallU);
    const isRR = /RR73|73|RR|R\+|R-|R\s|RO|RRR|TU|RSN/i.test(text);
    return {
      text, callRx, callTx, isCq, mentionsMyCall, isRR,
      callsign: ((isCq ? callTx : callRx) || '').toUpperCase(),
      snr: (f && f.snr) != null ? f.snr : null,
      freqOffsetHz: (f && f.freq) != null ? f.freq : null,
      dt: (f && f.dt) != null ? f.dt : null,
      confidence: (f && f.confidence) != null ? f.confidence : null,
      operatorId: (f && f.operatorId) || null,
      lane: (f && f.lane) || null,
      time: new Date().toISOString(),
    };
  }
}

module.exports = TX5DRClient;
