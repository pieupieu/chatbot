#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const excluded = new Set(['node_modules', 'dist', '.git', 'data', 'logs']);
const files = [];
function walk(directory) {
  if (!fs.existsSync(directory)) return;
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, item.name);
    if (item.isDirectory() && !excluded.has(item.name)) walk(target);
    else if (item.isFile() && /\.(?:js|mjs|cjs)$/.test(item.name)) files.push(target);
  }
}
for (const directory of ['packages', 'scripts', 'tests']) walk(path.join(root, directory));
let failed = 0;
for (const file of files.sort()) {
  const result = spawnSync(process.execPath, ['--check', file], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    failed++;
    process.stderr.write(`语法检查失败：${path.relative(root, file)}\n${result.error?.message ?? result.stderr ?? ''}\n`);
  }
}
if (!files.length) { process.stderr.write('没有找到待检查的源码。\n'); process.exitCode = 1; }
else if (failed) { process.stderr.write(`${failed}/${files.length} 个文件检查失败。\n`); process.exitCode = 1; }
else process.stdout.write(`语法检查通过：${files.length} 个 JavaScript 文件（未执行插件业务）。\n`);
