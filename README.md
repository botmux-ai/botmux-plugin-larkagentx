# @botmux-ai/plugin-larkagentx

将 **Botmux** 的 IM User Bridge、Dashboard 和 MCP 接入本机现有 **LarkAgentX / larkx 2.1.0** 个人客户端账号。

- 包名：`@botmux-ai/plugin-larkagentx`
- Botmux 插件 ID：`larkagentx`
- Service：`auto`，仅监听 `127.0.0.1`，默认固定端口 **18960**
- Node：>= 22；Python：>= 3.9；需要现有 larkx 环境及登录态
- 运行时 npm 依赖：0；无 `preinstall` / `postinstall`

## 边界

1. **不修改 LarkAgentX 源码**。所有协议适配、cmd 5922 codec 和 Python worker 都在本插件内。
2. 不启动 Listener、AgentDispatcher、WebSocket，不调用 `mark_read` / cmd40，不获取 AccountLock / UserLock。
3. Node 配置只含非敏感路径和账号 ID。Cookie/token 由 `LarkAuth` 在原位置读取，不进入 JSON-RPC、设置响应或日志。
4. 不读取或写入 LarkAgentX 的 SQLite。插件自己的缓存位于 `$BOTMUX_PLUGIN_HOME`。
5. 话题根或引用解析失败时 **fail closed**：不会退化为顶层消息，也不会静默丢失引用。
6. 这是一套网页版内部协议适配；服务端兼容性、账号风控和 larkx 版本升级仍需由部署方评估。

## 工作原理

```text
Botmux Core
  │ loopback HTTP + independent Bearer token + X-Botmux-Plugin-Id
  ▼
LarkAgentX Node service (ESM bundle)
  │ NDJSON JSON-RPC 2.0 over stdin/stdout
  ▼
Plugin-owned Python worker (python -I)
  │ existing larkx synchronous HTTP/protobuf APIs
  ▼
Lark gateway / file host
```

Python worker 按需启动、长生命周期复用，配置变化后重建；`pythonPath` 留空时优先 `<larkAgentXDir>/.venv/bin/python`，其次 PATH 中的 `python3`。子进程不继承 Botmux bearer token、Cookie 或 `.env`；`LARKX_NO_DOTENV=1`、`LARKX_MARK_READ=0`。

### cmd 5922 的真实方向

本地 LarkAgentX 没有 cmd 5922 映射或生成类。本插件自带局部 protobuf codec。源码中的真实 schema 是：

```proto
repeated int64 chat_id_list = 1;
map<int64, string> chat_open_id_info = 1;
```

因此它是 **数字 chat ID → `oc_`**，不是直接的 `oc_` → 数字 ID。解析流程为：feed cmd1000 / joined groups cmd82 / chat entities cmd64 发现有界数字候选，再用 cmd5922（每批最多 50）反查目标 `oc_`，同时写入 Python SQLite 和 Node `PersistentIdCache`。

内部消息 proto 没有通用 `openMessageId` 字段，所以 **`om_` 没有可靠直转命令**。未缓存时必须从 cmd64 + cmd43（`PullMessagesByPositionsRequest`） 的只读近期消息页中通过时间、发送人、文本摘要锚点匹配；歧义或找不到就失败，绝不根据 `om_` 后缀猜 ID。

## 配置

Dashboard → Plugins → LarkAgentX，或 CLI：

```bash
botmux larkagentx:configure \
  --larkagentx-dir /root/iserver/LarkAgentX \
  --python-path /root/iserver/LarkAgentX/.venv/bin/python \
  --larkx-home ~/.larkx \
  --account default
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `larkAgentXDir` | `/root/iserver/LarkAgentX` | 只读导入 larkx 的目录 |
| `pythonPath` | 空 | 自动探测 venv，之后 `python3` |
| `larkxHome` | 空 | 空表示 larkx 默认 `~/.larkx` |
| `accountId` | 空 | 空表示 `default`；其它账号位于 `accounts/<id>/` |
| `service.port` | `18960` | 固定 loopback 端口；改后需重启插件 Service |

其它命令：

```bash
botmux larkagentx:status [--json]
botmux larkagentx:test [--json]
botmux larkagentx:clear-cache [--json]
```

`clear-cache` 只清插件自己的 JSON / SQLite 缓存和幂等记录，不触碰 LarkAgentX 数据库。配置 reload 与清缓存都会先阻止新发送并等待在途发送 drain；其它 worker 有活跃发送时清缓存返回 `cache_busy`，不会删掉正在使用的状态。

## IM User Bridge v1 + v0.3

安装清单保持精确 v1：

- `GET /botmux/im-user-bridge/status`
- `POST /botmux/im-user-bridge/send`
- `POST /botmux/im-user-bridge/react`

v0.3 通过 `status.features` 广告：

```json
{
  "image": true,
  "file": true,
  "quote": true,
  "react": true,
  "mentions": true,
  "richText": true,
  "postTitle": false,
  "inlineImages": false,
  "emojis": false,
  "endpoints": { "members": "/botmux/im-user-bridge/members" }
}
```

`POST /botmux/im-user-bridge/members` 使用 cmd44，并经 cmd46 补充成员信息，供 @ 联想补全。当前 composer 不支持可靠的 `@all`，所以 `supportsMentionAll` 固定为 `false`。

发送支持普通文本、Markdown→POST、数字用户 @、话题回复、引用回复、图片和文件。`clientRequestId` 同时用于：

- Node 进程内 in-flight / completed 去重及请求指纹冲突检查；
- Python SQLite 持久幂等，所有映射和请求均按 `larkAgentXDir + larkxHome + accountId` 命名空间隔离；
- SQLite `BEGIN IMMEDIATE` 活跃发送预留：同账号同 key 的跨 worker 并发返回 `send_in_progress`，不同内容返回冲突；异常释放预留，崩溃后有 120 秒有界租约；
- 每个正文/附件子操作的稳定 `PutMessageRequest.cid`；
- 多附件部分成功后的恢复，已确认子操作不会重发。

超时属于未决状态；重试必须沿用同一 `clientRequestId`，不要换 ID 盲目重发。多附件不是服务端事务。

所有 bridge 路由仅接受 loopback，并同时校验宿主导出的独立 Bearer token 和 `X-Botmux-Plugin-Id: larkagentx`。本地 `/api/*` 控制路由使用不同的插件 control token。

## MCP 工具

stdio server 暴露 11 个核心 IM 工具：

1. `larkagentx_status`
2. `larkagentx_resolve_chat`
3. `larkagentx_list_messages`
4. `larkagentx_list_members`
5. `larkagentx_send_message`
6. `larkagentx_add_reaction`
7. `larkagentx_remove_reaction`
8. `larkagentx_recall_message`
9. `larkagentx_forward_message`
10. `larkagentx_search`
11. `larkagentx_download_media`

撤回、转发和移除回应在代码中强制 `confirm: true`。所有写操作都应先获得用户明确批准。注意：larkx 文档说明，对别人的消息添加 reaction 可能让服务端将其视作已读；插件自身不会调用标已读接口。

`larkagentx_search` 当前是 larkx 原生 **用户/群搜索**，不是消息全文搜索。`download_media` 可返回小文件 base64；大文件必须提供新的绝对 `outputPath`，以 `wx` 独占创建、0600、不覆盖。

详细安全约定见 [`skills/larkagentx/SKILL.md`](./skills/larkagentx/SKILL.md)。

## Prerequisites

安装/启用前检查只验证 Python 与 `import larkx`，不连接真实账号。账号在线状态和展示名由 `status` / `test` 单独检查。

`LarkClient` 原生构造器会联网验证凭证，并在缺少资料时回写 credentials。插件为保持边界：不会主动调用其资料补全写回路径；若现有账号缺少 `app_key` 或 `user_id`，网关操作会 `auth_expired` 失败并提示先完成现有 larkx 登录，而不是修改 credentials。

## 构建与测试

构建与测试使用 [Bun 1.5](https://bun.sh/)（`packageManager` 已钉 `bun@1.5.0`）；打包测试还会用 Node 22+ 验证产物的双运行时兼容与 runner 进程启动。

```bash
bun install --frozen-lockfile
bun run typecheck      # bun check
bun run build          # Bun.build -> dist/（Node 入口 target: node，Dashboard target: browser）
bun run validate
bun run test:unit      # bun:test
bun run test:python    # 标准库 unittest
bun run test:integration
# 或完整链（等价 prepublishOnly）：
bun run test
```

锁文件 `bun.lock` 仅引用公网 `https://registry.npmjs.org/`，可用全新空缓存 `bun install --frozen-lockfile --no-cache` 复现。

测试使用 fake worker、临时假 larkx 包、loopback HTTP 和隔离目录，覆盖 cmd5922 wire codec、锚点歧义、只读 cmd64 + cmd43（`PullMessagesByPositionsRequest`）、发送/附件部分恢复、react/members、MCP、安全脱敏、错误处理、worker 冷启动超时和真实 tarball 独立安装。测试不需要也不应连接真实飞书。

`dist/` 包含全部 ESM bundle、Python worker、协议描述文件、CLI、Dashboard、MCP、prerequisites 和 Skill；tarball 不包含 `node_modules`、源目录或生命周期脚本。
