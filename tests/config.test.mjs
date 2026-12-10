import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConfigStore, DEFAULT_CONFIG, inQuietHours, personaPrompt, resolveBase } from '../packages/dsh-assist/config.js';

function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assist-config-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, store: createConfigStore({ dataDir }) };
}

test('配置初始化与聊天覆盖保留继承，null 恢复全局值', (t) => {
  const { store } = setup(t);
  const config = store.load();
  const changed = store.update({ defaults: { replyStyle: 'normal' }, chatOverrides: { 'g@chatroom': { replyStyle: 'brief', memoryEnabled: false } } }, config.revision);
  assert.equal(store.policy('g@chatroom').replyStyle, 'brief');
  assert.equal(store.policy('g@chatroom').memoryEnabled, false);
  assert.equal(store.policy('other@chatroom').replyStyle, 'normal');
  store.update({ chatOverrides: { 'g@chatroom': { replyStyle: null, memoryEnabled: null } } }, changed.revision);
  assert.equal(store.policy('g@chatroom').replyStyle, 'normal');
  assert.equal(store.policy('g@chatroom').memoryEnabled, true);
});

test('空列表表示清空，整项 null 删除群覆盖', (t) => {
  const { store } = setup(t);
  let config = store.update({ persona: { aliases: [] }, chatOverrides: { g: { mode: 'observe' } } });
  assert.deepEqual(config.persona.aliases, []);
  config = store.update({ chatOverrides: { g: null } }, config.revision);
  assert.equal(config.chatOverrides.g, undefined);
  assert.equal(store.policy('g').mode, config.defaults.mode);
});

test('并发旧版本保存冲突，不覆盖新配置', (t) => {
  const { store } = setup(t);
  const config = store.load();
  store.update({ persona: { name: '小全' } }, config.revision);
  assert.throws(() => store.update({ persona: { name: '旧页面内容' } }, config.revision), { code: 'REVISION_CONFLICT' });
  assert.equal(store.load().persona.name, '小全');
});

test('错误配置拒绝落盘，档位和缓冲参数保持有效', (t) => {
  const { store } = setup(t);
  const config = store.load();
  for (const patch of [
    { router: { light: { provider: 'p', model: '' } } },
    { defaults: { autonomy: { batchMs: 9000, maxBatchMs: 3000 } } },
    { defaults: { quietHours: { start: '24:10' } } },
    { memory: { updateEvery: 0 } },
    { nonsense: true },
  ]) assert.throws(() => store.update(patch, config.revision), { code: 'INVALID_CONFIG' });
  assert.equal(store.load().revision, config.revision);
});

test('旧白名单模式、智能参与和旧模型档位可以迁移', (t) => {
  const { dataDir, store } = setup(t);
  fs.writeFileSync(path.join(dataDir, 'wechat-whitelist.json'), JSON.stringify({ chats: [
    { id: 'a@chatroom', mode: 'observe', trigger: 'all' },
    { id: 'b@chatroom', mode: 'reply', trigger: 'smart' },
    { id: 'c@chatroom', mode: 'reply', trigger: 'mention' },
  ], settings: { quietHours: { enabled: true, start: '23:30', end: '07:30' } } }));
  fs.writeFileSync(path.join(dataDir, 'model-router.json'), JSON.stringify({ chat: { provider: 'old', model: 'chat' }, smart: { provider: 'old', model: 'large' } }));
  const config = store.load();
  assert.equal(store.policy('a@chatroom').mode, 'observe');
  assert.equal(store.policy('b@chatroom').participation, 'autonomous');
  assert.equal(store.policy('c@chatroom').participation, 'mention');
  assert.equal(config.router.light.model, 'chat');
  assert.equal(config.router.heavy.model, 'large');
  assert.equal(config.defaults.quietHours.directAllowed, false);
});

test('旧版允许的一位小时格式迁移时归一化，不阻塞启动', (t) => {
  const { dataDir, store } = setup(t);
  fs.writeFileSync(path.join(dataDir, 'wechat-whitelist.json'), JSON.stringify({ chats: [], settings: { quietHours: { enabled: true, start: '7:30', end: '9:30' } } }));
  const config = store.load();
  assert.equal(config.defaults.quietHours.start, '07:30');
  assert.equal(config.defaults.quietHours.end, '09:30');
});

test('免打扰使用配置时区与跨午夜边界', () => {
  const policy = structuredClone(DEFAULT_CONFIG.defaults);
  policy.quietHours.enabled = true;
  assert.equal(inQuietHours(policy, new Date('2026-12-10T15:29:59Z')), false);
  assert.equal(inQuietHours(policy, new Date('2026-12-10T15:30:00Z')), true);
  assert.equal(inQuietHours(policy, new Date('2026-12-10T23:29:59Z')), true);
  assert.equal(inQuietHours(policy, new Date('2026-12-10T23:30:00Z')), false);
});

test('room 与旧 workspace 配置别名解析一致；单人格提示显示有效版本', (t) => {
  const { dataDir, store } = setup(t);
  const workspace = path.join(dataDir, 'room');
  assert.equal(resolveBase({ dataDir, workspace }).room, workspace);
  assert.equal(resolveBase({ dataDir, workspace: '/ignored', room: workspace }).room, workspace);
  const config = store.load();
  const prompt = personaPrompt(config);
  assert.ok(prompt.includes(`版本 ${config.revision}`));
  assert.ok(prompt.includes(config.persona.name));
});
