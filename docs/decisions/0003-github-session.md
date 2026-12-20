# 0003 · GitHub 登录与会话

HTTP 与协作 WebSocket 共用 PostgreSQL 中的会话。登录成功表示用户在登录时属于允许的 GitHub 组织。访问具体工作区仍需该工作区的成员记录。

| 浏览器请求 | 结果 |
| --- | --- |
| `GET /api/v1/auth/github` | 设置临时 cookie 并跳转到 GitHub 授权页 |
| `GET /api/v1/auth/github/callback` | 核对发起登录的浏览器，向 GitHub 换取令牌并验证组织成员身份，成功后跳回 `APP_ORIGIN` 首页 |
| `GET /api/v1/auth/session` | 返回 `{"user":{"login":"用户名"}}` 或 `{"user":null}`。未启用登录时返回 503 |
| `POST /api/v1/auth/logout` | 要求浏览器的 `Origin` 等于 `APP_ORIGIN`。撤销当前会话并清除 cookie 后返回 204 |

每次登录生成独立的 state、浏览器 cookie 和 PKCE verifier。登录尝试在 10 分钟内有效，数据库原子消费匹配的 state 和 cookie 后才允许兑换授权码。回调地址与最终跳转地址都取自配置。拒绝授权或遇到上游故障时，用户可以重新发起登录。

浏览器直接打开 GitHub 登录入口或回调时，失败后需要回到可操作的页面。请求接受 HTML 时，服务端用 303 跳转到站内 `/welcome`，仅传递预定义的 `loginError` 值（`CANCELLED`、`INVALID_STATE`、`FORBIDDEN`、`ORG_ACCESS` 或 `UNAVAILABLE`）。页面显示对应提示，移除错误参数，并在同一标签页恢复登录前的工作区和文件路径。回跳只接受同源工作区地址。API 客户端仍可用原有 HTTP 状态码和 JSON 错误体判断失败。测试覆盖取消、过期、组织拒绝和上游故障，并核对跳转地址只包含错误类别。

GitHub 的个人授权和组织的应用准入分别生效。查询组织成员身份返回 403 时，网页用 `ORG_ACCESS` 提示用户检查组织访问权限，JSON 客户端得到 403 和 `FORBIDDEN`。带有 `Retry-After` 或 `X-RateLimit-Remaining: 0` 的 403、429 和上游故障仍提示稍后重试。未加入组织或邀请尚未接受时，仍按成员身份未确认处理。所有失败路径均不签发新会话。服务端诊断只使用固定的阶段名、错误类别和 HTTP 状态码，不记录 GitHub 响应正文和登录凭据。

服务端通过 GitHub 的数字 ID 关联本地用户，改名后仍能访问原有工作区。GitHub 访问令牌仅用于此次成员和身份查询。浏览器持有随机的 WeForge 会话 cookie，数据库保存摘要，便于退出时立即撤销。相比自包含令牌，这种方式可以直接复用协作服务的撤权检查。会话固定 8 小时有效，组织成员变更在下次登录时核验，工作区成员权限则在每次协作授权时读取。HTTPS 下 cookie 带有 Secure，所有环境均使用 HttpOnly 和 SameSite=Lax。

对专用 PostgreSQL 运行 `npm run test:collab`，以模拟的 GitHub 响应验证登录和拒绝流程、会话撤销及工作区访问。真实账号的浏览器验证需要在本地配置 OAuth App，步骤见[GitHub 登录](../getting-started.md#github-登录)。
