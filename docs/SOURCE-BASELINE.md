# 0.1.1 源码基线

本文件描述历史导入基线，对应提交 `eae0ec4eb8c269abdc034f4d59b311503871137f`。当前工作区已开发为 0.3.0，以下“原始字节保留”仅指该历史提交。

整理日期：2026-12-10（北京时间）。

## 来源与保留原则

本基线来自用户上传的两个源码 ZIP；同时逐文件对照同版本两个 npm TGZ。它是上传源码的可开发快照，不包含此前本机 Git 历史，也不代表已恢复完整运行环境。9 个包内文件均按原始字节保留，业务逻辑、硬编码配置和包内文档未修改。ZIP 中反斜杠目录分隔符仅在解包目标路径中归一化。

| 原始文件 | 字节数 | SHA-256 |
|---|---:|---|
| `dsh-assist-src-0.1.1.zip` | 40404 | `5afdb78e47e9ef69bfc2443fe5ff7b2374ef8558047564e805f140bd0744fd3b` |
| `dsh-assist-0.1.1.tgz` | 38481 | `27fbfcdf9d227cf6f65096acc3ed4e535e2964b2441a5613e62f7111bfddbf08` |
| `dsh-assist-media-src-0.1.1.zip` | 3642 | `2b1896d4e1cbd8e2cbeb65343b90e62f6e14ef0631989eb182be63954ba5b2d8` |
| `dsh-assist-media-0.1.1.tgz` | 3480 | `192d56a2671f349b8116da6b90dc956b489a797a033f5deede05ae222c25d689` |

原始压缩包保留在原上传文件中，仓库只纳入展开后的源码，避免重复保存发布产物。

## 包内文件清单

| 仓库路径 | 字节数 | SHA-256 | 与对应 TGZ 文件一致 |
|---|---:|---|---|
| `packages/dsh-assist/client.js` | 20386 | `2a98a9ad3f318966e267ab5c68b53efeb5c33aa7b6355d1bc0450a9fb096494d` | 是 |
| `packages/dsh-assist/cordis.patch.yml` | 283 | `f3156fa2ae9aabba88b2564c00215f5b628947100863b735d2d40c5b234fc45e` | 是 |
| `packages/dsh-assist/index.js` | 91158 | `37be7f81bd32ef74ce959b141161e2a19b5d5186f12c97c458431120e3451cd9` | 是 |
| `packages/dsh-assist/memory.js` | 10649 | `40bcd88391a224687f6cdc282b88e9f89dd7822263c1fbf875edd26584bf7bb2` | 是 |
| `packages/dsh-assist/package.json` | 637 | `82cd88f48206da749677d87d02fa486b7b48b03417243491c51a0d9da503ffd0` | 是 |
| `packages/dsh-assist/README.md` | 1149 | `32aea70cd072857e0d39cb901c746d7f198e9ee860eccb3a529534cd07e813db` | 是 |
| `packages/dsh-assist/settings.js` | 9767 | `f77311dedef88724aa83fdb47b2c1d7fc2760bfdbfbe235514dc8af1c17ae5b4` | 是 |
| `packages/dsh-assist-media/index.js` | 7734 | `1b9bca3b478ec5a4f4553e4f3f1bcd0ea6a186cefbc89cd2281dc5f370f265ef` | 是 |
| `packages/dsh-assist-media/package.json` | 313 | `6aa454a3c132c43e6655048c7f200353df0e76df9dbb13bd8164705d1f450c20` | 是 |

## 验证结果

- 两份 ZIP 与两份 TGZ 的文件集合一致，9 个文件内容逐字节相同。
- 5 个 JavaScript 文件通过 `node --check` 语法检查；这不会启动插件或执行其业务逻辑。
- 根工作区通过 `npm pack --dry-run --json --workspaces --ignore-scripts` 清单检查，分别列出主插件 7 个文件和媒体插件 2 个文件；未执行安装或实际发布。
- 对源码执行常见 API Key、访问令牌、私钥与长字面量凭据的静态模式扫描；没有匹配项。此结果不能证明所有形式的敏感信息均不存在。
- 源码保留已有本机路径、默认主人称呼及微信标识；这些不是运行凭据，但迁移时仍需改成用户配置。
- 未运行 `npm install`、未启动 DSH 或微信适配器、未调用微信/OpenRouter、未验证真实收发和工具执行。

## 当前没有收到的运行组成

| 缺少的内容 | 影响 |
|---|---|
| `room/AGENTS.md` | 无法核验当前助手完整人设与工具使用规则。 |
| 微信适配器 `app/` 中的 17 个 Python 文件及依赖声明 | 无法核验用户提及的 `messages.py` / `adapter.py` 补丁和实际协议兼容性。 |
| 脱敏后的桌面 Profile `cordis.patch.yml` / `assist-chat` 预设 | 无法重建完整模型、工具和宿主接入配置。 |
| 原始 Git 历史、自动化测试及额外构建脚本 | 上传包未包含；不据此推断原工程绝对没有。 |

不应补造这些文件或把当前仓库称为可独立运行的完整微信发行版。后续接收时再纳入对应目录。

## 已知差异与待处理项

- 主插件 `index.js` 读取 `config.room`，包内 `cordis.patch.yml` 写的是 `workspace`；路径配置需后续统一。
- 媒体插件的数据目录、队列路径和模型配置文件路径仍写死；主插件另有本机微信适配器目录默认值。
- 主插件 `README.md` 安装示例仍引用 `0.1.0.tgz`，部分运行日志/接口版本为 `0.0.2`，包版本为 `0.1.1`。本次保留，以保证导入基线可追溯。
- 群聊 `smart` 当前依靠固定关键词/提及加频率控制，并未实现产品方案中的语义参与决策。
- 档案整理当前仅取待处理记录末尾 40 条，却推进全部偏移；无有效 JSON 时也推进偏移。这是后续必须修复的可靠性问题。
- 人物记忆目前缺少逐条来源、纠错、删除及防止旧消息重新提取的机制；混合记忆仍属于后续产品需求。

## 工作区命令

在支持本插件的 Node.js / npm 环境下：

```sh
npm run check
npm run pack:plugins
```

`check` 只做 JavaScript 语法检查。`pack:plugins` 为两个工作区分别生成 TGZ 到当前目录；不启动插件、不修改桌面 Profile。安装与业务验证仍需要既有 DSH 宿主、适配器、预设和凭据。
