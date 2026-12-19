# 在 Linux 上验证工作区、终端和预览

[联调测试](../scripts/runtime-linux.test.mjs)会启动本地 API 和 [Go Runner](decisions/0005-runner.md)，通过 HTTP 和 WebSocket 操作一个真实的 Docker 工作区。它使用两个随机生成的测试账号和短期会话，不访问 GitHub，也不需要 OAuth 密钥。此测试覆盖登录后的操作，登录回调和页面交互需要单独验证。

## 运行

在专用 Linux 测试机上安装 Node.js 24、npm 11、Go 1.25 和 Docker。当前用户需要能通过 `/var/run/docker.sock` 访问同一台主机的 Docker Engine API v1.45。

先将 `TEST_DATABASE_URL` 指向可丢弃的 PostgreSQL 测试库。API 启动时会执行数据库迁移，请勿使用生产库。然后在仓库根目录执行以下命令。

```sh
set -eu
: "${TEST_DATABASE_URL:?请先指定测试库}"
export TEST_DATABASE_URL
npm ci
docker pull node:24-alpine
out=$(mktemp -d)
trap 'rm -f "$out/weforge-runner" && rmdir "$out"' EXIT
go -C services/runner build -o "$out/weforge-runner" .
WE_FORGE_RUNNER_BIN="$out/weforge-runner" node --test scripts/runtime-linux.test.mjs
```

不设置 `WE_FORGE_RUNNER_BIN` 时，Node 会把此用例标记为跳过。显式启用后，缺少测试库、Docker 或指定镜像都会使测试失败。

## 验收内容

1. 创建 Node.js 工作区。非成员无法查看运行状态，只读成员无法启动环境或连接终端。
2. 所有者通过终端修改 `README.md` 并运行 `node server.mjs`。只读成员能通过[预览网关](decisions/0007-preview.md)看到模板页面，同一张票据只能使用一次。
3. 同步终端的单方改动，核对协作文档。接着在协作编辑器协议和终端两端同时修改文件，确认冲突后检查编辑器原文和终端副本。
4. 停止工作区，验证旧预览无法访问。重启 API 和 Runner，重新读取两份文档，再启动项目和预览。

## 清理

每次运行使用随机回环端口、临时 Runner 目录和独立工作区。测试退出时回收该工作区的容器和网络，核对卷名及所属标签后删除测试卷，清理本次生成的数据库记录。测试库和预先拉取的镜像会保留。

如果测试进程被强制终止，退出清理可能不会运行。手动清理前，核对 Docker 资源的 `dev.weforge.workspace` 与本次工作区 ID，以及 `dev.weforge.runner` 与临时目录 `weforge-linux-test-*/owner` 中的实例标识，只处理两项都匹配的测试资源。
