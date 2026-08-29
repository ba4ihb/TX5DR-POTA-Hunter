// lint-runner.mjs — 用正确路径语法检查所有 JS（规避 PowerShell 的 /c/... 路径转义问题）。
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// 基于脚本自身位置定位项目 src/（无论项目在哪都能跑，不再硬编码绝对路径）
const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = join(scriptDir, '..', 'src');
function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (e.endsWith('.js') || e.endsWith('.mjs')) out.push(p);
  }
  return out;
}
let fail = 0;
for (const f of walk(root)) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    console.log('OK   ' + f.replace(root, 'src'));
  } catch (e) {
    fail++;
    console.log('FAIL ' + f);
    const s = (e.stderr || e.stdout || '').toString();
    console.log(s.split('\n').slice(0, 8).join('\n'));
  }
}
console.log(fail ? ('\n' + fail + ' file(s) FAILED') : '\nALL JS OK');
process.exit(fail ? 1 : 0);
