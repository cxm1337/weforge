# WeForge

在浏览器里和队友写同一份代码。你能看到对方的光标，撤销自己的修改，断线重连后接着写。

[本地体验](#本地启动) · [GitHub 登录](docs/getting-started.md#github-登录) · [开发指南](docs/getting-started.md) · [参与贡献](CONTRIBUTING.md)

![WeForge 首页，Mia 和 Leo 正在一起编辑 TypeScript](docs/images/welcome.png)

## 本地启动

安装 Node.js 24 和 npm 11，在仓库根目录运行

```sh
npm ci
npm run demo
```

打开 [体验登录页](http://127.0.0.1:5188/login)，选 **Mia**。再用隐私窗口登录 **Leo**，一起打开「一起写代码」里的 `server.mjs`。改一行问候语，看它在另一个窗口出现。想试试只读权限，可以换成 **Sam**。

体验版使用临时数据库，按 Ctrl+C 退出后清空。要保存项目、邀请团队成员，请[配置本地服务](docs/getting-started.md)，然后[用 GitHub 登录](http://127.0.0.1:5173/login)。

[架构](docs/architecture.md) · [开发进度](docs/roadmap.md) · [浏览器验收](docs/demo-test.md)
