#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(root, 'tests');
const files = fs.readdirSync(directory, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
  .map((entry) => path.join(directory, entry.name)).sort();
if (!files.length) {
  process.stderr.write('没有找到测试文件。\n');
  process.exitCode = 1;
} else {
  // 显式传入文件列表，不依赖 Windows cmd.exe 对通配符的处理。
  const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.error) process.stderr.write(`测试进程未能启动：${result.error.message}\n`);
  process.exitCode = result.error ? 1 : (result.status ?? 1);
}
