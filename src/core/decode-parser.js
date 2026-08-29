'use strict';
/**
 * decode-parser.js — 将 OpenWebRX+ 后端下发的解码消息解析为结构化「解码行」。
 *
 * OpenWebRX 的 FT8/CW 解码数据（WSJT-X 兼容结构）形如：
 *   { startMs, cycle, messages: [ { utc, db, dt, freq, message }, ... ] }
 *   // db: "TX" | "RX"；message: 解码文本，例如
 *   //   "CQ CQ POTA K1ABC" / "CQ POTA K1ABC" / "BA4IHB K1ABC -12" / "K1ABC 599"
 *
 * 本模块与其解耦：输入任意 shape，输出规范化数组。含：
 *   - 呼号正则（业余呼号，去 /P /QRP 后缀，保留主呼号）
 *   - POTA 关键字识别（CQ POTA / POTA / DE ... POTA 等）
 *   - 是否为对方呼叫本台的格式（【POTA电台】【呼叫电台】）
 */

// 常见业余呼号正则（含 / 分隔符，北美/中国/欧洲主呼号）
const CALL_RE = /\b(?:[A-Z0-9]{1,3}\d{1,4}[A-Z]{1,4})\b/g;
const POTA_KEYWORDS = ['POTA'];

/** 从一行解码文本提取呼号列表（去重、去 /P /QRP 后缀只保留主呼号） */
function extractCalls(text) {
  if (!text) return [];
  const seen = new Set();
  const out = [];
  const upper = text.toUpperCase();
  let m;
  CALL_RE.lastIndex = 0;
  while ((m = CALL_RE.exec(upper)) !== null) {
    const raw = m[0];
    // 去 /P /M /QRP 等后缀，只取主呼号（若含 / 且前缀是呼号）
    const base = raw.split('/')[0];
    if (!seen.has(base)) { seen.add(base); out.push(base); }
  }
  return out;
}

/** 判断一行解码文本是否是 POTA 相关（含关键字） */
function isPotaText(text) {
  if (!text) return false;
  const t = text.toUpperCase();
  return POTA_KEYWORDS.some((k) => t.includes(k));
}

/** 判断是否为「CQ POTA / CQ CQ POTA」类型的呼叫（spot 上的激活者正在发出，可直接呼叫） */
function isCqPota(text) {
  if (!text) return false;
  const t = text.toUpperCase().trim();
  return t.includes('CQ POTA') || t.includes('CQ  POTA');
}

/**
 * 规范化一条解码记录。
 * @param row 形如 {utc, db, dt, freq, message}
 * @param cycle 单个周期标识
 * @returns { calls, pota, cqPota, isTx, isRx, text, freq, utc, db }
 */
function normalizeRow(row, cycle) {
  const text = (row.message || row.text || '').trim();
  const db = ((row.db || row.txRx || '') + '').toUpperCase();
  const calls = extractCalls(text);
  const pota = isPotaText(text);
  return {
    utc: row.utc || null,
    cycle: cycle != null ? cycle : (row.cycle != null ? row.cycle : null),
    dt: row.dt != null ? row.dt : null,
    freq: row.freq != null ? row.freq : (row.frequency != null ? row.frequency : null),
    db,
    isTx: db === 'TX',
    isRx: db === 'RX',
    text,
    calls,
    pota,
    cqPota: isCqPota(text),
  };
}

/**
 * 解析整条解码消息。
 * @param feed 见 tx5dr-client 的 'decode' 事件 payload（可含 .rows/.messages/.decoded 数组，或 .raw）
 */
function parseDecodeFeed(feed) {
  const rows = [];
  const source = feed && (feed.rows || feed.messages || feed.decoded);
  const cycle = feed && (feed.cycle != null ? feed.cycle : null);
  if (Array.isArray(source)) {
    for (const row of source) {
      if (!row || typeof row !== 'object') continue;
      rows.push(normalizeRow(row, cycle));
    }
  } else if (feed && feed.raw) {
    const lines = String(feed.raw).split(/\r?\n/).filter(Boolean);
    for (const ln of lines) rows.push(normalizeRow({ message: ln }, cycle));
  }
  return { cycle, rows };
}

/**
 * 把 tx5dr-client 'decode' 事件的结构化解码行(见 _parseDecodeLine 输出)适配为
 * hunt-engine 期望的 normalized row 形式。解码行含 text/callRx/callTx/callsign/isCq。
 * 输出行：{ text, db, calls[], pota, cqPota, isPotaTarget, isTx, isRx, cycle }
 */
function adaptDecodeRows(rows, cycle) {
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => {
    if (!r || typeof r !== 'object') return null;
    const text = (r.text || r.message || '').trim();
    // 从解码文本提取呼号列表(兼容 r.calls 或 callRx/callTx/callsign)
    const calls = r.calls || extractCalls(text) || (r.callRx ? [r.callRx, r.callTx].filter(Boolean) : (r.callsign ? [r.callsign] : []));
    const db = (r.db || (r.isTx ? 'TX' : 'RX') || 'RX').toUpperCase();
    return {
      utc: r.utc || r.time || null,
      cycle: cycle != null ? cycle : (r.cycle != null ? r.cycle : null),
      dt: r.dt != null ? r.dt : null,
      freq: r.freq != null ? r.freq : (r.freqOffsetHz != null ? r.freqOffsetHz : null),
      db,
      isTx: db === 'TX',
      isRx: db !== 'TX',
      text,
      calls,
      pota: isPotaText(text),
      cqPota: isCqPota(text),
      mentionsMyCall: !!r.mentionsMyCall,
      isRR: !!r.isRR,
    };
  }).filter(Boolean);
}

module.exports = {
  extractCalls,
  isPotaText,
  isCqPota,
  normalizeRow,
  parseDecodeFeed,
  adaptDecodeRows,
  CALL_RE,
};
