# 探针配置参考

以 [配置定义](../lib/config.js) 为准。[README 示例](../README.md#配置) 展示了 profile 中的插件行。请在独立测试 profile 使用无敏感数据的目录，路径、用户和服务名均需按目标替换。先调用 fast_https_server 的 list，再明确指定服务器进行 probe。探测成功只说明对应检查通过。

## 顶层字段

| 字段 | 默认值 | 用途 |
|---|---|---|
| servers | [] | 服务器列表。每项给出唯一、稳定的 id |
| defaultServer | 空串 | 默认目标 id，多机联调建议显式选择 |
| minCliVersion | 空串 | 计划中的最低变更版本，不能代替命令能力检测 |
| maxReadBytes | 262144 | 单次读取预算，截断结果不可用于统计全量 |
| defaultTailLines | 200 | 日志默认行数 |
| commandTimeoutSecs | 30 | 单条远程命令超时秒数 |
| backupBeforeWrite | true | 保留字段，当前没有配置写入工具 |

## servers 数组项

| 字段 | 默认值和使用限制 |
|---|---|
| id / label | id 必填，label 默认为空。不要将描述当成目标标识 |
| mode / cliPath / installDir | local 或 ssh，默认 local。cliPath 默认 fast-https，installDir 为空，仅描述安装位置 |
| paths.configDir / logDir / dataDir | 默认为空。填目标机的绝对目录。config path 的 config 值为文件，不能直接填入 configDir。实际日志根需核实 log_root |
| ssh.host / port / user | 地址和用户名默认为空，端口 22。SSH 必须显式填写用户 |
| ssh.knownHostsFile / privateKeyPath | 默认空。使用预先核验的主机记录及 Host 可访问的密钥或 ssh-agent |
| ssh.passwordEnv / passphraseEnv | 默认空。当前 SSH 拒绝非空 passwordEnv，未接入口令解析。禁止填写明文 |
| ssh.extraArgs / connectTimeoutSecs | 默认空数组和 10 秒。建议保持空数组，禁止从模型或不可信输入拼接参数 |
| process.manager / unit | manager 可选 unknown（默认）、systemd、docker、direct。unit 默认空 |
| process.startCommand / stopCommand / restartCommand / statusCommand | 默认空。阶段一无需配置，不提供任意命令执行入口 |
| apiBaseUrl / apiTokenEnv | 默认空。runtime 查询存在 HTTP 回退路径，鉴权和目标边界验收前建议留空 |
| allow.read / writeConfig / lifecycle | 默认 true / false / false。后两项不能开启尚未注册的操作。读取拒绝对 info 和发现路径的覆盖待验收，测试账号本身应限制权限 |

## 后续设计

[密码决策](DECISION-PASSWORD-AUTH.md) 已确定 D1 采用 P1。未来由受信任的设置入口收集口令，模型只拿到凭据状态。当前无此入口。参见[需求与验收](review/01-需求与交互.md)。
