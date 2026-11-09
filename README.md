# dsh-connect-fast-https

[English](README.en.md) | 中文

DeepSeek Harness 插件（bundle），让 Agent 通过对话管理自研的 **fast-https Web 服务器**。

> 当前代码仍是可挂载的探针。编码以 [开发落地计划](docs/fast-https-DSH-Plugin开发落地计划.md) 为准，设计边界见 [技术设计与开发规范](docs/fast-https-DSH-Plugin技术设计与开发规范.md)。
>
> 2026-11-09 已确认：规范取代「无侵入、插件直接写配置」；Skill 与人工审批在本插件内配置和修改；CLI 已有的操作走 CLI，敏感、复杂、可能需要回滚的操作走 Management API。
>
> 下面安装、配置和工具表描述的是**仓库里现有的探针**，不是目标行为。

## 它解决什么问题

fast-https 是自研产品。本插件让管理员用自然语言查询状态、阅读日志、生成变更方案，并在插件内预先写好的审批步骤完成之后，调用 fast-https 已有的 CLI 或 Management API。插件不直接改正式配置，也不承担 7×24 监控。

## 两种访问模式

服务器部署在哪，决定了插件怎么够到它的配置与日志目录。两种模式在配置里用 `mode` 区分：

| 模式 | 适用场景 | 访问方式 | 权限边界 |
|---|---|---|---|
| `local` | fast-https 跑在本机 | 通过 `ctx.fs` 读写配置/日志目录 | 走 DSH 文件沙箱与审批策略，插件不绕开它们 |
| `ssh` | fast-https 跑在云服务器 | 通过 `ssh` 执行远端命令 | 由该 SSH 账号自身的文件权限决定 |

两种模式共用同一套工具，Agent 不需要区分。切换模式只改配置，不改调用方式。

## 安装

插件以 DSH bundle 形式安装。在任意 DSH 会话里让 Agent 安装本目录，或在 CLI 中用 profile 的包管理器：

```bash
# 在 DSH 会话中（推荐）：让 Agent 用 plugin_manager 安装
# action: install_bundle, target: /home/ubuntu/dsh_workspace/dsh-connect-fast-https
```

安装后 bundle 的 `cordis.patch.yml` 会插入 `connect-fast-https` 这一行，插件随即挂载。

## 配置

配置项由 `lib/config.js` 的 schemastery schema 定义，在 profile 的 `cordis.patch.yml` 中该行下面写 `config`。

最小可用配置（本机部署）：

```yaml
- id: connect-fast-https
  name: dsh-connect-fast-https
  config:
    servers:
      - id: prod
        label: 生产环境
        mode: local
        paths:
          configDir: /etc/fast-https
          logDir: /var/log/fast-https
        process:
          manager: systemd
          unit: fast-https.service
        allow:
          read: true
          writeConfig: false
          lifecycle: false
```

云服务器（SSH）：

```yaml
    servers:
      - id: cloud
        mode: ssh
        paths:
          configDir: /opt/fast-https/conf
          logDir: /opt/fast-https/logs
        ssh:
          host: 203.0.113.10
          user: root
          privateKeyPath: /home/ubuntu/.ssh/id_ed25519
        process:
          manager: docker
          unit: fast-https
        allow:
          read: true
          writeConfig: true
          lifecycle: true
```

完整字段见 [配置参考](docs/CONFIGURATION.md)。

### 安全约定

下列约定描述**当前探针代码**。目标行为以落地计划为准：正式配置不由插件覆盖写入；审批规则预先写在插件内，模型自填的 `confirm: true` 不算授权；回滚类变更走 Management API。

- **凭据不进配置。** SSH 密码/私钥口令用 `passwordEnv` / `passphraseEnv` 写凭据键名，值存 DSH credential store。当前版本不支持密码认证，只支持私钥或 ssh-agent——把密码塞进 argv 会泄漏到进程列表。
- **默认最小权限。** `allow.writeConfig` 和 `allow.lifecycle` 默认 `false`，需要显式打开。
- **探针中的写操作要求 `confirm: true`。** 这是模型自己传入的参数，落地时要换成插件内的审批步骤。
- **路径不出根。** 所有路径相对 `config`/`log`/`data` 三个根解析，绝对路径与 `..` 一律拒绝。
- **探针改配置会先备份。** `backupBeforeWrite` 默认 `true`，原文件保留为 `<file>.dsh-backup`。目标设计里备份和回滚归 Management Core。

## Agent 工具

下表是当前探针注册的工具，落地计划会替换它们。

| 工具 | 作用 |
|---|---|
| `fast_https_server` | `list` 列出服务器与能力；`probe` 验证连接与目录可达 |
| `fast_https_files` | `list` 浏览目录，`read` 读取单个配置文件或日志 |
| `fast_https_config` | 整体替换一个配置文件（需 `confirm`）。目标设计删除这条写入口 |
| `fast_https_lifecycle` | `start` / `stop` / `restart` / `status`（改动类需 `confirm`）。目标设计改为调用 fast-https CLI |

设计原则：**业务逻辑写在 `lib/service.js` 与 transport 里，工具只做参数校验和渲染**。这样将来 Web UI 的操作按钮和 Agent 工具调用的是同一份实现。

## 开发

```bash
pnpm install        # 仅装 peer/dev 依赖，用于本地测试
pnpm run check      # 离线清单校验：exports 路径、patch、locale、语法
pnpm test           # 25 项单元 + 集成测试
```

目录结构：

```
index.js              Host 入口：apply / inject / Config
client.js             Client 入口（当前无 slot 贡献）
cordis.patch.yml      bundle patch：插入插件行
lib/config.js         schemastery 配置 schema
lib/transport.js      Target 契约、路径约束、生命周期命令合成
lib/local-target.js   local 模式实现（ctx.fs）
lib/ssh-target.js     ssh 模式实现（ctx.subprocess + ssh）
lib/service.js        服务器注册表与能力门禁
lib/tools.js          Agent 工具注册
test/                 单元 + 集成 + 挂载冒烟测试
docs/                 设计、落地计划与仍有效的参考（见下表）
```

### 文档索引

| 文档 | 内容 | 状态 |
|---|---|---|
| [开发落地计划](docs/fast-https-DSH-Plugin开发落地计划.md) | 分阶段实现步骤、服务端契约、测试检查规范 | ✅ **编码时参照** |
| [技术设计与开发规范](docs/fast-https-DSH-Plugin技术设计与开发规范.md) | 产品定位、架构边界、安全与验收 | ✅ **设计基线** |
| [需求清单与待决问题](docs/REQUIREMENTS.md) | 7 组需求 + 待决问题，含源码依据 | ⚠️ 源码事实仍有效；D4/D5 已被规范取代 |
| [方案的固有限制](docs/LIMITATIONS.md) | 哪些局限仍然有效，哪些已随管理接口变化 | ⚠️ L2/L4/L5/L15 已按 2026-11-09 决策修订 |
| [远程工作区设计要点](docs/REMOTE-WORKSPACE.md) | SSH 通道、Host Key、路径必须在目标机发现 | ⚠️ 通道仍有效；直接改配置已废止 |
| [配置参考](docs/CONFIGURATION.md) | 当前探针的配置字段 | ⚠️ 描述现有代码，不是目标配置 |

## 已知限制

这些是**当前探针代码**的限制。目标行为见落地计划，不在这里提前当成已经实现。

- **密码认证未实现。** SSH 只能走私钥或 ssh-agent。
- **探针会整文件覆盖配置，且不做语义校验。** 落地时删除这条写入口，正式配置只经 Management API apply。
- **`apiBaseUrl` / `apiTokenEnv` 尚未按分流接入。** CLI 已有操作走 CLI；回滚类变更和 CLI 没有的 Runtime 走 Management API。
- **自造 `systemctl` / `docker` 命令**。应改为调用 fast-https CLI。
- **要求手填 `configDir` / `logDir`**。应改为 `config path --json` 自动发现。
- **无 Web UI。** Client 模块为空，仅保证 bundle 声明有效。
- **SSH 文件读写用 `find`/`cat`/`base64`。** 依赖远端有 GNU coreutils；BusyBox 环境需调整。
- **还没有 `skills/`。** Skill 与审批规则将放在插件内维护。

## 参与贡献

1. Fork 本仓库
2. 新建 `Feat_xxx` 分支
3. 提交代码（提交前跑 `pnpm run check && pnpm test`）
4. 新建 Pull Request

## 许可证

MIT
