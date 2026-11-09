# 配置参考

> **状态（2026-11-09）**：下文描述的是当前探针代码 `lib/config.js` 的字段，不是目标配置。目标见 [开发落地计划](./fast-https-DSH-Plugin开发落地计划.md) 步骤 3：路径由 `config path --json` 发现，启停走 CLI，回滚类变更和 CLI 没有的 Runtime 才使用 Management API。`backupBeforeWrite`、手填 `configDir` 和自造 `process.manager` 会在实现该步骤时退出主路径。

配置 schema 在 `lib/config.js`。DSH 会在加载时校验，非法配置会让该行插件启动失败并在日志里给出字段路径。

## 顶层

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `servers` | `ServerTarget[]` | `[]` | 可寻址的服务器列表 |
| `defaultServer` | `string` | `''` | 工具调用省略 `server` 时使用的 id |
| `maxReadBytes` | `number` | `262144` | 单次文件读取上限；也是命令输出上限 |
| `defaultTailLines` | `number` | `200` | 保留字段，日志 tail 的默认行数 |
| `commandTimeoutSecs` | `number` | `30` | 单条命令超时；超时后终止进程并置 `timedOut` |
| `backupBeforeWrite` | `boolean` | `true` | 覆盖前保留 `.dsh-backup` |

## ServerTarget

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `id` | `string` | **必填** | 工具调用里使用的稳定 id |
| `label` | `string` | `''` | 人类可读名称，缺省时显示 `id` |
| `mode` | `'local' \| 'ssh'` | `'local'` | 访问方式 |
| `paths` | `object` | — | 见下 |
| `ssh` | `object` | — | 仅 `mode: ssh` 时使用 |
| `process` | `object` | — | 启停方式 |
| `apiBaseUrl` | `string` | `''` | 预留：产品 HTTP API 地址 |
| `apiTokenEnv` | `string` | `''` | 预留：API token 的凭据键名 |
| `allow` | `object` | 见下 | 允许的操作 |

### paths

| 字段 | 说明 |
|---|---|
| `configDir` | 配置目录绝对路径。`read`/`write` 的默认根 |
| `logDir` | 日志目录绝对路径 |
| `dataDir` | 数据/运行时目录，可选 |

三个目录都必须写绝对路径。工具里的 `path` 参数永远相对这三个根之一解析。

### ssh

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` | `''` | 主机名或 IP，**必填** |
| `port` | `22` | SSH 端口，为 22 时不出现在命令行 |
| `user` | `'root'` | 登录用户 |
| `privateKeyPath` | `''` | 私钥路径；由 Host 进程读取，所以必须是 Host 可达的路径 |
| `passwordEnv` | `''` | 凭据键名。当前版本声明此项会直接报错，见「密码认证」 |
| `passphraseEnv` | `''` | 私钥口令的凭据键名 |
| `extraArgs` | `[]` | 追加给 `ssh` 的参数，例如 `['-J', 'jump.example.com']` |
| `connectTimeoutSecs` | `10` | 连接超时，映射为 `ConnectTimeout=` |

### process

| 字段 | 默认 | 说明 |
|---|---|---|
| `manager` | `'unknown'` | `systemd` / `docker` / `direct` / `unknown` |
| `unit` | `''` | systemd unit 名或 docker 容器名 |
| `startCommand` | `''` | 仅 `direct` 使用 |
| `stopCommand` | `''` | 仅 `direct` 使用 |
| `restartCommand` | `''` | 仅 `direct` 使用 |
| `statusCommand` | `''` | 仅 `direct` 使用 |

`manager` 为 `unknown`，或 `systemd`/`docker` 下 `unit` 为空时，生命周期工具会明确报「没有配置该项」，而不是猜一条命令。

### allow

| 字段 | 默认 | 说明 |
|---|---|---|
| `read` | `true` | 允许列目录与读文件 |
| `writeConfig` | `false` | 允许替换配置文件 |
| `lifecycle` | `false` | 允许启停与查询状态 |

关闭的项会在任何 IO 之前被拒绝，错误信息会指出该开哪个开关。

## 凭据

密码和口令不写进配置，只写键名：

```yaml
ssh:
  host: 203.0.113.10
  user: deploy
  privateKeyPath: /home/ubuntu/.ssh/id_ed25519
  passphraseEnv: FAST_HTTPS_KEY_PASSPHRASE
```

`FAST_HTTPS_KEY_PASSPHRASE` 的值存在 DSH credential store，不随配置文件同步或展示。

### 密码认证

当前版本**不支持** SSH 密码。声明 `passwordEnv` 会在第一次连接时报错并说明原因。这不是未完成的占位，而是有意的拒绝：

- 密码写进 `ssh` 的 argv 会出现在 `ps` 里，对同机其他用户可见
- `sshpass` 需要额外安装，且同样把密码交给子进程

建议改用私钥，或在服务器侧运行 ssh-agent 后转发。

## 示例：一台本机 + 一台云机

```yaml
- id: connect-fast-https
  name: dsh-connect-fast-https
  config:
    defaultServer: local
    servers:
      - id: local
        label: 开发机
        mode: local
        paths:
          configDir: /home/ubuntu/fast-https/conf
          logDir: /home/ubuntu/fast-https/logs
        process:
          manager: systemd
          unit: fast-https.service
        allow:
          read: true
          writeConfig: true
          lifecycle: true
      - id: cloud
        label: 生产（云）
        mode: ssh
        paths:
          configDir: /opt/fast-https/conf
          logDir: /opt/fast-https/logs
        ssh:
          host: 203.0.113.10
          user: deploy
          privateKeyPath: /home/ubuntu/.ssh/id_ed25519
        process:
          manager: docker
          unit: fast-https
        allow:
          read: true
          writeConfig: false
          lifecycle: true
```
