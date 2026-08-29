'use strict';
/**
 * build.js — 绿色版(Electron 免安装)打包脚本。
 *
 * 生成 2 份独立可运行的 Windows 版本到 release/：
 *   - POTA-Self  自用版: 内置 FRP 转发地址 + BA4IHB 账号(密码留空, 运行时填)
 *   - POTA-Open  开源版: 内置局域网地址, 呼号占位, 可外发
 *
 * 绿色版组成: resources/app/ 下放应用(package.json + src + node_modules/ws + 配置),
 * Electron 启动时若存在 resources/app/ 则优先加载它。
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;                 // POTA 项目根
const DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const RELEASE = path.join(ROOT, 'release');
const SRC = path.join(ROOT, 'src');

function copyDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const e of fs.readdirSync(srcDir)) {
    const s = path.join(srcDir, e);
    const d = path.join(dstDir, e);
    if (fs.statSync(s).isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

// 健壮的目录删除(Windows): 重试 + 去只读/隐藏属性 + cmd rmdir 兜底 + 多次尝试
// 应对文件句柄延迟释放 / 属性保护导致的 EPERM / Access is denied。
function attemptRm(dir, tries = 4) {
  if (!fs.existsSync(dir)) return;
  const { execFileSync } = require('child_process');
  for (let i = 0; i < tries; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return;
    } catch (e) { /* 重试 */ }
    // 去只读/隐藏/系统属性
    try {
      execFileSync('attrib', ['-r', '-s', '-h', path.join(dir, '*.*')], { shell: false, stdio: 'ignore' });
    } catch (e2) {}
    try {
      execFileSync('cmd', ['/c', 'rmdir', '/s', '/q', dir], { shell: false, stdio: 'ignore' });
    } catch (e3) {}
    if (!fs.existsSync(dir)) return;
    fs.rmSync(dir, { recursive: true, force: true });
    if (!fs.existsSync(dir)) return;
    require('child_process').execSync(`timeout /t 1 /nobreak >nul`, { stdio: 'ignore' });
  }
  // 最后尝试: 若仍存在(被外力锁定), 抛错以便上层看到。
  if (fs.existsSync(dir)) throw new Error('无法删除目录(可能被进程占用): ' + dir);
}

// 一份构建的目标定义
const BUILDS = [
  {
    name: 'POTA-Self',
    exeName: 'POTA追台助手-自用版.exe',
    label: '自用版 · FRP 转发(云端)',
    config: {
      preset: 'self',
      label: '自用 · FRP 转发(云端)',
      remoteUrl: 'https://https://YOUR-FRP-REMOTE.example:PORT',
      username: 'BA4IHB',
      password: '',       // 密码留空, 运行时由用户输入(绝不硬编码进包)
      token: '',
      myCall: 'BA4IHB',
    },
  },
  {
    name: 'POTA-Open',
    exeName: 'POTA追台助手-开源版.exe',
    label: '开源版 · 局域网(系统设置 IP)',
    config: {
      preset: 'lan',
      label: '局域网 · TX5DR 系统设置给出',
      remoteUrl: 'http://192.168.0.100:8073',
      username: 'MYCALL',
      password: '',
      token: '',
      myCall: 'MYCALL',
    },
  },
];

function buildOne(build) {
  console.log('=== 构建: ' + build.name + ' ===');
  const appDir = path.join(RELEASE, build.name);
  // 1) 复制 Electron dist 基座(直接用原生复制, 避免 robocopy 退出码怪癖)
  const distDst = appDir;
  attemptRm(appDir);
  fs.mkdirSync(distDst, { recursive: true });
  console.log('  复制 Electron 运行时...');
  copyDir(DIST, distDst);

  // 2) 写 resources/app (主入口 + src + node_modules/ws + 配置)
  const app = path.join(distDst, 'resources', 'app');
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  // package.json (指向 main)
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({
    name: build.name, version: '1.0.0', main: 'src/main.js', license: 'MIT',
  }, null, 2));
  // 复制 src(排除 config 里的真实 private.json 风险——我们按需覆盖)
  copyDir(SRC, path.join(app, 'src'));
  // ws 运行时(仅 ws, 零依赖)
  copyDir(path.join(ROOT, 'node_modules', 'ws'), path.join(app, 'node_modules', 'ws'));
  // 覆盖连接配置为对应版本
  fs.writeFileSync(path.join(app, 'src', 'config', 'default.json'), JSON.stringify(build.config, null, 2));
  // 移除自用真实配置模板(避免把 FRP 地址带进开源版)
  fs.rmSync(path.join(app, 'src', 'config', 'private.sample.json'), { force: true });
  fs.rmSync(path.join(app, 'src', 'config', 'private.json'), { force: true });

  // 3) 电子可执行文件名
  const exeSrc = path.join(distDst, 'electron.exe');
  const exeDst = path.join(distDst, build.exeName);
  if (fs.existsSync(exeSrc)) { fs.renameSync(exeSrc, exeDst); console.log('  可执行名: ' + build.exeName); }

  // 4) 附带使用说明书(若有) —— 放产物根目录，拷包时自带
  const extraDir = path.join(ROOT, 'src', 'release-extra');
  if (fs.existsSync(extraDir)) {
    for (const f of fs.readdirSync(extraDir)) {
      const s = path.join(extraDir, f);
      const d = path.join(distDst, f);
      if (fs.statSync(s).isFile()) fs.copyFileSync(s, d);
    }
    console.log('  附带说明: ' + fs.readdirSync(extraDir).join(', '));
  }

  return { name: build.name, exe: exeDst, dir: appDir };
}

let built = [];
for (const b of BUILDS) built.push(buildOne(b));

console.log('\n=== 打包完成 ===');
for (const b of built) {
  const size = path.basename(b.dir);
  console.log('  ' + b.name + ' → ' + b.exe + ' (' + size + ')');
}
console.log('\n打开方式: 进入 release/<name>/ 双击 exe 即可运行。');
