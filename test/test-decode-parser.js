'use strict';
// test-decode-parser.js — 解码解析器单元测试（真实离线验证）
const { parseDecodeFeed, normalizeRow, extractCalls, isCqPota, isPotaText } =
  require('../src/core/decode-parser');

let pass = 0, fail = 0;
function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + '  got=' + g + ' want=' + w); }
}

console.log('== extractCalls ==');
eq('CQ calls', extractCalls('CQ CQ POTA K1ABC'), ['K1ABC']);
eq('multi', extractCalls('CQ POTA BA4IHB K1ABC 599'), ['BA4IHB', 'K1ABC']);
eq('suffix strip /p', extractCalls('CQ W1AW/P'), ['W1AW']);
eq('empty', extractCalls(''), []);
eq('numbers-only reject', extractCalls('599 -12'), []);

console.log('\n== isPotaText / isCqPota ==');
eq('CQ POTA true', isCqPota('CQ  POTA K1ABC'), true);
eq('plain pota', isPotaText('W1ABC CQ POTA'), true);
eq('pota false', isPotaText('calling baga'), false);

console.log('\n== normalizeRow ==');
const r = normalizeRow({ utc: '124530', db: 'RX', dt: 1.2, freq: 7059200, message: 'CQ POTA K1ABC' }, 5);
eq('isRX', r.isRx, true);
eq('isTX', r.isTx, false);
eq('pota', r.pota, true);
eq('cqPota', r.cqPota, true);
eq('call', r.calls[0], 'K1ABC');
eq('cycle', r.cycle, 5);

const r2 = normalizeRow({ db: 'TX', message: 'BA4IHB K1ABC -12' }, 6);
eq('tx', r2.isTx, true);

console.log('\n== parseDecodeFeed ==');
const feed = {
  cycle: 7,
  rows: [
    { utc: '124500', db: 'RX', dt: 0.3, freq: 3675800, message: 'CQ POTA W9XYZ' },
    { utc: '124501', db: 'TX', dt: 0.1, freq: 3675800, message: 'W9XYZ BA4IHB -10' },
  ],
};
const out = parseDecodeFeed(feed);
eq('rows len', out.rows.length, 2);
eq('cycle', out.cycle, 7);
eq('row0 pota', out.rows[0].pota, true);
eq('row0 call', out.rows[0].calls[0], 'W9XYZ');

// raw text mode
const feed2 = parseDecodeFeed({ raw: 'CQ POTA AA1AA\nBB2BB 599' });
eq('raw rows', feed2.rows.length, 2);
eq('raw pota', feed2.rows[0].pota, true);

console.log('\nRESULT: pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
