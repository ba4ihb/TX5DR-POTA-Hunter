'use strict';
/**
 * config.js — 连接预设加载器。
 *
 * 两份配置：
 *   - src/config/default.json     开源默认(局域网地址，可提交仓库)
 *   - src/config/private.json      自用(FRP 转发地址，被 .gitignore 排除，绝不提交)
 *
 * 说明：本文件只是"预设"，真正的连接仍由用户在界面输入(优先级最高)。
 * 主进程启动时可把预设作为默认值注入 UI；凭证始终不写盘/不上传。
 */
const fs = require('fs');
const path = require('path');

// 配置文件位于 src/config/ 子目录（本文件在 src/config.js，故指向同目录下的 config/）
const DIR = path.join(__dirname, 'config');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function loadPresets() {
  const presets = [];
  const def = readJson(path.join(DIR, 'default.json'));
  if (def) presets.push(def);
  const priv = readJson(path.join(DIR, 'private.json'));
  if (priv) presets.push(priv);
  const privSample = readJson(path.join(DIR, 'private.sample.json'));
  if (privSample) presets.push({ ...privSample, label: privSample.label + '（示例·未配置）', sample: true });
  return presets;
}

module.exports = { loadPresets };
