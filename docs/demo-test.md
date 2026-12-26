# 用三个浏览器身份验收协作编辑

在仓库根目录使用 Node.js 24 和 npm 11。测试使用生产构建、独立的本地体验服务和临时 PostgreSQL，不需要配置 GitHub OAuth 或启动 Docker。请使用可运行 PostgreSQL 的普通用户。

## 运行

已经安装 Microsoft Edge 的 Windows 电脑可以直接运行以下命令。

```sh
npm ci
npm run build
npm run test:demo
```

GitHub Actions 使用 Ubuntu 预装的 Chrome，环境变量为 `WEFORGE_BROWSER_CHANNEL=chrome`。其他没有浏览器的环境可以运行 `npx playwright-core install chromium`。脚本优先使用 Playwright 的 Chromium，Windows 上未安装它时会使用本机 Edge。

修改前端后重新执行 `npm run build`。测试从 `apps/web/dist` 加载页面，自行启动 [demo.mjs](../scripts/demo.mjs)，等待该子进程报告就绪。默认使用 `http://127.0.0.1:5196`，无需另开体验服务。端口占用时，可在运行测试前把环境变量 `DEMO_PORT` 设为空闲端口。

## 验收过程

[浏览器测试](../scripts/demo-browser.test.mjs) 为 Mia、Leo 和 Sam 分别创建独立的浏览器上下文。三人使用本地身份登录，连接同一工作区。Leo 和 Sam 的浏览器上下文会禁用 `AbortSignal.any` 和 `AbortSignal.timeout`，用于验证缺少这两个接口时的登录、重连、下载和退出。

1. Sam 在 375 像素宽的页面刷新服务状态，检查本地时间更新且页面没有横向溢出。测试暂停一次请求，等 5 秒超时后检查「无法连接 API」，再模拟切回标签页，确认自动重检恢复「本地体验就绪」。体验服务没有启用 Runner。
2. Mia 先在工作区列表搜索、清除筛选并按权限查找，再在「一起写代码」中创建 `src/shared.txt`，Leo 和 Sam 打开同一文件链接。Mia、Leo 互相看到在线状态，Leo 能看见 Mia 的光标。Mia 切换到 README 时，Leo 看到的光标消失，切回后重新出现。
3. Mia 输入 `Mia`，Leo 追加 `Leo`。Mia 撤销后，三人都应看到 `Leo`。Sam 只能阅读，服务端也会拒绝其创建文件的请求。
4. Leo 断网后追加 `local`，页面显示未保存。筛选隐藏当前文件时，应显示文件名和匹配数量。清除筛选后，焦点回到搜索框，离线草稿仍在。Mia 在同一位置追加 `cloud`，筛选文件并将其移动到 `docs/joint.txt`。文件链接和 Mia 的编辑器实例保持不变。
5. Leo 联网并收到保存确认后，三人的文字应完全一致。两段并发输入的顺序由 Yjs 决定，任一段都不能丢失或重复。Leo 可切换到已打开的 README，再用浏览器后退回到原文件。未确认标签不能关闭，后台仍有草稿时禁止下载。在线的 Sam 和重连后的 Leo 会自动看到新路径。Sam 下载 ZIP 并核对合并后的内容。Leo 刷新后仍能看到相同内容与新路径，两个标签的排列顺序和当前文件都保持不变。
6. Leo 在两个文件中离线输入，等待本机保存后离开页面。Mia 继续编辑。同一浏览器切到 Mia 时看不到 Leo 的草稿。换回 Leo 后两个文件自动恢复，核对并发文字只合并一次、关闭标签后回到相邻文件、收到确认后本机更新清空。
7. Mia 移除 Sam，再追加一段文字。Leo 能收到更新，Sam 的旧连接被阻止，刷新后也不能进入工作区。Leo 建立一个重音符号分开编码的 `café.txt`，Mia 用大写 `CAFÉ` 搜索。Leo 保存并删除文件后，Mia 的筛选结果也随之更新。Leo 离线编辑后被降为只读，重连后能复制草稿，放弃草稿后刷新只能看到服务器内容。Leo 退出后须重新登录，Mia 仍可查看文件。禁用 IndexedDB，检查离线写入失败提示和恢复联网后的服务器保存。

## 文件版本验收

第二个用例使用独立体验环境。Mia 为同一文件保存两次命名版本，Sam 在 375 像素宽的页面查看差异，确认没有保存或还原操作。Mia 比较两个历史版本，再切回当前内容。Leo 继续修改后，Mia 必须刷新历史才能还原。三人都应看到初稿，随后 Leo 从还原前备份恢复最新修改，三人再次核对内容，Mia 刷新后仍能看到该结果。

测试通过时 Node 输出 `pass 2`。结束时脚本关闭浏览器，通知独立体验进程清理临时数据库并等待它退出。本次验收覆盖浏览器刷新和重连，无法替代服务重启恢复测试或真实 GitHub 登录、终端和端口预览测试。
