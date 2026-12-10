# chatbot · 全向助手

基于 DSH 的私人聊天助手，当前开发版本为 **0.3.0**。本版实现了已经确定的三个方向：**一个可调整的人格、自动提炼与人工管理结合的混合记忆、按上下文判断的自主群聊参与**。

仓库包含主插件 `dsh-assist` 和生图 / 识图工具 `dsh-assist-media`。两包共同使用一个数据目录，配合现有 DSH 桌面 Profile、`assist-chat` 预设和微信适配器运行。Windows、真实微信和真实模型服务的接入仍需在目标机器验收；离线测试不能替代这一步。

## 0.3.0 可以做什么

| 页面 | 已实现内容 |
|---|---|
| 概览 | 查看适配器、实际数据目录、待发送数量；启动、停止、重载适配器；暂停主动参与 |
| 聊天 | 群和私聊白名单；全局默认和逐聊天覆盖；停用、只观察、回复；参与方式、活跃度、回复长度、记忆、免打扰；本地预览和明确选择的微信发送 |
| 助手 | 唯一人格的名称、别名、身份、性格、表达方式、补充规则；主人稳定账号 ID |
| 记忆 | 查找、新增、纠正、固定、删除；查看真实来源；主人私有、指定聊天或明确共享范围；手动整理 |
| 能力 | 普通回复、较长任务、复杂任务、参与判断、记忆整理模型；生图 / 识图开关及模型；整理节奏与媒体超时 |
| 记录 | 参与决定、模型调用、记忆变更和投递状态，区分排队、领取、已确认发送与无法确认 |

侧栏入口是 **设置 → 全向助手**，独立页面位于当前 DSH 服务的 `/dsh-assist/settings`，也保留 `/dsh-assist/ui`。使用宿主实际地址和端口打开，不固定为 3099。

### 关键行为

- 群与私聊分别保留上下文，人格相同不代表共用会话。全局设置提供默认值，单个聊天可覆盖并恢复继承。
- 自主参与将短时间内的消息合并，再判断回复、等待或略过；受最短间隔、每小时上限、判断预算和候选过期控制。明确请求另行处理，但仍服从聊天模式与完全静默设置。
- “只观察”可以整理记忆，但不会回复；“停用”停止该聊天的新消息处理。“暂停主动参与”保留按聊天策略处理的直接请求。
- 人工修改的记忆受保护，自动冲突进入待确认。删除和纠错抑制旧来源重复提炼；删除助手记忆不会删除微信原始消息。
- 设置和记忆版本改变时，旧的在途回复失效，后续重建托管会话。升级为隔离旧记忆也会建立新会话，**旧 DSH 历史不会删除**。
- 聊天页的本地测试使用独立 preview 会话；常驻微信群的原生 DSH 入口用于查看历史。微信投递通过控制台明确选择发送，或由适配器入站消息触发，不把原生会话中的随手输入自动转发。
- 只有本轮最终回答进入发件箱。图片按会话与回合归属；生成、排队和收到微信回执是不同状态，没有完整确认时不声称送达。

## Windows：已有 0.1.1 的最短升级步骤

以下假设两个新包已放在原来的 `F:\dsh\机器人\assist\dist\`。从源码打包时，产物位于**仓库根目录的 `dist`**，请把命令路径改为实际位置。

1. 完全退出 DSH 桌面版，并确认旧适配器已停止。
2. 备份当前**实际数据目录**。若一直使用原配置，可在 PowerShell 执行：

   ```powershell
   $assistData = "F:\dsh\机器人\assist\data"
   $assistBackup = "$assistData.backup-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
   Copy-Item -LiteralPath $assistData -Destination $assistBackup -Recurse
   ```

   自定义过 `dataDir` 时先替换 `$assistData`。同时保存现有桌面 Profile、`room` 人设和适配器配置，便于恢复原环境。
3. 安装两个 0.3.0 包：

   ```powershell
   dsh plugin --profile desktop add "F:\dsh\机器人\assist\dist\dsh-assist-0.3.0.tgz"
   dsh plugin --profile desktop add "F:\dsh\机器人\assist\dist\dsh-assist-media-0.3.0.tgz"
   ```

4. 重启桌面版，打开 **设置 → 全向助手**。核对实际目录、适配器状态、主人 ID、模型和白名单，再用聊天页做本地预览。预览会调用模型；明确选择发送后才请求投递到微信。

**升级会把记忆写为 schema 2。回滚必须恢复升级前的数据备份，不能只换回旧包后继续使用新格式的 `people.json`。** 详细流程见 [0.3.0 发布说明](docs/RELEASE-0.3.0.md)。

## Windows：首次安装

先准备可工作的 DSH `desktop` Profile、模型配置和默认名为 `assist-chat` 的会话预设。微信环境还需要：

- `wechatDir/app/adapter.py` 及配套 Python 源码；
- `wechatDir/host/.venv/Scripts/python.exe` 或显式配置的 Python；
- `wechatDir/host/config.json`、有效微信登录状态和适配器依赖。

媒体功能需要可用的 OpenRouter 凭据及支持所选任务的模型。插件从宿主进程的 `OPENROUTER_API_KEY` 环境变量，或用户 `.dsh/.credentials.yaml` 中读取凭据；设置页不负责开通模型服务。

这些前提具备后，执行上面的两条安装命令并重启，在控制台配置主人、人格、模型和需要接入的聊天。初次没有已选聊天时，不会自动把全部微信聊天加入白名单。

本仓库**没有包含**用户真实 `room/AGENTS.md`、本机修改过的 17 个微信 Python 文件、完整桌面 Profile / `assist-chat` 预设、登录状态与模型凭据。因此两个 TGZ 是插件交付物，不构成从零安装整套微信运行环境的安装器。

## 数据目录与迁移

主插件和媒体插件按以下顺序选择数据目录：

1. 各自插件配置的 `dataDir`。
2. 宿主进程环境变量 `DSH_ASSIST_DATA_DIR`。
3. 检测到旧目录 `F:/dsh/机器人/assist/data` 已存在时，自动沿用。
4. 否则使用当前用户 `.dsh/assist/data`，Windows 通常为 `%USERPROFILE%\.dsh\assist\data`。

**两个插件的最终目录必须一致。** 只修改主插件的 `dataDir` 会让媒体插件读取另一份配置，图片也无法被主插件正确收取。可以在两包配置中同时填写同一绝对路径，或共同使用 `DSH_ASSIST_DATA_DIR`。改变目录不会自动搬运数据；有历史数据时，退出宿主后再迁移整个目录。

| 主插件宿主配置 | 默认值或含义 |
|---|---|
| `room` | `dataDir` 同级的 `room`；兼容旧名称 `workspace`，同时填写时 `room` 优先 |
| `wechatDir` | 优先使用 `DSH_ASSIST_WECHAT_DIR`，否则为 `%LOCALAPPDATA%/dsh-assist/wechat` |
| `agentPreset` | `assist-chat` |
| `autoStartWechat` | `true`；可设 `false` 后手动启动 |
| `python` | 适配器 `.venv/Scripts/python.exe`，可显式覆盖 |

例如，在现有桌面 Profile 中找到两个插件条目，将**两边的** `config.dataDir` 都设为 `D:/assistant/data`；主插件的 `config.room` 可指向原人设目录，`config.wechatDir` 指向真实适配器目录。不要重复新增同名插件实例。目录、预设、Python 等宿主配置改变后需要重启桌面版。

0.3.0 首次建立 `assist-config.json` 时读取旧白名单设置和模型路由。记忆仍在 `people.json` 中，但升级为逐条、有版本、有来源和作用域的 schema 2。旧档案缺少真实来源的部分会明确标记，并默认仅主人私聊可用，不自动向群公开。自动迁移不等于整份数据备份。

## 从源码检查与打包

本轮构建环境使用 **Node.js v24.22.3 / npm 11.21.3**。其他版本没有在本文作兼容性保证。两个插件没有新增第三方运行时依赖。

在仓库根目录执行：

```powershell
npm run check
npm test
npm run pack:plugins
```

| 命令 | 实际作用 |
|---|---|
| `npm run check` | 遍历源码、脚本和测试执行 `node --check`，只检查 JavaScript 语法 |
| `npm test` | 枚举测试文件后运行 Node 内置测试，不依赖 Windows 的通配符展开；DSH、模型和微信边界由测试替身提供 |
| `npm run pack:plugins` | 使用 `npm pack --json --ignore-scripts`，核对模块清单、包名、版本、大小和摘要 |

打包成功后得到：

```text
dist/dsh-assist-0.3.0.tgz
dist/dsh-assist-media-0.3.0.tgz
dist/manifest-0.3.0.json
```

清单包含实际文件列表、大小、SHA-256 与 npm integrity，可用于核对传输后的产物。打包不会安装到 DSH，也不会启动微信或调用模型。

浏览器交互测试需要 Playwright 与 Chromium。尚未准备时可在开发环境执行：

```powershell
npm install --no-save --package-lock=false playwright
npx playwright install chromium
npm test
```

也可用 `ASSIST_TEST_CHROMIUM` 指向已有 Chromium。缺少浏览器时，相应测试显示 `skipped`；跳过不代表通过，发布前应查看实际输出。浏览器测试使用本地测试服务和假的外部依赖，不向真实微信群发消息。

## 目录与文档

| 路径 | 内容 |
|---|---|
| `packages/dsh-assist/` | 配置、人格、记忆、群聊参与、适配器管理、发件箱和设置界面 |
| `packages/dsh-assist-media/` | OpenRouter 生图 / 识图、媒体预算与回合归属 |
| `tests/` | 配置、记忆、调度、会话、媒体、投递和界面的离线测试 |
| `scripts/` | 语法检查、测试入口和双包打包 |
| [docs/RELEASE-0.3.0.md](docs/RELEASE-0.3.0.md) | 本版功能、安装、迁移、回滚与验证边界 |
| [docs/VALIDATION-0.3.0.md](docs/VALIDATION-0.3.0.md) | 本轮 140 项测试、真实 Chromium、空目录安装与产物摘要 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变化 |
| [docs/PRODUCT-DESIGN.md](docs/PRODUCT-DESIGN.md) | 用户确定的方向与完整设计；实际交付范围以发布说明为准 |
| [docs/REFERENCE-RESEARCH.md](docs/REFERENCE-RESEARCH.md) | DSH-World 等项目的一手资料 |
| [docs/SOURCE-BASELINE.md](docs/SOURCE-BASELINE.md) | 历史 0.1.1 来源与原始哈希；原始文件在历史提交保留，不代表当前文件未修改 |

运行数据、真实聊天记录、密钥、依赖目录和本机 Profile 保存在运行环境中，不作为项目源码提交。
