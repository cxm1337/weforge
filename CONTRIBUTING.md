# 协作约定

开始前请阅读 [README](README.md)、[架构](docs/architecture.md) 和 [路线图](docs/roadmap.md)。

## 开始一项工作

1. 从当前 Milestone 选一个 Issue，确认依赖和完成标准后认领。
2. 涉及协议、持久化、权限或运行环境边界的调整，先补充简短设计决策，再提交依赖它的实现。
3. 使用 `feat/<issue-number>-<topic>`、`fix/<issue-number>-<topic>` 或 `docs/<topic>` 分支。
4. 提交 PR 时描述具体行为、验证结果和仍有的限制，并关联对应 Issue。

建议按 Web / 协作与 Runner / 执行两条链路分工。共享协议变更需要同步到另一条链路。

## 设计决策

设计决策放入 `docs/decisions/`。每份说明问题与约束、选择、考虑过的方案、失败与恢复行为、验证方式。

优先记录以下主题：

- 协作更新的持久化确认边界和检查点压缩。
- 文件与运行目录的 revision、外部修改冲突和单写者约束。
- 工作区状态机、Runner 幂等命令与资源归属。
- HTTP、协作、终端和预览的权限边界。

## 代码和数据约定

- 代码标识符使用英文；用户文档可使用中文，错误码和协议字段保持稳定。
- 依赖版本和启动命令随对应模块落地；只记录实际验证过的命令。
- 数据结构变更携带迁移或兼容说明；数据库迁移保留在仓库中。
- 时间戳使用 UTC，ID 不依赖用户可修改的文件名。
- 配置示例使用占位值；凭据、会话、OAuth token 和工作区源文件内容不写入公开日志。
- 运行目录和生成文件保持独立，避免构建产物进入 Git。

## 验证

验证应覆盖变更承诺，而不是只重述实现：

- 协作逻辑验证两个独立客户端、并发编辑和重连。
- 持久化逻辑验证数据库失败和确认后的进程重启。
- Runner 逻辑验证命令重放、状态恢复和遗留资源回收。
- 权限逻辑分别验证 HTTP、协作 WebSocket、终端和预览。
- 文档变更检查相对链接与描述一致性即可。

在仓库根目录运行以下检查。`npm run test:local` 会创建临时 PostgreSQL。浏览器检查的环境要求见[三人协作验收](docs/demo-test.md)。

```sh
npm run format:check
npm run typecheck
npm run build
npm run test:local
npm run test:demo
npm run build:playground
npm run test:playground
go -C services/runner vet ./...
go -C services/runner test ./...
```

按[开发指南](docs/getting-started.md#本地启动)启动服务后运行 `npm run test:health`。该测试默认要求 PostgreSQL 和 Runner 都可用。模拟数据库断开时设置 `EXPECT_DATABASE=0`，模拟 Runner 断开时设置 `EXPECT_RUNNER=0`，再运行 `npm run test:health`。CI 也会验证数据库断开及两个依赖同时断开的情况。

测试协作服务时，将 `TEST_DATABASE_URL` 指向专用 PostgreSQL 测试库，再运行 `npm run test:collab`。测试会初始化表，创建独立工作区并自行启动和重启 API。

## PR 完成标准

变更解决对应 Issue 的验收项；实际执行的检查有记录；接口、配置或用户行为变化已同步文档。尚未实现的能力以计划描述，避免标成已完成。
