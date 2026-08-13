# 飞书 Owner 手机号绑定设计

## 目标

首次配置不再要求用户查询或填写 Owner Open ID。用户只输入 App ID、App Secret 和自己的飞书手机号，系统通过飞书官方通讯录接口查询该用户在当前应用内的 Open ID，并将其设为唯一 owner。

## 用户流程

1. 原生配置窗口显示 App ID、App Secret 和“飞书手机号”。
2. 中国大陆手机号可直接输入 11 位号码；其他国家或地区必须输入以 `+` 开头的完整国际号码。
3. 用户点击“验证并保存”。控制程序验证机器人能力与凭据，再调用“通过手机号或邮箱获取用户 ID”接口，查询参数固定为 `user_id_type=open_id`，请求体只包含一个手机号。
4. 仅当接口恰好返回一个未离职、未冻结且已激活的用户时，读取响应中的 `user_id` 作为 Owner Open ID。
5. 系统把 App ID、App Secret、Owner Open ID 和安装 nonce 保存到 macOS Keychain，把非敏感 bot Open ID 写入配置，然后启动或重启 bridge；窗口显示成功并关闭。

## 权限与事件

- 新增应用身份权限 `contact:user.id:readonly`，只用于通过手机号查询用户 Open ID。
- 应用的数据权限范围必须包含要绑定的用户，否则飞书不会返回该用户。
- Owner 查询不需要 `im:message.p2p_msg:readonly`，也不需要新增事件订阅。
- bridge 正常接收群内 `@机器人` 消息仍沿用既有的消息权限和 `im.message.receive_v1` 事件订阅；这与 Owner 查询无关。
- 权限变更后必须发布新的飞书应用版本才能完成配置。

## 隐私与安全边界

- App Secret 只经原生密码框和子进程 stdin 进入控制程序，并只保存于 Keychain。
- 手机号只经子进程 stdin 发送给控制程序和飞书查询接口，不进入进程参数、环境变量、plist、配置文件、Keychain 或持久日志；查询完成后立即丢弃。
- Owner Open ID 和安装 nonce 只保存于 Keychain，不在 UI 或日志中显示。
- 配置采用暂存后提升：机器人验证、手机号查询或本地写入任一步失败时，删除暂存数据，已有活动凭据保持不变。
- 接口返回零个用户、多个用户、离职用户、冻结用户、未激活用户或结构异常时均拒绝保存，并向 UI 返回固定的脱敏错误类别。
- 不申请读取完整通讯录、用户姓名、部门、邮箱或手机号字段的其他权限。

## 组件与协议

控制 CLI 保留单次本地协议：

- `setup --json-stdin`：严格读取 `{appId, appSecret, mobile}`。
- 先验证 App ID、App Secret 和机器人能力，再通过官方 SDK 调用 `contact.user.batchGetId`，固定 `user_id_type=open_id`、`include_resigned=false`。
- 成功时仅返回 `{configured:true}`；所有失败只向 UI 返回固定脱敏错误，不回显 SDK 响应、凭据、手机号、token、Open ID 或绝对路径。

Swift 窗口不再显示 Owner Open ID，也不实现绑定码、倒计时或长连接等待。提交期间禁用重复操作；窗口关闭时终止仍在运行的配置子进程。

## 测试与验收

- TypeScript 单测覆盖严格 payload、手机号格式、官方 SDK 请求形状、零/多结果、用户状态、异常响应、暂存清理和成功提升。
- Swift 单测覆盖手机号输入、三个敏感字段均不进入命令参数或环境变量、stdin JSON、重复提交、取消和成功清空 App Secret/手机号。
- 安装态测试使用打包后的控制 CLI，不加载 `.ts` 源码，并验证手机号不会出现在配置、plist 或日志中。
- 完整验证后重装菜单程序；真实手机号查询和最终配置由用户本人在原生窗口中完成。
