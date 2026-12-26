# WeForge 的运行方式

首版让受信任的团队成员在单台 Linux 主机上协作。一个 Node.js 进程提供 API、协作和独立的预览监听端口，一个 Go Runner 管理 Docker。开发入口默认只监听本机。团队登录需要配置 GitHub OAuth。离线网页与本地体验使用单独的入口。

```mermaid
flowchart LR
    Web["浏览器 · Monaco / Yjs / xterm.js"] -->|"同源 HTTP 和 WebSocket"| API["API 和协作服务"]
    API --> DB[("PostgreSQL")]
    API -->|"内部命令与终端流"| Runner["Go Runner"]
    Runner --> Docker["Docker Engine"]
    Docker --> Project["工作区容器和命名卷"]
    Web -->|"短期票据"| Preview["独立站点预览网关"]
    Preview -->|"核对权限和登记端口"| API
    Preview -->|"项目 HTTP 或 WebSocket"| Project
```

## 入口与权限

- [团队登录](decisions/0003-github-session.md)通过 GitHub 检查组织成员资格。平台签发自己的会话，具体工作区按成员关系授权。退出或撤权后，原来的会话或成员资格失效。
- [协议和角色表](decisions/0001-m0-contract.md)列出所有者、编辑者和只读成员的权限。工作区链接只负责定位共享内容，打开链接时仍要核验身份。
- 离线网页只运行内存里的两份 Yjs 文档。本地体验另起临时 PostgreSQL 和三个本地身份，不使用团队登录配置。两种入口都无法运行容器。

## 从一次编辑到一次预览

1. [文件树](decisions/0004-file-tree.md)用稳定 ID 定位文档。路径和内容分别计数，重命名后编辑器和链接继续指向原文件。已删除文件保留墓碑。
2. Monaco 绑定 Yjs 文档。服务器在 PostgreSQL 提交更新、版本和去重凭据后才发[保存确认](decisions/0002-collaboration-storage.md)。各文件标签独立同步。[本机草稿](decisions/0009-editor-drafts.md)按用户和文件保存待确认更新，联网并核对权限后恢复。成员光标和选区只在在线连接之间传播。
3. 「下载项目」读取同一个数据库快照中的全部活动文档。「启动环境」与「同步文件」把已经确认的文本交给 [Runner](decisions/0005-runner.md)。若编辑器和终端同时改了一个文件，按[同步规则](decisions/0006-runtime-sync.md)保留两份内容。
4. [终端](decisions/0008-terminal.md)使用工作区独享卷和网络。每个终端有自己的容器。收起面板保留进程，关闭连接或停止工作区后回收进程。
5. [预览网关](decisions/0007-preview.md)只代理 Runner 登记的端口。项目使用单独的站点和短时预览会话，无法收到平台的登录 Cookie。

## 部署边界

运行容器使用普通用户，有 CPU、内存和进程限制。当前桥接网络允许出站流量，工作卷没有总容量配额。请在专门的受信任开发主机上使用。面向公网开放执行服务还需要独立的 HTTPS 预览域、网络和存储策略、资源监控以及多租户隔离。

服务启动、备份和恢复见[使用指南](getting-started.md)。测试入口见[开发进度](roadmap.md)。
