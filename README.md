# chatbot · 全向助手

基于 DSH 的私人聊天助手项目。当前纳入主插件 `dsh-assist` 与媒体工具 `dsh-assist-media` 的 **0.1.1 原始源码**，并记录下一阶段产品设计。

## 当前状态

- 两个源码 ZIP 内的 9 个文件已按原始字节导入，与同版本 TGZ 逐文件一致。
- 本次仅建立源码基线和设计文档，未修改现有业务逻辑。
- 已验证 JavaScript 语法；尚未在此环境完成 DSH、微信或 OpenRouter 实机联调。
- `room/AGENTS.md`、本机修改过的微信 Python 适配器、桌面 Profile / `assist-chat` 预设不在上传 ZIP 中，后续需补齐。

## 产品方向

用户已确定：**一个可调整人设的主助手、自动提取且可人工纠正的记忆、结合上下文自主参与群聊。**

一个人格可服务多个独立会话；群聊可以覆盖活跃度、回复长度、免打扰和模型等行为设置。自主参与、逐条记忆管理等属于设计目标，不能视为 0.1.1 已有功能。

## 目录

| 路径 | 内容 |
|---|---|
| `packages/dsh-assist/` | 微信消息处理、模型路由、人物档案、侧栏与独立设置页 |
| `packages/dsh-assist-media/` | OpenRouter 生图与识图工具 |
| [docs/SOURCE-BASELINE.md](docs/SOURCE-BASELINE.md) | 来源、文件哈希、验证结果、当前缺失项 |
| [docs/PRODUCT-DESIGN.md](docs/PRODUCT-DESIGN.md) | 本轮产品方案、设置默认值、关键流程、分期与验收 |
| [docs/REFERENCE-RESEARCH.md](docs/REFERENCE-RESEARCH.md) | DSH-World 等项目的一手资料与借鉴边界 |

## 本地检查与打包

在支持本项目的 Node.js / npm 环境中执行：

```sh
npm run check
npm run pack:plugins
```

`check` 仅检查语法。`pack:plugins` 分别打包两个 workspace，不会启动 DSH，也不会安装到桌面 Profile。运行仍依赖既有宿主、微信适配器、预设和模型凭据。

原始源码仍含本机路径，`workspace` / `room` 配置名称尚未统一，包内旧 README 示例也保持原样。请先阅读源码基线，勿把当前快照当成可直接迁移到任意电脑的完整安装方案。

## 开发约定

以可追溯的小步迭代推进：先修复配置与状态可靠性，再落地人格和记忆管理，最后加入自主参与判断。每次功能变更说明生效时机与真实验证范围。运行数据、聊天记录、密钥、依赖目录和本机 Profile 不进入源码仓库。
