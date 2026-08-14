# PC 输入实时同步设计

## 目标

对于已映射飞书群的 Codex 桌面任务，用户在 PC 提交输入后立即同步到飞书，并显示“正在处理”的富文本回复卡片；本轮完成后原地更新该卡片为正式回复。

## 数据流

1. Codex App Server 广播 `turn/started`。
2. 桥接从该轮的 `userMessage` 中提取文字输入。
3. 若任务已有 active 群映射，立即发送输入文本，并以该消息为源创建 processing 回复卡片。
4. `turn/completed`、Hook 或轮询取得最终回复后，复用持久化的卡片投递记录，将同一卡片更新为 completed。
5. 现有 5 秒轮询同时识别未发送的 `userMessage`，作为实时通知漏失后的兜底。

## 边界

- App Server 暴露 `turn/started` 稳定通知，并由生产通知生命周期统一接收、排空和关闭。
- Hook、实时通知和轮询使用现有 `desktop-prompt`、`desktop-request` 以及新增的 processing 幂等意图，任何来源重复到达都只产生一条输入消息和一张回复卡片。
- 未映射任务不因用户输入提前建群；继续在第一次 Codex 回复时建群，并按现有逻辑补发输入。
- 本次只同步 `userMessage.content` 中非空的 text；图片、音频、技能和 mention 不扩展。
- 飞书发起的 Codex 轮次、权限审批、命名、归档、访问模式和内容脱敏逻辑不变。

## 失败与恢复

- 输入发送失败或 processing 卡片创建失败保持 retryable，由后续通知、轮询或最终回复重试。
- 卡片可见后进程退出，现有 reply-card reservation/delivery 记录用于恢复同一卡片，不产生第二张可见回复。
- processing 创建完成但最终回复尚未到达时，卡片保持“正在处理”。

## 验证

- `turn/started` 的文字输入立即发送，并创建 processing 卡片。
- 最终回复更新已存在卡片，不再新增消息。
- Hook、通知和轮询重复到达不重复发送。
- 未映射任务仍到首次回复才建群。
- 轮询漏通知兜底、生产通知 drain、全量测试和构建保持通过。
