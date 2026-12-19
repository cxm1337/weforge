# 第一次使用 WeForge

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

1. 在 [GitHub 开发者设置](https://github.com/settings/developers) 创建 OAuth App。Homepage URL 填 `http://127.0.0.1:5173`，Authorization callback URL 填 `http://127.0.0.1:5173/api/v1/auth/github/callback`。
2. 在本机 `infra/dev/.env` 填入 `GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET`。将 `GITHUB_ORGANIZATION` 设成团队的 GitHub 组织名，`APP_ORIGIN` 设成 `http://127.0.0.1:5173`。使用其他端口时同步调整两个 GitHub 地址。不要提交密钥。
3. 重启开发服务，打开 [登录页](http://127.0.0.1:5173/login)，选择「使用 GitHub 登录」。首次使用需要授权读取组织成员身份。如果组织限制第三方应用，联系组织所有者批准这个 OAuth App。

登录时检查成员资格。会话有效期为 8 小时，退出立即撤销当前会话。由邀请链接进入时会返回原工作区和选中的文件。详见[登录与会话](decisions/0003-github-session.md)。

## 和队友一起写

1. 两人先分别登录一次。第一位成员创建工作区，可选择空白项目或 Node.js 示例。
2. 在「分享工作区」里添加队友的 GitHub 用户名，选择「可编辑」并保存，再把工作区链接发给对方。所有者随时可以改成只读或移除成员。
3. 在同一文件分别输入文字，试试只撤销自己的修改。看到「已保存」后刷新页面，核对内容。
4. 保留标签页，临时断网继续修改。恢复连接后检查两边是否一致，并等到「已保存」再关闭。未收到确认的修改只保留在当前页面。

想复现自动测试，可查看[三人浏览器验收](demo-test.md)和[保存与恢复](decisions/0002-collaboration-storage.md)。
