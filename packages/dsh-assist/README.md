# dsh-assist 0.3.0

DSH 全向助手主插件：提供单一人格、混合记忆、自主群聊参与、微信消息编排和统一设置页。生图 / 识图由同版本 `dsh-assist-media` 提供。

## 功能

- **同一个人格**：可编辑名字、别名、身份、性格、表达方式和补充规则；用稳定账号 ID 绑定主人。
- **混合记忆**：按真实主体、账号和范围存储；自动提炼、真实来源、人工纠正、固定、删除、待确认和版本控制。人工版本不会被自动整理直接覆盖。
- **自主参与**：对短批次消息判断回复、等待或略过，受发言间隔、每小时上限、判断预算和有效期约束；聊天可覆盖全局行为。
- **可核对的投递**：区分最终回答、排队、领取与回执；未确认时保留未知状态；图片绑定实际会话与回合。
- **六页控制台**：概览、聊天、助手、记忆、能力、记录；侧栏与独立页面使用同一套接口。

入口为 **设置 → 全向助手**。独立页面在当前 DSH 服务的 `/dsh-assist/settings`，旧入口 `/dsh-assist/ui` 也保留。

## 安装

在已配置好的 DSH `desktop` Profile 安装两个 0.3.0 包，然后重启。以下命令假设当前目录就是两个 TGZ 所在处：

```powershell
dsh plugin --profile desktop add ".\dsh-assist-0.3.0.tgz"
dsh plugin --profile desktop add ".\dsh-assist-media-0.3.0.tgz"
```

升级前完全退出桌面版并备份实际 `dataDir`，同时保存原 Profile、`room` 人设和适配器配置。旧 `people.json` 会迁移为 schema 2；降级到 0.1.1 必须恢复升级前数据，不能只降级插件。

本包依赖已有 DSH 会话、模型目录、工具及 Web 服务，默认使用 `assist-chat` 预设。微信需要本机适配器的 `app/adapter.py`、配套 Python 模块、Python 环境、`host/config.json` 和登录状态。用户真实 `room/AGENTS.md`、17 个适配器 Python 文件、完整桌面 Profile / 预设不在本包内。

安装后先核对实际目录与连接，再配置主人、模型和白名单。聊天页本地测试会调用模型，使用独立 preview 会话，默认只显示结果；选择发送后才进入微信发件箱。常驻群会话的原生 DSH 入口用于看历史，微信投递通过控制台明确发送或适配器入站触发。

升级与记忆版本变更会重建托管会话，以免继续使用旧记忆；旧 DSH 历史不会删除。本次开发环境尚未完成真实 Windows、微信和 OpenRouter 联调。

## 宿主配置

包内 `cordis.patch.yml` 插入插件并使用空 `config`。按需在已有插件条目中覆盖，不重复添加第二实例。

| 字段 | 行为 |
|---|---|
| `dataDir` | 显式配置 → `DSH_ASSIST_DATA_DIR` → 已存在的旧 `F:/dsh/机器人/assist/data` → 当前用户 `.dsh/assist/data` |
| `room` | 会话工作目录；默认 `dataDir` 同级 `room` |
| `workspace` | 旧版 `room` 别名；同时提供时 `room` 优先 |
| `wechatDir` | 显式配置 → `DSH_ASSIST_WECHAT_DIR` → `%LOCALAPPDATA%/dsh-assist/wechat` |
| `python` | 可覆盖适配器 Python；Windows 默认 `wechatDir/host/.venv/Scripts/python.exe` |
| `agentPreset` | 默认 `assist-chat`，须是宿主已有预设 |
| `autoStartWechat` | 默认 `true`；设为 `false` 后可在控制台手动启动 |
| `replyTimeoutMs` | 默认 120000 毫秒，单次回答总等待上限 |

例如主插件的 `config` 可以写成：

```yaml
dataDir: D:/assistant/data
room: D:/assistant/room
wechatDir: C:/Users/你的用户名/AppData/Local/dsh-assist/wechat
agentPreset: assist-chat
autoStartWechat: true
```

此时媒体插件的 `config.dataDir` **也必须设为 `D:/assistant/data`**。两包需要同一份设置与媒体队列。也可以两包都不单独设置目录，统一使用宿主环境变量 `DSH_ASSIST_DATA_DIR`。改目录不会自动搬运旧数据；迁移文件、修改宿主配置后重启桌面版。

行为设置保存在 `assist-config.json`。首次生成时迁移旧白名单与路由设置，后续通过控制台保存。人格、聊天策略、模型和记忆变更会使旧回合失效，后续按新版本建立上下文。

## 记忆迁移与范围

长期记忆仍写在 `people.json`，结构升级为 schema 2。条目包含主体 ID、账号、范围、状态、来源、版本和时间信息。名称只用于显示，同名不因此合并。

旧档案没有可靠源消息 ID 和时间时，明确标记来源不可用，默认主人私有；绑定正确主人 ID 后的私聊才可使用，不会因迁移向群公开。用户可在确认内容后调整共享范围。

纠正和删除抑制旧来源重提。删除助手记忆不会删除微信原文、外部备份或宿主历史会话。原子写入避免半份 JSON，但不自动生成整套降级备份。

## 包内模块

| 模块 | 职责 |
|---|---|
| `index.js` | 宿主接入、HTTP 接口、会话与批次整理编排 |
| `config.js` / `storage.js` | 配置校验、继承、迁移与持久化 |
| `autonomy.js` | 群聊候选、直接请求、判断预算、等待与过期 |
| `memory.js` | 条目化记忆、来源核验、作用域、修改与删除 |
| `llm.js` / `session.js` | 结构化辅助调用、最终回复、取消与超时 |
| `adapter.js` | 既有微信适配器配置同步与生命周期 |
| `outbox.js` / `text.js` | 投递状态、媒体领取、微信文本与分段 |
| `settings.js` / `client.js` | 独立控制台与侧栏入口 |

本轮构建环境为 Node.js v24.22.3 / npm 11.21.3。源码检查、离线测试和打包见仓库根 README；完整迁移与回滚见 [0.3.0 发布说明](https://github.com/pieupieu/chatbot/blob/main/docs/RELEASE-0.3.0.md)。
