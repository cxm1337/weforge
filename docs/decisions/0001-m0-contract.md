# 0001 · M0 服务与协议基线

这份基线概述当前单机协议。具体的[文档恢复](0002-collaboration-storage.md)、[运行命令](0005-runner.md)和[编辑同步](0006-runtime-sync.md)另有完整说明。

## 服务入口

API 和 Runner 都绑定本机回环地址。Vite 同源代理 `/api`，浏览器直接访问 API 的生产入口由后续部署设计决定。

| 服务 | 存活检查 | 就绪检查 |
| --- | --- | --- |
| API | `GET /api/healthz` 返回 200 与 `{"status":"ok"}` | `GET /api/readyz` 并发检查 PostgreSQL 的 `SELECT 1` 和 Runner 的就绪接口。两者通过时返回 200，否则返回 503。响应包含 `status` 和 `checks.database`、`checks.runner` |
| Runner | `GET /healthz` 返回 200 与 `{"status":"ok"}` | `GET /readyz` 未启用运行时返回 200 与 `{"status":"ready"}`。设置 `RUNNER_TOKEN` 后还须确认 Docker 和 Node 镜像可用 |

健康探针不包含请求正文或凭据，不缓存响应。Web、API 和跨语言冒烟测试均使用 `packages/protocol` 中的响应验证。业务协议从 v1 开始，HTTP 路径使用 `/api/v1`。协作 WebSocket 消息携带 `version: 1` 与 `type`。终端帧约定见[终端](0008-terminal.md)。Runner 的 Go 结构在 `services/runner/protocol.go`，TypeScript 验证器在 `packages/protocol/src/runtime.ts`，由 Linux 集成测试核对兼容性。

同一版本允许添加可忽略的字段。字段含义、枚举或鉴权语义发生不兼容变化时启用新版本。业务错误对象包含 `code`、`requestId` 和可选的安全提示，基线错误码包括 `FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`INVALID_STATE`、`RESOURCE_EXHAUSTED` 和 `UNAVAILABLE`。

## 身份与文件

开发和部署使用各自的 GitHub OAuth App。本地回调使用网页的同源代理 `http://127.0.0.1:5173/api/v1/auth/github/callback`。服务端使用 `read:org` 检查目标组织成员身份，只有状态为 `active` 的成员能建立会话。接口、有效期和故障处理见[登录与会话](0003-github-session.md)。

| 能力 | owner | editor | viewer |
| --- | --- | --- | --- |
| 读取文件、加入协作、访问预览 | 是 | 是 | 是 |
| 创建或修改文件、提交协作更新、使用终端、启停 | 是 | 是 | 否 |
| 管理成员 | 是 | 否 | 否 |

所有入口按当前成员关系授权，撤权后终止相关连接。文件以服务端生成的稳定 ID 标识，重命名保留 ID。树操作按工作区串行，通过事务检查文件路径版本和删除前的内容 revision，活跃路径必须唯一。删除保留墓碑，晚到的文档更新不能复活文件。

## 文档 revision 与持久化确认

每个文件持有自己的递增 revision。客户端为每个更新生成唯一 `updateId`，重连重发时保留该 ID。服务端按 `(fileId, updateId)` 去重，在同一事务中追加 Yjs 更新并分配 revision。提交成功后返回 `durabilityAck`，含 `fileId`、`updateId` 和 `revision`。同一 ID 内容不同返回 `CONFLICT`；数据库异常返回 `UNAVAILABLE`，客户端保存待重试状态。同步完成事件与持久化确认分开表示。

检查点包含能还原的完整 Yjs 状态及覆盖的 revision。服务端验证可重放后提交检查点，并在同一事务截断已覆盖更新日志。去重记录独立保留，确保重试仍返回同一 revision。运行前 checkpoint 固定文件树版本与每个有效文件的已保存 revision，在一致的数据库快照中生成。Runner 完成物化后才启动命令。

## Runner 状态与幂等

状态转换为 `stopped → starting → running → stopping → stopped`。转换失败进入 `failed`，调用方可以重新发起期望操作。Runner 保存目标状态、文件清单和最近操作。API 记录请求与结果，状态查询直接检查 Runner。单机所有权代次固定为 1。

每个内部命令携带 `workspaceId`、`requestId`、`idempotencyKey`、`operationSequence` 和所有权代次。API 对最新请求的同参数重试返回原操作结果，复用旧 ID 或变更参数返回 `STALE_OPERATION`。Runner 拒绝相同序号的不同内容、过期代次或较旧操作。

## 验证示例

1. 两位用户同时提交不同的 Yjs 更新，服务端分别返回不同 revision。双方合并后内容一致。
2. 数据库事务失败时，更新返回 `UNAVAILABLE`。客户端以相同 `updateId` 重发，在收到确认前保持未保存。
3. 启动命令超时后以同一幂等键重发。两次请求引用同一个操作，最多保留一个工作区容器。
4. 完成停止后重放先前的启动请求，工作区保持停止。

使用 `npm run test:local` 验证保存、授权和幂等操作，使用[真实容器验收](../runtime-test.md)验证完整路径。
