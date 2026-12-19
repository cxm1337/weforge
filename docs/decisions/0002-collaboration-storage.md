# 协作保存与故障恢复

单个 API 进程负责 WebSocket 房间，PostgreSQL 保存文件状态。[GitHub 登录](0003-github-session.md)签发协作服务使用的会话。浏览器按稳定的文件 ID 打开[任意目录的文件](0004-file-tree.md)，同一工作区的 HTTP 和 WebSocket 操作读取同一套数据库成员关系。创建工作区时，工作区记录、所有者权限和默认的 `README.md` 在一个事务中写入。

同源客户端连接 `/api/v1/workspaces/{workspaceId}/files/{fileId}/collab`，使用 `weforge_session` cookie。数据库仅保存随机会话令牌的 SHA-256 摘要。服务端在加入房间、交付快照和向其他连接广播前检查工作区权限。写入事务持有会话和成员记录的共享锁，使撤权和编辑具有确定的先后顺序。闲置连接每 30 秒重新检查权限。

首次连接和重新连接都先收到 `snapshot`。客户端应用快照，再用原来的 UUID 和原始字节重发待确认更新。客户端消息使用 `version: 1`、`type: "update"`、`updateId` 和 Base64 编码的 Yjs V1 更新 `update`。每次更新最多 1 MiB。服务端提交成功才发送 `durabilityAck`，内含 `fileId`、`updateId` 和十进制字符串 `revision`，随后向房间内其他已授权成员发送更新。字段定义见 `packages/protocol/src/collab.ts`。

浏览器通过 `weforge.tree.v1` WebSocket 子协议订阅 `workspaceChanged` 通知，收到后重新读取已授权的工作区详情。通知只表示列表需要刷新，路径和权限以 HTTP 响应为准。重连也会刷新列表。只识别原有事件的客户端可以继续连接。

每篇文档使用一行数据库记录来串行分配 revision。更新、内容摘要和去重凭据在同一事务提交。重复提交获得原 revision，同一 ID 搭配不同内容返回 `CONFLICT`。提交结果未知时，房间连接重新读取快照，发送方保留未确认更新供重试。文件墓碑会拒绝迟到的写入。

每积累 128 次更新，服务端在写入事务内合并二进制更新、验证检查点并截断已覆盖的日志。合并时保留依赖尚未到达的编辑，去重凭据持续保留。恢复在同一数据库快照内读取检查点和余下的日志。全量快照及去重凭据的增长是后续容量规划的约束，多实例广播仍需跨进程分发。

API 初始化表结构时，多个启动进程通过同一事务级咨询锁串行执行。PostgreSQL 执行 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 时即使字段已存在也会申请独占锁。长时间读取的恢复快照会让这条语句排队，后续写入也要等待。因此在锁内检查文档表的 `name` 和 `path_version` 字段，仅在缺少时补列。已有索引也需要同样处理。`CREATE INDEX IF NOT EXISTS` 会在检查名称之前取得表级共享锁，可能与正在保存的工作区互相等待。先用 `to_regclass` 查询索引是否已存在，能让已经升级的数据库在有写入时正常启动。升级失败会回滚，下一次初始化可以重试。

在可创建表的专用 PostgreSQL 测试库上设置 `TEST_DATABASE_URL`，从仓库根运行 `npm run test:collab`。测试涵盖两个客户端、强制结束并重启 API、丢失确认、提交失败、权限变更、压缩期间恢复，以及恢复快照尚未释放时重新初始化现有表结构。
