# dsh-connect-fast-https

[English](README.en.md) | 中文

DeepSeek Harness 插件（bundle），让 Agent 通过对话管理自研的 **fast-https Web 服务器**：连接、读写配置、查看日志、监控状态、启停服务。

> 当前阶段：**需求与设计讨论**。现有代码是调研期的可行性探针，用于验证 DSH 插件机制，**不代表最终方案**。
>
> 需求清单与待决问题见 [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)。调研 fast-https `V1.5.0` 源码后，已确认若干架构级偏差（无 HTTP API、应调 CLI、配置是 JSONC），这些会改变实现方向。

## 它解决什么问题

fast-https 是自研产品，它的运维动作长期依赖人工登录服务器、翻配置文件、tail 日志、手动 restart。本插件把这些动作变成模型可直接调用的工具，并让 Agent 在一次对话里完成「看日志 → 定位配置项 → 改配置 → 重启 → 复验」这样的闭环。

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

- **凭据不进配置。** SSH 密码/私钥口令用 `passwordEnv` / `passphraseEnv` 写凭据键名，值存 DSH credential store。当前版本不支持密码认证，只支持私钥或 ssh-agent——把密码塞进 argv 会泄漏到进程列表。
- **默认最小权限。** `allow.writeConfig` 和 `allow.lifecycle` 默认 `false`，需要显式打开。
- **写操作需二次确认。** `fast_https_config` 与 `fast_https_lifecycle` 的写/启停动作要求 `confirm: true`，且该值应在用户明确同意后才设置。
- **路径不出根。** 所有路径相对 `config`/`log`/`data` 三个根解析，绝对路径与 `..` 一律拒绝。
- **改配置先备份。** `backupBeforeWrite` 默认 `true`，原文件保留为 `<file>.dsh-backup`。

## Agent 工具

| 工具 | 作用 |
|---|---|
| `fast_https_server` | `list` 列出服务器与能力；`probe` 验证连接与目录可达 |
| `fast_https_files` | `list` 浏览目录，`read` 读取单个配置文件或日志 |
| `fast_https_config` | 整体替换一个配置文件（需 `confirm`） |
| `fast_https_lifecycle` | `start` / `stop` / `restart` / `status`（改动类需 `confirm`） |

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
docs/                 设计与需求文档（见下表）
docs/reference/       fast-https 2.0 设计稿（已废弃，仅作参考）
```

### 文档索引

| 文档 | 内容 | 状态 |
|---|---|---|
| [需求清单与待决问题](docs/REQUIREMENTS.md) | 7 组需求 + 11 个待决问题，含源码依据 | ✅ **当前有效** |
| [无侵入约束下的能力边界](docs/CAPABILITY-BOUNDARY.md) | 能做/做不到什么，穷举可用手段 | ✅ **当前有效** |
| [方案的固有限制](docs/LIMITATIONS.md) | 15 条局限，含日志注入风险 | ✅ **当前有效** |
| [远程工作区设计要点](docs/REMOTE-WORKSPACE.md) | SSH 远程操作的七个坑 | ✅ **当前有效** |
| [配置参考](docs/CONFIGURATION.md) | 字段说明 | ⚠️ 部分过时 |
| [架构](docs/ARCHITECTURE.md) | 探针实现说明 | ⚠️ 含已推翻的设计 |
| [路线图](docs/ROADMAP.md) | 旧规划 | ❌ 已过时 |
| [fast-https 2.0 设计稿](docs/reference/fast-https-product-design-2.0.md) | 上游方案 | ❌ 已废弃 |

## 已知限制

- **密码认证未实现。** SSH 只能走私钥或 ssh-agent。
- **配置写入不做语义校验。** 插件按原样写入你给的内容，不解析 fast-https 的 JSONC 语法——这会**丢失注释**。设计上应改为字段级修改。
- **`apiBaseUrl` / `apiTokenEnv` 是错误假设。** fast-https 没有 HTTP 管理 API，这两个字段应删除。
- **自造 `systemctl` / `docker` 命令**。fast-https 已有完整 CLI（`start`/`stop`/`reload`/`status`），应调用它而非自己合成命令。
- **要求手填 `configDir` / `logDir`**。fast-https 提供 `config path --json`，路径应自动发现。
- **无 Web UI。** Client 模块为空，仅保证 bundle 声明有效。
- **SSH 文件读写用 `find`/`cat`/`base64`。** 依赖远端有 GNU coreutils；BusyBox 环境需调整。

## 参与贡献

1. Fork 本仓库
2. 新建 `Feat_xxx` 分支
3. 提交代码（提交前跑 `pnpm run check && pnpm test`）
4. 新建 Pull Request

## 许可证

MIT
