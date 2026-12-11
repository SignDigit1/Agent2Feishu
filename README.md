# Agent2Feishu (A2F)

将本地桌面端 AI Coding Agent 会话双向同步到飞书群的 macOS 桥接与菜单栏工具，目前原生支持 **Codex** 与 **Antigravity**，并通过独立机器人、独立数据目录与独立后台进程实现严格隔离。

## 核心特性

- **多 Agent 严格隔离**：Codex 与 Antigravity 各自绑定独立的飞书自建应用机器人、SQLite 状态库、Unix Socket、本地凭证存储与 `launchd` 后台服务，互不干扰。
- **桌面端 ↔ 飞书双向同步**：
  - 自动为每个桌面会话创建专属飞书群，实时同步提问与回复卡片。
  - 支持飞书用户身份 OAuth 授权，在飞书群中以用户本人身份镜像桌面端发出的请求。
  - 支持流式/终态回复卡片、审批卡片（Codex）以及锁屏智能 `@我` 提醒。
- **群组分类与项目视觉区分**：
  - 支持为不同 Agent 配置群名前缀（如 Antigravity 默认 `[AG]`），便于配合飞书侧边栏关键词规则自动分组。
  - 根据项目名称生成稳定配色头像，并在右下角叠加 Agent 角标（`AG` / `CX`）。
- **Antigravity 空闲会话原地唤醒（官方 Plugin Sidecar + `agentapi send-message`）**：
  - 通过 Antigravity 官方托管的插件 Sidecar（`plugins/antigravity-feishu-sync/sidecars/feishu-agentapi/`），随 Antigravity 启动/重启自动拉起并同步最新端点；飞书空闲群发送消息时直接通过 `agentapi send-message` 原地唤醒原桌面会话（保留 100% 原始上下文、零中转会话、零额外 token 消耗）。
- **统一 macOS 菜单栏控制端 (`A2F`)**：
  - 单个菜单栏图标集中管理多个 Agent 机器人，以绿/橙/灰圆点直观显示运行状态。
  - 支持顶层「默认提醒方式」与各 Agent 子菜单「跟随默认」或独立覆盖。
  - 提供「机器人列表与配置」多卡片管理窗口，支持配置凭证、触发用户 OAuth 授权与独立启停。

## 仓库结构

```text
Agent2Feishu/
├── apps/
│   ├── antigravity-hook-client/  # Antigravity Hook 客户端（打包为独立 CJS 入口）
│   ├── bridge/                   # 本地桥接守护进程（Codex 与 Antigravity 各自独立入口）
│   ├── control-cli/              # 本地控制与配置 CLI
│   ├── hook-client/              # Codex Hook 客户端
│   ├── installer/                # 安装与 LaunchAgent 管理
│   └── macos/                    # Agent2Feishu (A2F) macOS 菜单栏应用（Swift）
├── packages/
│   ├── antigravity/              # Antigravity Hook / Transcript / ConversationService 适配器
│   ├── codex/                    # Codex App Server / IPC 适配器
│   ├── core/                     # 通用契约、SQLite SyncStore、脱敏与命名规则
│   └── feishu/                   # 飞书长连接、卡片构建、群组管理与项目头像生成
├── plugins/
│   ├── antigravity-feishu-sync/  # Antigravity 插件定义（hooks + skill）
│   └── codex-feishu-sync/        # Codex 插件定义
├── docs/
│   ├── setup-feishu.md           # 飞书开放平台应用与权限配置指南
│   └── operations.md             # 运维与故障排查说明
└── tests/                        # 端到端集成测试
```

## 开发与测试

### 环境要求

- macOS 13+（菜单栏应用依赖 Swift 5.9+ / AppKit）
- Node.js 20+ 与 pnpm

### 安装依赖与测试

```bash
pnpm install

# 运行 Antigravity 适配器与端到端测试
./node_modules/.bin/vitest run \
  packages/antigravity/test/antigravity-adapter.test.ts \
  packages/feishu/test/channel.test.ts \
  tests/e2e/antigravity-feishu.test.ts

# 运行 macOS 菜单栏应用测试
cd apps/macos && swift test
```

### 飞书机器人配置

每个 Agent 需要在飞书开放平台分别创建自建应用、开启机器人能力、配置事件订阅（长连接接收 `im.message.receive_v1` 与卡片回调 `card.action.trigger`）以及所需权限。详细步骤请参考：

- [飞书机器人配置指南](docs/setup-feishu.md)
- [运维与排查文档](docs/operations.md)

## License

[MIT](LICENSE)
