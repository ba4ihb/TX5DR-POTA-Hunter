'use strict';
/**
 * config.js — 连接预设加载器。
 *
 * 范围：仅保留开源默认配置（用户启动后在界面输入自己的电台地址/呼号）。
 * 任何实际站点地址、凭证均由用户在界面输入，本文件不持久化、不提交。
 */
const fs = require('fs');
const path = require('path');

// 配置文件位于 src/config/ 子目录
const DIR = path.join(__dirname, 'config');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function loadPresets() {
  const presets = [];
  const def = readJson(path.join(DIR, 'default.json'));
  if (def) presets.push(def);
  return presets;
}

module.exports = { loadPresets };
