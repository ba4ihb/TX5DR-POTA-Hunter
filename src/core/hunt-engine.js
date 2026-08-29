'use strict';
/**
 * hunt-engine.js — 追台状态机（核心业务逻辑）。
 *
 * 输入：
 *   - decodePulse: 一帧解码数据 { cycle, rows: [...normalized rows], currentFreqHz }
 *   - spots: 当前 POTA spot 列表（右侧）
 *   - armedIds: 已勾选（加对号）的 spot 记录 id 集合
 *
 * 输出（每次 pulse 计算的决策）：
 *   - alerts:  一组告警/提示（种类见下）
 *   - action:  可选动作（如 { kind:'switchFreq', toHz, spotId } 请求切换频率）
 *   - rightList: 建议展示的右侧列表快照（含 QRT 处理）
 *
 * 周期定义：FT8 一个时序约 15s，两时序=30s。以「当前频率是否出现 POTA 电台」判据：
 *   missingCycles —— 当前频率(XF)上一次出现 POTA 电台以来，连续没出现的周期数（时序）。
 *
 * 告警类型（对应需求）：
 *   'TIMING_CHECK'      —— 有 spot 但当前频率没出现 POTA 电台 → 「请检查时序和查看传播」
 *   'CALL_PATTERN'      —— 收到【POTA电台】【呼叫电台】格式 → 「请检查时序」
 *   'QRT_REMOVE'        —— spot 发 QRT，已在右侧删除
 *   'SWITCH_FREQ'       —— 当前频率空两个时序后，切换到瞄准频率
 *   'HOLD'              —— 正在等待空闲时序
 */

const { extractCalls, isPotaText, isCqPota, normalizeRow } = require('./decode-parser');

const IDLE_CYCLES_BEFORE_SWITCH = 2;   // 「两个时序没有发射」→ N 个空闲周期后切换
// 通联完成标记：解码文本里出现 "RR73" / " 73" / "RRR" 收尾，且含本台呼号与对方呼号。
const DONE_TAG_RE = /\b(?:RR73|RRR|73)\b/i;

class HuntEngine {
  constructor(opts = {}) {
    this.myCall = (opts.myCall || 'BA4IHB').toUpperCase();
    this.idleThreshold = opts.idleThreshold || IDLE_CYCLES_BEFORE_SWITCH;
    this.silenceCycles = 0;             // 当前频率连续 "空闲"（没出现 POTA/我方发射）的周期数
    this.lastPotaCycle = 0;             // 最后一次当前频率出现 POTA 电台的 cycle
    this.currentFreqHz = opts.currentFreqHz || 0;
    this._potaSeenThisCycle = false;
    this._callPatternSeen = false;
    this.doneCalls = new Set();          // 已通联的呼号(在报 73/RR73 后)
    this.history = [];                  // 最近若干帧，用于诊断
  }
  /**
   * 处理一帧解码。
   * @param feed 见 decode event { cycle, rows }
   * @param ctx { currentFreqHz, armedIds:Set, spots:[...], ownTX? }
   */
  step(feed, ctx = {}) {
    const cycle = feed.cycle != null ? feed.cycle : 0;
    const rawRows = feed.rows || [];
    // 规范化护栏：兼容「已规范化行」与「原始行(带 .message/.db)」两种输入。
    const rows = rawRows.map((row) => {
      if (row && typeof row === 'object' && row.text === undefined && (row.message !== undefined || row.decoded !== undefined)) {
        return normalizeRow(row, cycle);
      }
      return row;
    }).filter(Boolean);
    const freq = ctx.currentFreqHz || this.currentFreqHz || 0;
    this.currentFreqHz = freq;

    // ---- 本帧扫描 ----
    let potaOnFreq = false;      // 当前频率出现 POTA 电台（含 CQ POTA / POTA 关键字）
    let txSeen = false;          // 本周期我方有发射（TX db 行）
    let callPattern = false;     // 收到【POTA电台】【呼叫电台】格式
    let bestTarget = null;       // 当前频率上最值得立刻呼叫的 POTA 呼号
    let qsoDoneCall = null;      // 本帧检测到的已通联外方呼号(报 73/RR73)

    for (const row of rows) {
      if (row.isTx) txSeen = true;
      const textCalls = row.calls || [];
      const isPot = row.pota || isPotaText(row.text);
      if (isPot) {
        potaOnFreq = true;
        this.lastPotaCycle = cycle;
        // 对方在做 POTA 且含呼号
        if (textCalls.length && row.isRx) {
          if (!bestTarget) bestTarget = { call: textCalls[0], text: row.text, cycle };
        }
      }
      // 独立检测【POTA电台】【呼叫电台】格式 —— 对方在呼叫本台。
      // 判定：文本含本台呼号(myCall) 且含 ≥1 个其它呼号（排除本台自身）。
      const upperText = (row.text || '').toUpperCase();
      const otherCall = textCalls.some((c) => c.toUpperCase() !== this.myCall);
      if (upperText.includes(this.myCall) && otherCall) callPattern = true;

      // ---- QSO 完成检测：本台对对方报 73/RR73（或对方对本台报 73）----
      const hasDoneTag = DONE_TAG_RE.test(row.text || '');
      if (hasDoneTag && upperText.includes(this.myCall)) {
        // 对方呼号 = 文本中非本台的、且是 spot 目标之一的呼号
        const opp = textCalls.find((c) => c.toUpperCase() !== this.myCall);
        if (opp) qsoDoneCall = opp.toUpperCase();
      }
    }
    if (qsoDoneCall) this.doneCalls.add(qsoDoneCall);
    this._potaSeenThisCycle = potaOnFreq;
    this._callPatternSeen = callPattern;

    // ---- 更新空闲计数 ----
    if (potaOnFreq || txSeen) {
      this.silenceCycles = 0;             // 当前频率活跃 → 归零
    } else {
      this.silenceCycles += 1;            // 空一个时序
    }

    const armed = (ctx.armedIds && ctx.armedIds.size) ? ctx.armedIds : new Set();

    // ---- 右侧列表：处理 QRT（同步删除） ----
    const rightList = (ctx.spots || [])
      .filter((s) => !s.qrt)
      .map((s) => ({
        id: s.id,
        callsign: s.activator,
        park: (s.name || s.locationDesc || '') + (s.parkRef ? ' (' + s.parkRef + ')' : ''),
        freqMHz: s.frequencyMHz,
        freqHz: s.frequencyHz,
        band: s.band,
        mode: s.mode,
        qrt: !!s.qrt,
        armed: armed.has(s.id),
        done: this.doneCalls.has(String(s.activator).toUpperCase()),
      }));
    const removedQrt = (ctx.spots || []).filter((s) => s.qrt && armed.has(s.id));

    // ---- 决策 ----
    const alerts = [];
    let action = null;
    const freqBusy = potaOnFreq || txSeen;

    // 规则:有瞄准目标 spot
    if (armed.size > 0) {
      // 取勾选里距离最近/最优先的一个目标（按最近 spot 时间）
      const target = this._pickTarget(armed, ctx.spots || []);
      if (target && target.frequencyHz) {
        // 目标频率 != 当前频率 → 看是否需要追台
        const targetHz = target.frequencyHz;
        const onTargetFreq = Math.abs(freq - targetHz) < 5000;  // 5kHz 容差
        if (!onTargetFreq) {
          // 当前频率已空闲到阈值 → 切换追台
          if (this.silenceCycles >= this.idleThreshold) {
            alerts.push({ kind: 'SWITCH_FREQ', message: '当前频率已空闲 ' + this.silenceCycles + ' 个时序，切换追台 → ' + target.activator + ' (' + target.frequencyMHz + ' MHz ' + (target.park || '') + ')' });
            action = { kind: 'switchFreq', toHz: targetHz, callsign: target.activator, spotId: target.id };
            this.silenceCycles = 0;   // 触发后重置
          } else {
            alerts.push({ kind: 'HOLD', message: '等待当前频率空闲时序（' + this.silenceCycles + '/' + this.idleThreshold + '）后追台 ' + target.activator });
          }
        } else {
          // 已在对准频率：等 POTA 台出现
          if (!potaOnFreq) {
            alerts.push({ kind: 'TIMING_CHECK', message: '已对准 ' + target.activator + '，但当前频率未出现 POTA 电台 → 请检查时序和查看传播' });
          }
        }
      }
    }

    // 规则:当前频率直接出现了 POTA 电台 → 提示可直接呼叫
    let autoCallTarget = null;
    if (potaOnFreq && bestTarget) {
      autoCallTarget = { callsign: bestTarget.call, text: bestTarget.text, cycle };
      alerts.push({
        kind: 'CALL_READY',
        message: '当前频率发现 POTA 电台：' + bestTarget.call + ' — 可直接呼叫',
        autoCallTarget,
      });
    }

    // 规则:收到【POTA电台】【呼叫电台】格式(= 对方在呼叫本台) → 报时序
    if (callPattern) {
      alerts.push({ kind: 'CALL_PATTERN', message: '收到【POTA电台】【呼叫电台】格式 → 请检查时序' });
    }

    // QRT 同步删除提示
    if (removedQrt.length) {
      alerts.push({ kind: 'QRT_REMOVE', message: '已删除 QRT 目标：' + removedQrt.map((x) => x.activator).join(', ') });
    }

    // 通联完成提示
    if (qsoDoneCall) {
      alerts.push({ kind: 'QSO_DONE', message: '已与 ' + qsoDoneCall + ' 完成通联（报 73/RR73）— 方格已标记为已通联' });
    }

    // ---- 记录历史（诊断） ----
    this.history.push({ cycle, freq, silence: this.silenceCycles, potaOnFreq, txSeen, armed: armed.size });
    if (this.history.length > 60) this.history.shift();

    return {
      cycle,
      freq,
      rightList,
      alerts,
      action,
      autoCallTarget,
      stats: { silenceCycles: this.silenceCycles, potaOnFreq, txSeen, callPattern, lastPotaCycle: this.lastPotaCycle },
      armedCount: armed.size,
      qsoDone: qsoDoneCall,
      doneCalls: Array.from(this.doneCalls),
    };
  }

  _pickTarget(armedIds, spots) {
    const cand = spots.filter((s) => s && s.frequencyHz && armedIds.has(s.id));
    if (!cand.length) return null;
    // 优先最近的 spot（seen 最大），同频率取最新
    cand.sort((a, b) => (b.seen || 0) - (a.seen || 0));
    return cand[0];
  }
}

module.exports = { HuntEngine, IDLE_CYCLES_BEFORE_SWITCH };
