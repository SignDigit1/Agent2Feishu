# Codex Feishu Sync 安装与飞书配置

## 1. 创建飞书企业自建应用

在飞书开放平台创建企业自建应用，并启用“机器人”能力。应用的数据权限范围（通讯录可用范围）必须包含要绑定的唯一账号；本桥接不支持多人共同控制。

在“权限管理”中按应用身份开通以下权限点。飞书后台显示名称可能随语言变化，括号内是权限标识：

- 管理应用自身资源，用于配置向导只读检查当前应用的线上权限、事件和版本（`application:application:self_manage`）
- 创建群聊（`im:chat:create`）
- 获取与更新群组信息（`im:chat`、`im:chat:readonly`）
- 更新应用所创建群的群信息（`im:chat:operate_as_owner`）
- 获取群组中所有消息（`im:message`）
- 以应用身份发消息（`im:message:send_as_bot`）
- 获取消息中的资源文件（`im:resource`）
- 创建与更新卡片实体（`cardkit:card:write`）
- 通过手机号获取用户 ID（`contact:user.id:readonly`）

只开通上述实际使用的权限；除通过手机号获取用户 ID 所需的权限外，不要授予其他通讯录、云文档、日历或用户访问令牌权限。创建群、拉机器人进群和更新群名还要求机器人仍在对应群中。

## 2. 事件与回调

“事件与回调”选择“使用长连接接收事件”，不要配置公网 webhook、Cloudflare Tunnel 或其他穿透地址。

订阅：

- 接收消息 `im.message.receive_v1`
- 机器人被移出群 `im.chat.member.bot.deleted_v1`（可选；缺少时仅警告，只影响离群后的自动清理）
- 卡片回传交互（Card JSON 2.0 卡片回调）

发布一个包含上述权限和订阅的应用版本，并等待管理员审核生效。

## 3. 安装本地插件与后台服务

在本仓库根目录运行：

```bash
codex plugin marketplace add "$PWD"
codex plugin add codex-feishu-sync@personal
pnpm --filter @codex-feishu/installer start -- install
```

安装器只写入：

- `~/Library/Application Support/Codex Feishu Sync`
- `~/Library/LaunchAgents/com.codex-feishu-sync.bridge.plist`
- `~/Library/LaunchAgents/com.codex-feishu-sync.menu.plist`

源 Git 仓库不会被复制、删除或改写。LaunchAgent 与安装计划不包含 App Secret。

## 4. 首次绑定（无需终端）

安装完成后，菜单栏会出现“Codex ↔ 飞书”。当检测到尚未配置时，“配置飞书机器人”窗口会自动打开；也可以随时从菜单中点击“配置机器人…”。

配置窗口采用分步引导：

1. 先填写 App ID 和 App Secret，自动验证应用身份、机器人能力和启用状态。
2. 验证通过后，窗口逐项显示“已通过/缺失/警告/待检测”。应用权限会列出全部必需权限或精确缺项；事件会检查长连接、核心的 `im.message.receive_v1` 和 `card.action.trigger`。缺少可选的 `im.chat.member.bot.deleted_v1` 只显示警告，不阻止连接。每项按钮会打开当前 App ID 对应的飞书后台页面，处理核心缺项后点击“重新检测”。
3. 最后输入飞书手机号并点击“重新检测并连接”。此时会真实调用手机号查询接口，复检 `contact:user.id:readonly` 和通讯录数据范围；失败时窗口会保留输入并给出对应修复说明。
4. 机器人连接成功后，向导进入“授权飞书用户身份”。先在飞书开放平台“安全设置 → 重定向 URL”中添加向导显示的 `http://127.0.0.1:48121/oauth/callback`；向导提供“复制地址”和“打开飞书配置”。保存后点击“已配置，开始授权”并在浏览器完成授权，成功后向导自动关闭。该授权用于设置群免打扰和按提醒方式发送通知，未完成时可原地重试，或稍后从菜单重新授权。

中国大陆手机号填写 11 位数字；海外手机号必须包含 `+` 开头的国家/地区代码。App Secret 使用原生密码框，只通过子进程 stdin 写入 macOS Keychain，不进入命令参数、配置文件、配置链接或日志。连接成功后会绑定该飞书账号、保存非敏感 bot Open ID，并自动重启后台同步。

只有菜单程序异常时，才使用以下终端恢复入口：

```bash
"$HOME/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ctl" setup
```

完成后既可以从 Codex 新建任务，也可以在飞书手动建群并加入机器人。手动群里的第一条本人消息会显示项目选择卡；选择后创建并绑定新的 Codex 任务，再处理这条首消息。

## 5. 更换机器人

运行：

```bash
"$HOME/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ctl" replace-bot
```

桥接会暂停入站，验证新凭据，尝试把新机器人加入每个现有映射群。无法自动迁移的群会标记为 `awaiting_manual_bot`。确认清单后才提升新凭据、重连并恢复；取消时继续使用旧凭据。

## 安全边界

- 绑定账号在已映射任务群里发送的消息会进入 Codex，无需 `@机器人`；未映射群的首条本人消息只用于发起新任务绑定，其他成员消息不会进入。
- 未映射群中的普通消息不会启动回合。
- 插件不上传源码；只发送允许的请求摘要、回复卡和受限附件。
- App Secret、完整提示词/回复、diff、终端输出和绝对路径不进入 doctor 或后台 plist。
