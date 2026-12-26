# 第一次使用 WeForge

## 单文件网页

打开[主分支构建列表](https://github.com/weteam-dev/weforge/actions/workflows/ci.yml?query=branch%3Amain+is%3Asuccess)，选择最新成功的一次，在 Artifacts 下载 WeForge。GitHub 要求登录后才可下载构建产物。解压后双击 `WeForge.html` 即可体验两个编辑器、个人撤销与模拟断线。关闭示例会清空两边的输入。

如果想从源码生成，在安装依赖后运行 `npm run build:playground`，打开 `dist/playground/WeForge.html`。执行 `npm run test:playground` 可用浏览器离线复核。

## 先试试编辑器

安装 Node.js 24 和 npm 11，在仓库根目录执行 `npm ci`。以下两种体验都不需要 GitHub 账号。

- `npm run demo` 会编译网页并启动独立的临时 PostgreSQL。打开 [体验登录页](http://127.0.0.1:5188/login)，在普通窗口和隐私窗口分别选择 Mia 和 Leo。两人都能编辑同一项目。Sam 只能阅读。体验服务只监听本机，关闭进程会清空体验数据，不连接团队数据库和 Runner。请用普通用户运行，端口被占用时可设置 `DEMO_PORT`。
- `npm run dev:web` 只启动网页。在首页选择「体验双人编辑」，在左右两个编辑器中输入、撤销、模拟断网和恢复连接。关闭弹窗后示例重置。

## 本地启动

开发完整服务还需要 Go 1.25、Docker Engine 和 Docker Compose v2。Windows 可以用 Docker Desktop 的 Linux 容器模式运行数据库。实际执行项目需要在 Linux 上运行独立的 [Runner](decisions/0005-runner.md)。

```sh
npm ci
npm run dev
```

启动脚本首次从示例生成 `infra/dev/.env`，启动 PostgreSQL、Runner、API 和网页。示例密码仅供本机开发。已有 PostgreSQL 时，先将 `DATABASE_URL` 指向开发数据库，再执行 `npm run dev -- --external-db`。如果修改 `POSTGRES_PORT` 或 `RUNNER_PORT`，同时更新相应 URL。

打开 [首页](http://127.0.0.1:5173) 或 [服务状态](http://127.0.0.1:5173/status)。API 的两个探针是 `/api/healthz` 和 `/api/readyz`。首次就绪检查、登录或协作连接会安装数据库表。按 Ctrl+C 停止前台服务，数据库和已保存的项目仍会保留。

## GitHub 登录

1. 在 [GitHub 开发者设置](https://github.com/settings/developers) 创建 OAuth App。Homepage URL 填 `http://127.0.0.1:5173`，Redirect URI（回调地址）填 `http://127.0.0.1:5173/api/v1/auth/github/callback`。使用精确地址，无需启用通配符或 Device Flow。
2. 在本机 `infra/dev/.env` 填入 `GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`。将 `GITHUB_ORGANIZATION` 设成团队的 GitHub 组织名，`APP_ORIGIN` 设成 `http://127.0.0.1:5173`。使用其他端口时同步调整两个 GitHub 地址。不要提交密钥。
3. 重启开发服务，打开 [登录页](http://127.0.0.1:5173/login)，选择「使用 GitHub 登录」。首次使用需要授权读取组织成员身份。如果组织限制第三方应用，组织所有者还需要单独批准这个 OAuth App。

如果个人授权成功后仍提示组织成员查询被拒绝，请打开 GitHub 的[已授权 OAuth 应用](https://github.com/settings/applications)，选择 WeForge，查看 **Organization access**。目标组织显示 **Restricted** 时，组织所有者可核对权限后点 **Grant**。普通成员可以申请批准。保留组织对其他应用的访问限制。授权生效后回到 WeForge，再点一次「使用 GitHub 登录」。

登录时检查成员资格。会话有效期为 8 小时，退出立即撤销当前会话。由邀请链接进入时会返回原工作区和选中的文件。详见[登录与会话](decisions/0003-github-session.md)。

## 和队友一起写

1. 两人先分别登录一次。第一位成员创建工作区，可选择空白项目或 Node.js 示例。
2. 在「分享工作区」里添加队友的 GitHub 用户名，选择「可编辑」并保存，再把工作区链接发给对方。所有者随时可以改成只读或移除成员。
3. 在同一文件分别输入文字，试试只撤销自己的修改。看到「已保存」后刷新页面，核对内容。
4. 点击其他文件打开标签。切换时保留各自的光标、撤销记录和协作连接。队友只能看到你在当前文件中的光标和选区。在同一浏览器标签页刷新时，工作区会按原顺序重新打开仍可访问的文件。点击标签上的 × 关闭已保存的文件。橙色圆点表示该文件还有修改等待服务器确认，所有标签都保存后才能下载项目、启动环境或同步文件。
5. 断网后可继续编辑已经加载过的文件。等状态栏显示「草稿已存本机」后，即使离开页面，联网后用原账号、原浏览器和同一站点重新打开工作区，仍有编辑权限的草稿文件会自动打开、合并并重试。看到「已保存」才表示服务器已经收到并保存修改。

本机草稿存放在 IndexedDB，退出账号后仍保留。隐私窗口关闭、清除站点数据或浏览器回收空间可能使它们丢失。共用设备请先等到「已保存」。本机写入失败时请保留页面，必要时复制文字另存。文件已删除或权限被撤销时不会自动重发。提交被拒绝时，先复制需要保留的文字，再点「放弃本机草稿」并确认，最后关闭并重新打开文件。体验服务重启后原工作区失效。

文件操作会通知其他在线编辑器刷新列表。移动文件后，原有分享链接仍然可用。工作区列表可以按名称搜索或按权限筛选。

在文件栏输入部分路径即可筛选，大小写和重音字符的组合方式不影响匹配。当前文件被筛选隐藏时仍可编辑。按 Esc 或点清除按钮返回完整目录。

## 下载项目

在工作区点击「下载项目」保存一份 ZIP。所有者、编辑者和只读成员都能导出已经写入数据库的文本文件。每次最多 1024 个文件、正文共 16 MiB。目录和文件名区分大小写。解压到 Windows 前请确认名称兼容。未确认的输入、只存在于终端的文件、编辑历史和成员信息不会放进 ZIP。体验服务关闭前先下载需要的文件。

## 运行项目

此功能需要在同一台受信任的 Linux 主机运行 API、Go Runner 和支持 API v1.45 的 Docker Engine。网页入口为 `http://127.0.0.1:5173`。本地体验版和单文件网页只有编辑功能。

1. 先完成上方 GitHub 登录配置。执行 `docker pull node:24-alpine`，确认 Runner 账号能访问 `/var/run/docker.sock`。在 `infra/dev/.env` 设置随机的 `RUNNER_TOKEN`，启动脚本会把同一个值交给 API 和 Runner。可在本机用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 生成，切勿复制到公开日志或前端变量。设置 `RUNNER_URL=http://127.0.0.1:3002`、`PREVIEW_PORT=5189`，然后重启 `npm run dev`。
2. 新建工作区时选择「Node.js 示例」。打开 `server.mjs`，和队友一起改一句问候语。确认编辑器显示「已保存」或初次打开时的「已同步」。
3. 点「启动环境」和「打开终端」。在终端执行 `node server.mjs`。等终端出现「预览已就绪」后，点「打开预览」。浏览器需要支持 `*.localhost` 并允许本站打开新标签页。只读成员也能打开已经运行的预览。
4. 收起终端可以继续编辑。再改代码时，等到已保存，点「同步文件」，用 Ctrl+C 中断旧进程，再执行 `node server.mjs`。运行目录里的单方改动会导入编辑器。两边同时修改时，确认后保留终端副本。详见[同步规则](decisions/0006-runtime-sync.md)。
5. 完成后点「停止环境」回收该工作区的进程和网络。运行卷和已保存内容保留。先停止工作区，再用 Ctrl+C 退出本地开发服务。

## 故障与恢复

| 现象 | 处理 |
| --- | --- |
| 显示未保存或断线 | 保留标签页，在服务状态页检查 API 和 PostgreSQL。恢复后等待保存确认。撤销访问或单次修改过大时，复制未保存内容另存 |
| 启动失败或容器退出 | 检查 Runner、镜像、Docker 和主机容量。出现内存超限时减少占用后重新启动 |
| 预览提示失效 | 回到工作区重新打开预览。票据一次有效，预览会话 5 分钟后过期。若提示端口未监听，检查终端进程和 `0.0.0.0:3000` |
| 两端都改过同名文件 | 先确认保留两份，核对根目录的 `external-…` 文件。若原路径和移动目标同时在终端变化，先在终端另存目标文件 |

排查运行故障时，可以用响应头 `X-Request-Id` 对照 API 和 Runner 的操作日志，核对请求与耗时。需要分析协作延迟时，在 `infra/dev/.env` 设置 `WEFORGE_TIMINGS=1` 并重启服务。API 记录快照和保存确认的毫秒耗时、工作区 ID、文件 ID 与请求 ID，保存请求 ID 对应更新的 `updateId`。这些日志不包含源码或登录凭据。完成后可恢复为 `0`。

日常备份可先让成员保存并暂停编辑，完成一次文件同步后停止所有运行环境。用 PostgreSQL 的 `pg_dump` 备份开发数据库，同时保存 Runner 数据目录（含 `owner` 和每个工作区的清单）以及对应的 Docker 命名卷。默认数据目录是 Go 用户配置目录下的 `weforge/runner`，也可以通过 `RUNNER_DATA_DIR` 指定。数据库和备份中含有会话信息与源代码，应限制访问。ZIP 适合带走源码，无法恢复协作历史。

恢复时在停机状态下还原同一时间点的数据库、Runner 目录和卷，再启动服务。检查就绪探针，重新登录，核对文档和冲突副本，重新启动项目进程。停止开发数据库可以执行 `docker compose --env-file infra/dev/.env -f infra/dev/compose.yaml stop postgres`，该命令保留数据卷。

[三人浏览器验收](demo-test.md) · [真实容器验收](runtime-test.md) · [保存与恢复](decisions/0002-collaboration-storage.md)
