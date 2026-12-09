# dsh-assist 全向助手

微信私人助理插件：dsh-world 微信底座接入、白名单群观察、人物档案、群聊天框、按消息选模型、生图/识图工具。

## 安装（tgz）

```powershell
dsh plugin --profile assist add ./dsh-assist-0.1.0.tgz
```

然后在 profile 的 `package.json` 里把 `dsh-assist` 加进 `dsh.profile.bundles`（或让 `dsh plugin` 自动写入），重启 profile。

## 组成

- `index.js`：Host 插件。微信适配器拉起/自愈、入站分发、出站发件箱、白名单/静默/免打扰、模型路由、人物档案更新、HTTP 路由（UI/设置/房间/回执）。
- `client.js`：侧栏「设置 → 全向助手」页面（群聊天框列表 + 模型路由表单）。
- `memory.js`：人物档案（画像、需求、关系网、群友列表）。
- `settings.js`：Host 端独立设置页（`/dsh-assist/settings`），无侧栏时用。
- `cordis.patch.yml`：插件插入声明。

## 数据位置

`F:\dsh\机器人\assist\data`：`wechat-whitelist.json`、`model-router.json`、`people.json`、`observations.jsonl`、`wechat-rooms.json`、`wechat-outbox.json`、`logs/`。
