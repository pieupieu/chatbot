import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return structuredClone(fallback); throw new Error(`读取 ${path.basename(file)} 失败：${error.message}`, { cause: error }); }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      try { fs.renameSync(temporary, file); break; }
      catch (error) {
        if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function appendJsonLine(file, value, maxBytes = 4 * 1024 * 1024) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (maxBytes && fs.existsSync(file) && fs.statSync(file).size > maxBytes) {
    fs.renameSync(file, `${file}.previous`);
  }
  fs.appendFileSync(file, JSON.stringify(value) + '\n', { encoding: 'utf8', mode: 0o600 });
}

export function readJsonLines(file, limit = 200) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-limit).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

export function codedError(code, message) { return Object.assign(new Error(message), { code }); }

export function mergeObject(target, patch, removeNull = false) {
  const result = structuredClone(target ?? {});
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw codedError('INVALID_CONFIG', '非法字段');
    if (value === null && removeNull) { delete result[key]; continue; }
    if (value && typeof value === 'object' && !Array.isArray(value)) result[key] = mergeObject(result[key], value, removeNull);
    else result[key] = structuredClone(value);
  }
  return result;
}
