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

- 新版电脑客户端持有的会话，纯文字输入通过 `thread/queue/add` 加入原会话队列，再用客户端内置的 `codex://threads/wake/<thread-id>` 唤醒。不模拟键盘，不在桥接 App Server 上抢占原会话写入权；忙碌时排到下一轮，使用原会话当前设置。
- 队列接口需要实验协议能力；唤醒链接已在本机客户端实测，但尚非公开文档承诺的稳定接口，升级客户端后需重新验证。锁屏测试按用户要求跳过。
- 第一次切换队列通道时保留切换时间点，旧积压输入转为待确认而非自动执行；以后重启沿用同一时间点，不丢弃本次升级后接收的输入。队列回执不确定时也不自动重发。
- 此次只替换现有会话的纯文字输入通道；新建任务首消息、附件、审批和停止保留原实现，不代表已适配新版客户端。
- 入队后先显示“已排队”卡；关联到实际回合后沿用同一飞书卡片。桌面历史快照出现 `interrupted` 但没有结束时间时显示“等待结果（实时状态待确认）”，不判定已停止，也不伪称正在运行；明确的运行事件才显示“正在处理”，最终回复或带结束时间的失败/中断关闭该卡。
- 历史结论按结束时间进入最近窗口；已有未完成飞书队列卡的回合不受该窗口排除。长任务完成只更新原卡片，不再因耗时超过 60 秒而额外复制一张结论卡。
- 2026-11-29 本机核验：桌面原私有 IPC 已无监听，独立桥接对桌面活跃会话的 `thread/resume` 返回 active writer 冲突。桌面持有任务的停止和即时引导仍未适配；队列唤醒只保证下一轮输入，不能代替这两项控制能力。
- 同日共享服务联调未通过正式桌面验收：隔离环境的两个 WebSocket 连接可以对同一回合排队、引导和停止，但当前桌面版本 `0.171.0-alpha.13.2` 的本地启动路径始终添加内置插件配置覆盖，而本地 daemon 分支要求覆盖列表为空。一次授权重启后，主进程及连接进程均收到 `CODEX_APP_SERVER_USE_LOCAL_DAEMON=1`，桌面仍使用独立 stdio 服务；共享服务未加载当前会话，尝试加入也返回 active writer 冲突。不能仅凭隔离测试、daemon 版本探测或环境开关已设置就宣称正式接通；未上线“排队 / 直接引导”选择，后续直接引导失败也不得暗中降级排队。
- 2026-11-30 显式入口联调：一次授权重启后，`CODEX_APP_SERVER_WS_URL=ws+unix://localhost<socket-path>:/rpc` 让桌面走本机 Unix WebSocket；日志确认 `hostId=local transport=websocket`，桥接连接能加入桌面的同一活跃会话。未修改应用文件、未建立网络监听。桥接启动时若默认控制套接字存在则连接该服务；关闭桥接只关闭自己的连接，不能结束共享服务。套接字不存在时原有独立队列通道仍可用，但不具备直接引导能力。
- 任务设置增加“飞书输入方式”：**排队**沿用下一轮队列；**直接引导**只向共享服务的当前运行回合发送 `turn/steer`，携带当前回合编号和原消息 ID。不另建回合、不卡占原回合的唯一输入/回复卡绑定。没有活跃回合、控制不可用、拒绝或结果未知时均明确提示，不能暗中排队或自动重发；直接引导暂不接受附件。已有设置缺省保持排队，电脑端模型设置更新不会覆盖输入方式。
- 停止校验目标回合，并等待实际的 `turn/completed` / `interrupted` 通知后确认成功；旧卡片不能停止新回合，无法确认时提示而非静默失败。
- 这次桌面切换仍是一次性联调启动，尚未实现随系统/客户端常规启动的持久化。临时共享进程最初缺少 `CODEX_APP_TOOLS_PIPE_PATH`；等待全部已加载回合空闲后，只重启测试后台并补传当前桌面的工具套接字，桌面进程未再次重启。**补传后内置 `codex_app` MCP 仍未恢复**：桌面日志明确返回 `dynamic_app_tools_peer_rejected reason=untrusted-process-ancestry`，随后 MCP 报 EPIPE。不能把“环境变量已传入”当作修复成功，也不能绕过该信任校验。因此共享控制路径本身已接通，但会损失内置应用工具，整体兼容性验收仍未通过；恢复普通桌面启动模式需要另行得到空闲重启授权。
- 当前会话的旧置顶设置卡仍未更新为新输入方式界面。实际调用飞书更新接口返回 HTTP 400 / `230031`，明确提示消息超过十四天更新期限。已确认旧卡仍存在且置顶；未创建第二张配置卡，不能把代码渲染测试通过当作手机界面已生效。继续展示新选项需要用新卡替换旧置顶卡，并处理这个已实测的过期条件。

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
