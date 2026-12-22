# 部署与维护

[返回首页](../README.md) · [使用指南](guide.md) · [Muse 接入协议](../Muse接入说明.md)

## 首次部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/aozorae/muse-telegram-bridge)

1. 登录 Cloudflare 并连接 GitHub。选择仓库和 Worker 名称，确认没有与已有服务重名。
2. 在 D1 资源处创建空库，保留绑定名 `DB`。模板中的全零 UUID 仅为占位符，部署向导会将用户自己的资源信息写入生成的配置。无需在上游仓库填写账号 ID。
3. 在部署页填写下表中的两个 Secret。若向导没有提示，可在 Worker 的 **Settings → Variables and Secrets** 中按 Secret 类型补齐并部署。不要将值放进仓库、构建日志或聊天。
4. 确认部署命令为 `npm run deploy`。它会先按文件名依次应用 [迁移](../migrations)，成功后再发布 Worker 和静态面板。无需另行导入 SQL。
5. 使用最终的 HTTPS 地址打开面板。若打算使用自定义域名，请先绑定域名，再从该域名连接机器人并复制 Muse 接入说明。

| Secret | 设置方式 | 注意事项 |
| --- | --- | --- |
| `ADMIN_PASSWORD` | 密码管理器生成的至少 16 个字符高强度随机密码 | 面板登录使用。更换后已有会话失效 |
| `BRIDGE_KEY` | 单独运行 `openssl rand -hex 32`，或使用密码管理器生成 64 位随机字符串 | 保护 Bot Token、Webhook、任务载荷、群聊上下文和私聊历史；Muse 密钥只保存摘要。与数据库分开备份，升级时保持不变 |

首次使用不需要设置 `BOT_TOKEN`、`WEBHOOK_SECRET` 或 `MUSE_KEY`。这三个环境变量仅供早期单机器人实例兼容使用。新机器人和助手均通过面板配置。

## 命令行部署

若已通过按钮部署，请在自己生成的仓库中维护配置，跳过以下建库步骤。手动部署请从全新克隆开始，使用 Node.js 24。

```sh
npm ci
npm test
npx wrangler login
npx wrangler d1 create my-relay-db
```

将 [wrangler.jsonc](../wrangler.jsonc) 复制为 `wrangler.local.jsonc`。在副本中设置自己的 Worker 名称，把唯一一个 `DB` 绑定的 `database_name` 和 `database_id` 改为刚创建的数据库信息。如果 Wrangler 询问是否自动改写原文件，选择否。下面每条命令都使用该副本，避免把个人配置提交到上游。

```sh
npx wrangler d1 migrations apply DB --remote --config wrangler.local.jsonc
npx wrangler secret put BRIDGE_KEY --config wrangler.local.jsonc
npx wrangler secret put ADMIN_PASSWORD --config wrangler.local.jsonc
npx wrangler deploy --keep-vars --config wrangler.local.jsonc
```

在 Secret 命令的交互提示里输入值。若提示 Worker 尚不存在，确认是自己选择的新名称后创建。只有本机开发使用 `.dev.vars`，线上请单独配置。

## 更新与备份

- **按钮创建的实例** · 更新前备份 D1 和两项 Secret，合并上游修改时保留自己生成的 Worker 名称和 D1 绑定。Workers Builds 使用 `npm run deploy` 执行增量迁移和发布。
- **命令行实例** · 更新代码和依赖后，用上文带 `--config` 的迁移和部署命令发布。已设置的 Secret 无需重复填写。
- **早期手动执行 SQL 的实例** · 若没有相应的 `d1_migrations` 记录，不要对已有库直接应用完整迁移链。先在副本上核对现有表结构、历史迁移和备份，避免重复建表。原有项目可继续使用原部署方式。
- **更换域名** · 在新地址登录，重新绑定各个机器人，并更新每个 Muse 的连接器目标和钩子。旧地址生成的说明不会自动切换。

### 从首个开源版升级

保留自己的 Worker 名称、数据库绑定和 Secret。通过上述更新流程依次应用 `0007_owner.sql` 和 `0008_private_context.sql`，再发布新版 Worker。全局账号初始未绑定，已清空的旧消息不会回填。升级后新完成的私聊将按 [私聊上下文](guide.md#私聊上下文) 的规则加密保留，请提前告知用户。

如果使用独立配置文件，同步新版 [wrangler.jsonc](../wrangler.jsonc) 的 `triggers`。该定时器每 5 分钟清理过期私聊密文、群聊上下文、限流记录和其他过期记录。Telegram 后台补查由 Muse 调度，需要重新复制面板接入说明给各 Muse 才能配置，更新 Worker 不会修改已有钩子。

## 常见问题

**能登录但看不到任何机器人，正常吗？**

新库没有预设账号、机器人或助手。点击左下角「Telegram 机器人」，使用自己的 BotFather Token 连接第一只机器人。若已有实例突然变空，先核对 D1 绑定，不要重复绑定机器人。

**登录提示缺少配置，或返回 503。**

核对两项运行时 Secret 已设置且生效、D1 绑定名为 `DB`，以及部署日志中的迁移是否成功。检查生成的仓库是否还留着全零数据库 ID。

**机器人收到了消息，Muse 却没有回复。**

先核对白名单和私聊 / 群聊范围。若待处理数量上升，检查钩子、连接器的目标域名及密钥。无密钥检测 `/v1/ready` 不更新「最近轮询」。只有处理任务使用凭据调用 `/v1/poll` 才会领取消息。可用 `/v1/check` 核对检测编号和凭据，详见 [接入协议](../Muse接入说明.md)。

**如何报告故障？**

提交 Issue 时附上复现步骤、错误码和脱敏的日志片段。请遮盖令牌、接入密钥、Cookie、检测编号、真实聊天内容及用户标识。

参考 [Cloudflare 部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/) · [D1 迁移](https://developers.cloudflare.com/d1/reference/migrations/) · [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
