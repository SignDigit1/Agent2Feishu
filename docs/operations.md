# Codex Feishu Sync 运维手册

## 状态、暂停与恢复

```bash
CTL="$HOME/Library/Application Support/Codex Feishu Sync/bin/codex-feishu-ctl"
"$CTL" status --json
"$CTL" pause --json
"$CTL" resume --json
```

菜单栏每两秒显示且只显示：`已连接`、`同步已暂停`、`飞书断线` 或 `Codex 不可用`。全局暂停后不创建新群、不启动飞书回合；已经提交给 Codex 的本地操作不会被伪装回滚。

## 项目与权限

```bash
"$CTL" project <项目引用>
"$CTL" project --permissions
```

项目默认 `workspace-write`。可降为只读；完全访问需要在飞书绑定账号的卡片上进行 60 秒内的二次确认。一次、会话、拒绝和协议明确提供的永久规则严格按当前审批能力显示。在已映射任务群发送精确文本 `权限` 只打开权限卡，不创建 Codex 回合。

## 离线限制

- Mac 休眠、关机、bridge 停止或飞书长连接断开时，手机消息不会被假装确认或云端排队。
- Codex App Server 不可读时系统只允许桌面单向通知，不会创建替代任务冒充原任务。
- 飞书重试最多五次，使用指数退避和抖动；确定性权限/格式错误不重试。
- 不要开启公网 webhook、端口映射或 tunnel。

## Doctor 与脱敏日志

```bash
"$CTL" doctor
"$CTL" doctor --logs --redacted
```

输出只包含版本、布尔能力、连接状态、队列计数和散列后的项目/群/任务标识。不得包含 App Secret、token、完整提示词/回复、文件内容、diff、终端输出或绝对路径。

## 数据库、备份与恢复

主库位于 Application Support 下的 `sync.sqlite`。bridge 启动时先执行 WAL checkpoint 和 SQLite 在线备份，随后每天执行一次；`backups/` 仅保留最近七个 UTC 日备份。

恢复步骤：

1. `"$CTL" pause --json`。
2. `launchctl bootout "gui/$(id -u)/com.codex-feishu-sync.bridge"`。
3. 复制当前数据库及 `-wal`/`-shm` 文件到隔离目录，不直接删除。
4. 从 `backups/YYYY-MM-DD.sqlite` 选择一份复制为 `sync.sqlite`，权限设为仅当前用户可读写。
5. `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.codex-feishu-sync.bridge.plist"`。
6. 运行 doctor。崩溃时处于 `running` 且没有终态的外部操作会进入 `needs_confirmation`，不会自动重放。

## 卸载

```bash
pnpm --filter @codex-feishu/installer start -- uninstall
codex plugin remove codex-feishu-sync
```

卸载器先 `launchctl bootout`，然后只删除安装清单列出的 Application Support 与两个特定 plist 路径。源 Git 仓库保留。

## LOCAL-ONLY Git 状态

本项目为 `LOCAL-ONLY`：提交保留在本机 `feature/codex-feishu-sync` 分支，不执行 push。检查：

```bash
git status --short
git log --oneline --decorate -10
git remote -v
```

除非用户明确授权，不得 push、创建 PR 或把配置/数据库提交到 Git。

## 人工验收清单

- 第一条回复后仅创建一个 `项目 | 任务` 群。
- 绑定账号在已映射任务群发送普通消息，无需 `@机器人`，并保持同一 task ID；手动新建群加入机器人后，首条本人消息可选择项目并创建新任务；其他成员消息不触发。
- 运行中第二条消息等待 Stop 安全点。
- 图片/代码文件有效；第 6 个附件和超过 20 MiB 的附件被拒绝。
- 审批一次/会话/拒绝/完全访问二次确认生效。
- 归档只改群名，无归档卡；取消归档恢复。
- 项目/全局暂停不创建群或回合。
- 断网消息不被假确认。
- doctor、日志、数据库、plist 和进程参数不含敏感内容。
