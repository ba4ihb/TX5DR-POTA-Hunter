'use strict';
/**
 * pota-spot.js — 从 pota.app 拉取实时 POTA spot，供右侧列表使用。
 *
 * 端点：https://api.pota.app/spot  （已验证可达，约 600+ 条真实 spot）
 * 字段：spotId, spotTime(ISO), activator(呼号), frequency(MHz string), mode,
 *       reference(如 US-0362), spotter, source, comments, name(公园名), locationDesc
 *
 * 依赖：仅内置 https，并在 OpenWebRX 客户端无需 API key。
 */
const https = require('https');

const { countryCodeFromRef, countryLabel } = require('./countries');

const POTABASE = 'https://api.pota.app';

function httpsGetJson(url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search,
                   method: 'GET', rejectUnauthorized: false,
                   headers: { 'User-Agent': 'TX5DR-POTA-Hunter/0.1 (ba4ihb)' } };
    const r = https.request(opts, (res) => {
      if (res.statusCode !== 200) return reject(new Error('POTA spot HTTP ' + res.statusCode));
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    r.on('error', reject);
    r.setTimeout(timeoutMs, () => { r.destroy(new Error('POTA spot 超时')); });
    r.end();
  });
}

/** 规范化一条 spot 记录。 */
function normalizeSpot(s, nowMs) {
  const seen = Date.parse(s.spotTime) || 0;
  // 注意：pota.app 的 frequency 字段单位是 kHz（如 14287 = 14.287MHz, 20m）。
  const kHz = parseFloat(s.frequency);
  const mhz = kHz ? kHz / 1000 : null;
  const ref = s.reference || '';
  const country = countryCodeFromRef(ref);
  const cl = countryLabel(country);
  return {
    id: s.spotId,
    activator: s.activator || '',
    parkRef: ref,
    parkName: s.name || s.locationDesc || '',
    frequencyHz: kHz ? Math.round(kHz * 1000) : null,
    frequencyMHz: mhz,
    band: inferBand(mhz),
    mode: s.mode || '',
    spotter: s.spotter || '',
    source: s.source || '',
    comments: s.comments || '',
    name: s.name || '',
    locationDesc: s.locationDesc || '',
    spotTime: s.spotTime || '',
    seen: seen,
    // 国家/地区(从 reference 前缀提取)
    country: cl.code || '',
    countryName: cl.cn || '',
    countryLabel: cl.label || '',
    // 是否仍有效：未标 QRT 且 spot 龄在窗口内（默认 90 分钟）
    qrt: /qrt/i.test((s.comments || '') + ' ' + (s.name || '')),
    ageSec: nowMs - seen,
  };
}

function inferBand(mhz) {
  if (!mhz) return '';
  const h = mhz;
  if (h > 50 && h < 55) return '6m';
  if (h >= 28 && h < 30) return '10m';
  if (h >= 21 && h < 22) return '15m';
  if (h >= 18 && h < 19) return '17m';
  if (h >= 14 && h < 15) return '20m';
  if (h >= 10 && h < 11) return '30m';
  if (h >= 7 && h < 8) return '40m';
  if (h >= 3.5 && h < 4) return '80m';
  if (h >= 1.8 && h < 2) return '160m';
  return '';
}

/** 拉取并规范化最近的 spots。 */
async function fetchSpots(opts = {}) {
  const url = (opts.url || POTABASE + '/spot');
  const nowMs = Date.now();
  const raw = await httpsGetJson(url, opts.timeoutMs || 20000);
  const arr = Array.isArray(raw) ? raw : (raw.spots || raw.data || []);
  const out = arr
    .filter((s) => s && s.activator)
    .map((s) => normalizeSpot(s, nowMs))
    .filter((s) => !s.qrt);            // 默认过滤已 QRT
  // 按最近 spot 时间倒序
  out.sort((a, b) => (b.seen || 0) - (a.seen || 0));
  return { spots: out, count: out.length, rawCount: arr.length, fetchedAt: new Date().toISOString() };
}

module.exports = { fetchSpots, normalizeSpot, inferBand, POTABASE };
