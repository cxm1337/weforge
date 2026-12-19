# 0005 · 单机工作区、终端和运行副本

## 部署范围

首版将 API 和一个 Go Runner 放在同一台 Linux 主机，供受信任的组织成员协作。Runner 只监听 `127.0.0.1`，通过 `/var/run/docker.sock` 访问 Docker Engine 的 `v1.45` 接口。宿主机访问 Docker 的权限很大，请使用专门的运行主机，避免把这个环境开放给不受信任的租户。

先在该主机执行 `docker pull node:24-alpine`。为 API 和 Runner 设置相同的随机 `RUNNER_TOKEN`，不要写入仓库、前端变量或项目镜像。可用 `RUNNER_DATA_DIR` 指定独立、持久、仅 Runner 账号可读写的目录。默认位置为 Go 用户配置目录下的 `weforge/runner`。同一目录只运行一个实例。

未设置令牌时，健康检查仍可用于单独开发编辑器，运行接口返回 503。启用运行后，`/readyz` 还要求本机 Docker 可用且能找到指定镜像。`/healthz` 只检查进程本身。

## 为什么单独运行终端

每个工作区都有一个独立的 Docker 桥接网络、一个命名卷和一个维持网络与端口映射的容器。每个终端使用独立的临时容器，挂载同一工作卷到 `/workspace` 并共享该工作区的网络命名空间。关闭连接时移除整个终端容器，使终端启动的后台进程一起结束。只关闭一个附加到常驻容器的 shell 流，无法保证其派生进程全部退出。

在终端运行 `node server.mjs` 后保留此终端。应用应监听 `0.0.0.0:3000`。更改代码并保存后重新同步，按 Ctrl+C 停止旧进程，再次执行启动命令。Runner 只把容器内的 `3000/tcp` 发布到宿主 `127.0.0.1` 的动态端口。端口号只供已授权的 API 网关使用，工作区启动成功不保证项目服务已经开始监听。

所有容器固定使用 `node:24-alpine` 和 UID/GID 1000，根文件系统只读，禁用提权并移除全部 Linux capabilities。仅挂载所属命名卷，`/tmp` 使用 64 MiB 的临时文件系统。每个容器限制为 1 核 CPU、512 MiB 内存、128 个进程、1024 个文件描述符和单文件 64 MiB。每个工作区最多同时打开 4 个终端。桥接网络允许出站流量，命名卷没有平台级总容量配额。部署时另外配置网络策略、存储配额及告警。

## 内部请求

API 先按当前会话和工作区成员身份授权，再用 `Authorization: Bearer <RUNNER_TOKEN>` 访问下表。不要转发浏览器 cookie 或 Origin。所有资源名由 Runner 根据工作区 UUID 得出，不接受自定义 Docker 参数、镜像、容器 ID、主机路径或目标端口。

| 路径 | 行为 |
| --- | --- |
| `GET /v1/workspaces/{id}` | 返回 `state`，可能包含 `reason` 或已核验的 `previewPort` |
| `POST /v1/workspaces/{id}` | 按工作区串行执行 `start` 或 `stop`，成功时返回状态 |
| `GET /v1/workspaces/{id}/changes` | 返回 `{files:[…]}`，列出与上一份已应用清单不同的受管文件，停机后仍能查询 |
| `GET /v1/workspaces/{id}/terminal` | 升级为 WebSocket，只有运行中的工作区可以创建终端 |

每次操作携带 `action`、固定为 1 的 `generation`、按工作区递增的正整数 `operationSequence`、UUID 格式的 `idempotencyKey` 和 `requestId`。Runner 在调用 Docker 前原子保存最新序号及请求摘要。网络重试沿用序号、幂等键与相同快照，可更换请求 ID。已成功的最新操作重试只读取实际状态，较旧操作、同序号的不同内容、过期文件 revision 均返回 409。实际状态来自 Docker 检查结果，过渡时显示 `starting` 或 `stopping`。容器退出或内存超限时返回 `failed` 和原因，重新启动时提交新序号。

终端接受 `{"type":"input","data":"…"}` 和 `{"type":"resize","cols":80,"rows":24}`。返回 `{"type":"output","data":"…"}` 及 `{"type":"exit","code":0}`。单条输入消息上限 64 KiB，单次累计输出上限 16 MiB，单次 WebSocket 写入超时 5 秒。持续 30 分钟无输入或达到一小时会话上限时断开。API 撤销权限时应关闭对应连接。重新连接会打开新 shell。

## 同步与冲突

`start` 包含完整的 `files` 数组，每项为 `{id,name,revision,content}`，其中 revision 是十进制字符串，路径规则见[文件树约定](0004-file-tree.md)。一份快照最多 256 个 UTF-8 文件，正文合计最多 4 MiB。空数组代表明确的空快照。`stop` 保留卷和版本清单。

Runner 短暂冻结工作区终端，在无网络的临时容器里检查卷。固定脚本通过 stdin 读取快照，逐级拒绝符号链接和特殊文件，核对清单、目标版本与现有字节。发现冲突时不写任何文件。内容一致时跳过写入，否则先在卷内写好临时文件，再逐文件原子替换。重命名和删除仅处理清单中的旧路径。未知文件保留，运行目录中新建的文件不会自动加入协作文档。

冲突返回 HTTP 409 和 `{code:"CONFLICT",files:[…]}`。每条包含文件 ID、路径、基线 revision、外部文本。删除时附 `deleted:true`，与新路径同名的未追踪文件附 `untracked:true` 且 revision 为 `"0"`。API 对照当前协作版本，先完成导入或保留副本，再提交新的完整操作。允许覆盖时，在对应文件添加 `acceptDigest`，值为已核对的外部内容的 SHA-256 小写十六进制摘要，外部删除使用 `"deleted"`。如果协作端已经删除该文件，可用顶层 `accepted:[{id,acceptDigest}]`。外部内容再次变化时必须重新处理。

## 故障与验证

每次停止都会回收当前工作区的终端、运行容器和网络。Runner 在启动时和此后每 30 秒检查遗留的临时容器，仅清理带有本实例、工作区和用途标签的资源。恢复时同时保留 Runner 元数据目录、Docker 命名卷和 PostgreSQL。单文件替换具备原子性，多文件操作中断后可能仅完成部分替换。重试同一快照，遇到不一致时先检查冲突内容。工作区进程不会在 Runner 或容器重启后自动续跑。

在 `services/runner` 目录执行 `go test ./...` 和 `go vet ./...`。安装 Node.js 24 后，Go 测试还会执行 `node --test workspace.test.cjs`。默认测试使用模拟的 Docker API，检查授权、重复操作、回收、冲突、终端与端口限制。在配置好 Docker 的 Linux 主机运行以下独立验收。

```sh
docker pull node:24-alpine
WE_FORGE_DOCKER_TEST=1 go test -count=1 -timeout 120s -run TestDockerWorkspace .
```

该用例创建带随机标识的工作区，在终端启动 Node 项目并访问已登记的端口，核对终端修改、停止后保留文件、冲突确认和重新启动，最后仅移除本次测试创建的资源。
