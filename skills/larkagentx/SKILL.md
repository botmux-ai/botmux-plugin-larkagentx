---
name: larkagentx
description: 通过 botmux-plugin-larkagentx 使用本机 LarkAgentX/larkx 个人账号读取会话、发消息、回应、撤回、转发、搜索与下载媒体。需要已配置的 larkx 登录态。
---

# LarkAgentX IM

使用 `larkagentx_*` MCP 工具操作本机现有 LarkAgentX 账号。插件只复用同步 HTTP/protobuf 能力，不启动 Listener、AgentDispatcher、WebSocket 或 `mark_read`。

## 工具

- `larkagentx_status`：检查账号在线状态。
- `larkagentx_resolve_chat`：将 `oc_` 解析为数字 chat ID。
- `larkagentx_list_messages` / `larkagentx_list_members`：只读拉取消息和成员。
- `larkagentx_send_message`：发送文本、Markdown、@成员、话题回复、引用、图片或文件。
- `larkagentx_add_reaction` / `larkagentx_remove_reaction`：添加或移除回应。
- `larkagentx_recall_message` / `larkagentx_forward_message`：撤回或转发。
- `larkagentx_search`：搜索用户和群（不是消息全文搜索）。
- `larkagentx_download_media`：下载消息资源；大文件必须指定新的绝对 `outputPath`。

## 安全规则

1. 发送、撤回、转发和移除回应前必须获得用户明确批准；代码中的后三者要求 `confirm: true`。添加回应也须先获批准；Lark 服务端可能把对别人的消息添加回应视作已读，插件自身从不调用 cmd40/mark_read。
2. `om_` 没有内部协议直转。提供 `messageAnchor` 的时间、发送人和文本摘要；解析歧义或失败时如实报告，绝不猜数字 ID。
3. 话题根解析失败时绝不退回主会话；引用解析失败时绝不静默取消引用。
4. 同一逻辑发送使用稳定的 `clientRequestId`。超时属于未决状态，不要换一个新 ID 盲目重发。
5. 本地附件路径必须由用户明确批准。`outputPath` 只创建新文件，不覆盖现有文件。
6. 不输出 Cookie、token、Authorization、credentials 内容、附件 base64 或账号存储路径中的敏感信息。
7. 插件不会修改 LarkAgentX 源码或数据库；清理缓存仅影响插件自己的 JSON/SQLite 状态。
