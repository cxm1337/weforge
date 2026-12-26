# WeForge

在浏览器里和队友一起写代码。在多个文件标签间切换，看见彼此的光标，撤销自己的修改。断线时自动保存[本机草稿](docs/getting-started.md#和队友一起写)，联网后自动合并。打开[版本历史](docs/getting-started.md#版本历史)可以比较改动、还原文件。保存后，可以在工作区终端运行 Node.js 项目，打开网页看效果。

[下载双人编辑体验](https://github.com/weteam-dev/weforge/actions/workflows/ci.yml?query=branch%3Amain+is%3Asuccess) · [本地启动](#本地启动) · [GitHub 登录](docs/getting-started.md#github-登录) · [运行项目](docs/getting-started.md#运行项目)

[![WeForge 首页，Mia 和 Leo 正在一起编辑 TypeScript](docs/images/welcome.png)](docs/getting-started.md)

想先试一下？登录 GitHub，打开上方下载链接，进入最新一次成功构建。在 **Artifacts** 下载 **WeForge**，解压后双击 `WeForge.html`。两边的编辑器都在同一页里，断网也能用。

## 本地启动

安装 Node.js 24 和 npm 11，在仓库根目录运行

```sh
npm ci
npm run demo
```

打开[体验登录页](http://127.0.0.1:5188/login)，选 **Mia**。再用隐私窗口登录 **Leo**，一起打开「一起写代码」里的 `server.mjs`。改一句问候语，看看另一个窗口。切换为 **Sam** 可以试试只读权限。

体验数据随服务关闭而清空。想保留代码，先点「下载项目」。团队使用请[配置服务](docs/getting-started.md#本地启动)，再[用 GitHub 登录](http://127.0.0.1:5173/login)。

[架构](docs/architecture.md) · [开发进度](docs/roadmap.md) · [参与贡献](CONTRIBUTING.md)
