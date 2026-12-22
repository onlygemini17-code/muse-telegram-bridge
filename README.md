<p align="center">
  <img src="docs/cover.svg" alt="Muse Relay · Telegram × Cloudflare Workers" width="100%">
</p>

<p align="center"><strong>在 Telegram 里使用和管理多个 Muse。</strong><br>
私聊自动压缩上下文，群聊支持多助手讨论和智能群管。</p>

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/aozorae/muse-telegram-bridge"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare" height="36"></a>
</p>

<p align="center">
  <a href="docs/deployment.md">部署与维护</a>　·　<a href="docs/guide.md">使用指南</a>　·　<a href="Muse接入说明.md">Muse 接入协议</a>　·　<a href="LICENSE">MIT License</a>
</p>

## 核心功能

| 功能 | 工作方式 |
| --- | --- |
| 私聊自动压缩 | 每满 12 轮问答自动生成摘要。第 13 轮追问时，Muse 会同时收到摘要和最近 2 轮原文。 |
| D1 上下文存储 | 私聊问答加密存入 Cloudflare D1，按 Muse、用户和话题隔离。追问时自动加载近 24 小时内的上下文。 |
| 智能群管 | 按群指定值班 Muse，分别授权删消息、禁言或封禁，默认关闭。绑定全局账号后，也可以直接回复目标消息发出管理指令。 |
| 多助手讨论 | 每个群可选择点名回复、自由接话或 2 至 6 轮自动讨论。参与讨论的 Muse 可以看到同群、同话题下其他助手近 6 小时内的回复，最多 8 条。 |
| 多机器人分流 | 在中文面板里管理多个 Telegram Bot。同一个 Bot 可按用户白名单将消息分给不同的 Muse，每个 Muse 独立配置密钥和提示词。 |

![管理面板示例，私人助手与用户反馈共用一个机器人，设计讨论使用另一个机器人](docs/panel.png)

## 从部署到第一条回复

准备一个 Cloudflare 账号、一个 GitHub 账号、一个 [BotFather](https://t.me/BotFather) 创建的机器人，以及能运行托管钩子并安全调用 HTTP 接口的 Muse。Relay 负责接收、分流和回传消息，回答由你接入的 Muse 生成。

1. **[打开 Cloudflare 部署向导](https://deploy.workers.cloudflare.com/?url=https://github.com/aozorae/muse-telegram-bridge)**。选择新的 Worker 和空 D1 数据库，保留绑定名 `DB` 和部署命令 `npm run deploy`。部署会自动创建数据表。
2. **设置两个 Secret**。用密码管理器分别生成至少 16 个字符的 `ADMIN_PASSWORD`（面板登录密码）和至少 32 个字符的 `BRIDGE_KEY`（加密密钥，建议用 `openssl rand -hex 32` 生成）。请单独备份后者，换掉它会使已保存的凭据无法解密。
3. **连接 Telegram**。打开部署完成后的 HTTPS 地址，登录后在「Telegram 机器人」中粘贴 Bot Token。面板会为你设置 Webhook。
4. **新建 Muse**。选择机器人，在「访问与附件」中填入自己的 Telegram 数字用户 ID，先保持私聊仅限白名单、群聊关闭。新建 Muse 默认开启无密钥检测。创建后复制「接入说明」给 Muse，单独将该助手的接入密钥录入安全凭据管理。
5. **验证回复**。核对 Muse 返回的 5 秒快速钩子和 5 分钟后台补查状态，用白名单账号向机器人发一条私聊。若消息一直排队，检查「运行与密钥」中的最近轮询和 [常见问题](docs/deployment.md#常见问题)。

> [!IMPORTANT]
> 同一个 Bot 只有一个 Webhook。试用请新建测试机器人，绑定已有机器人会替换它当前的接收地址。公开客服请使用没有私人文件和账号操作权限的 Muse。

## 消息怎么走

```mermaid
sequenceDiagram
    participant T as Telegram
    participant R as Muse Relay
    participant D as D1
    participant M as Muse
    T->>R: Webhook 投递消息
    R->>D: 选择助手、去重并入队
    M->>R: 使用独立凭据领取任务
    R->>D: 限时锁定该任务
    R-->>M: 正文、角色与会话标识
    M->>R: 回传进度或最终结果
    R-->>T: 在原聊天和话题中回复
```

任务完成后清空队列中的输入载荷和文件标识。私聊会加密保留近期问答，每 12 轮生成一份摘要，超过 24 小时的内容不再返回。公开服务前请告知用户。详见 [私聊上下文](docs/guide.md#私聊上下文) 和 [群聊数据保留说明](docs/guide.md#群聊设置)。

## 本地开发

使用 Node.js 24，在项目根目录运行以下命令。先把 [`.dev.vars.example`](.dev.vars.example) 复制为 `.dev.vars` 并填入两项本地测试值。

```sh
npm ci
npm test
npm run dev
```

本地开发会自动迁移本地 D1。测试使用内存 SQLite 和模拟 Telegram，不需要真实 Token。代码按 [MIT 许可](LICENSE) 发布，欢迎提交问题和改进。

## 友情链接

[LINUX DO](https://linux.do/)
