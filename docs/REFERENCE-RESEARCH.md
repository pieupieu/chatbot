# 聊天助手设置参考

核验日期：2026-12-10（北京时间）。以下为官方文档与源码审阅，不是竞品安装或微信实测。产品方案中的默认参数由本项目提出，不是这些项目的推荐值。

## 1. DSH-World：同一人格、分开的观察与发送

官方控制台支持编辑名字、身份、性格与表达方式，预览人设。微信模块将普通群动态与模型唤醒分开，模型可主动读取已配置群的历史；实际出站通过发送工具产生，普通最终文本不会自动转发到微信。

借鉴：一个人格可以服务独立群会话；接收、参与判断、生成、投递应分开。全向助手可以用新消息短批次触发判断，但这属于本项目的设计差异，并非声称照搬了上游已有实现。

- [DSH-World 官方 README](https://github.com/chenkezhen480/dsh-world)
- [Windows 微信模块说明](https://github.com/chenkezhen480/dsh-world/blob/main/src/ecosystem/wechat/windows/README.md)

兼容性待核实：上游微信说明的当前范围写协议 4，旧准备段仍写协议 3；现有全向助手生成的连接文件为协议 3。用户本机补丁版 Python 代码未收到，不能据此认定支持上游全部主动读取接口。

## 2. AstrBot：全局默认与会话覆盖

官方目前将原自定义规则称为会话配置映射。基础配置与会话显式覆盖组合生效，可恢复继承；列表覆盖是整体替换，空列表表示清空。

借鉴：群级设置展示实际值与来源，提供“跟随全局”。单一人格保持全局一致，群级只覆盖行为。将“短期群上下文”“长期记忆”“定时主动任务”分开命名。

- [会话配置映射](https://docs.astrbot.app/use/custom-rules.html)

## 3. Koishi：共享配置定义

官方 Config Schema 同时用于校验、默认值和控制台表单，支持范围、分组和联动。

借鉴：全向助手侧栏与独立设置页共用字段定义、校验和服务端配置，避免同一开关显示与实际行为不一致。这里借鉴工程方式，不引入另一套机器人宿主。

- [配置构型](https://koishi.chat/zh-CN/guide/plugin/schema)

## 4. SillyTavern：摘要可纠正，虚拟群聊不直接套用

Summarize 提供自动摘要、手动编辑、恢复上一版和暂停更新。官方明确指出自动摘要可能遗漏或产生错误。其 Group Chats 调度的是多个虚拟角色；Natural Order 涉及提及、活跃概率和随机角色选择。

借鉴：提供记忆来源、修正与版本管理。真人微信群的参与判断应允许沉默，不能套用“没选中就随机让一个角色发言”的逻辑。

- [Summarize](https://docs.sillytavern.app/extensions/summarize/)
- [Group Chats](https://docs.sillytavern.app/usage/core-concepts/groupchats/)

## 结论

设置继承参考 AstrBot，配置一致性参考 Koishi，观察与发送分离参考 DSH-World，人工纠错参考 SillyTavern。自主参与判断和有来源的混合记忆，按本项目的真人聊天场景独立设计，详见 [PRODUCT-DESIGN.md](PRODUCT-DESIGN.md)。
