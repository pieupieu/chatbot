#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const packages = ['dsh-assist', 'dsh-assist-media'];
const required = {
  'dsh-assist': ['index.js', 'config.js', 'storage.js', 'adapter.js', 'autonomy.js', 'llm.js', 'session.js', 'memory.js', 'outbox.js', 'text.js', 'settings.js', 'client.js', 'cordis.patch.yml', 'README.md', 'package.json'],
  'dsh-assist-media': ['index.js', 'cordis.patch.yml', 'package.json'],
};
fs.mkdirSync(dist, { recursive: true });
const npmCli = [
  process.env.npm_execpath,
  path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((file) => file && fs.existsSync(file) && /npm(?:-cli)?\.(?:c?js|mjs)$/.test(file));
function runNpm(args) {
  const executable = npmCli ? process.execPath : process.platform === 'win32' ? null : 'npm';
  if (!executable) throw new Error('未找到 npm CLI，请通过 npm run pack:plugins 启动本脚本。');
  const result = spawnSync(executable, npmCli ? [npmCli, ...args] : args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`npm pack 失败：${result.error?.message ?? result.stderr ?? result.stdout}`);
  return result.stdout;
}
const results = [];
try {
  for (const name of packages) {
    const directory = path.join(root, 'packages', name);
    const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
    if (metadata.name !== name || metadata.version !== '0.3.0') throw new Error(`${name} 版本应为 0.3.0，实际为 ${metadata.version}`);
    const output = JSON.parse(runNpm(['pack', '--json', '--ignore-scripts', '--workspace', name, '--pack-destination', dist]));
    if (!Array.isArray(output) || output.length !== 1) throw new Error(`${name} 的 npm pack manifest 格式异常`);
    const packed = output[0];
    if (packed.name !== name || packed.version !== metadata.version) throw new Error(`${name} 的打包身份不一致`);
    const paths = new Set((packed.files ?? []).map((entry) => entry.path));
    const sourceModules = fs.readdirSync(directory).filter((file) => file.endsWith('.js'));
    for (const file of new Set([...required[name], ...sourceModules])) if (!paths.has(file)) throw new Error(`${name} 发布包缺少 ${file}`);
    for (const file of paths) if (/(^|\/)(node_modules|data|logs|tests|\.git)(\/|$)|(^|\/)\.env(?:\.|$)|\.token$|credentials/i.test(file)) throw new Error(`${name} 意外包含运行数据或本机文件：${file}`);
    const filename = `${name}-${metadata.version}.tgz`;
    if (packed.filename !== filename) throw new Error(`${name} 发布文件名异常：${packed.filename}`);
    const archive = fs.readFileSync(path.join(dist, filename));
    if (archive.length !== packed.size) throw new Error(`${filename} 文件大小与 manifest 不符`);
    if (createHash('sha1').update(archive).digest('hex') !== packed.shasum) throw new Error(`${filename} 内容与 npm 校验值不符`);
    results.push({ name, version: metadata.version, filename, sizeBytes: archive.length, sha256: createHash('sha256').update(archive).digest('hex'), integrity: packed.integrity, files: [...paths].sort() });
  }
  const manifest = { version: '0.3.0', generatedAt: new Date().toISOString(), nodeVersion: process.version, packages: results };
  fs.writeFileSync(path.join(dist, 'manifest-0.3.0.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  for (const packed of results) process.stdout.write(`${packed.filename} · ${packed.sizeBytes} bytes · ${packed.files.length} files\n`);
  process.stdout.write('两个包的 npm manifest 与关键模块检查通过；未安装到 DSH、未运行微信或模型请求。\n');
} catch (failure) {
  process.stderr.write(`打包校验失败：${failure.message}\n`); process.exitCode = 1;
}
