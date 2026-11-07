# dsh-connect-fast-https

[English](README.en.md) | 中文

DeepSeek Harness 插件（bundle），让 Agent 通过对话管理自研的 **fast-https Web 服务器**：连接、读写配置、查看日志、监控状态、启停服务。

> 当前阶段：**可加载的工程骨架**。插件能在真实 DSH profile 中挂载并注册工具，本地访问链路已通过集成测试；与 fast-https 产品自身的 API 对接仍待协议文档（见 [路线图](docs/ROADMAP.md)）。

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
docs/                 架构、配置、权限模型、路线图
```

架构细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 已知限制

- **密码认证未实现。** SSH 只能走私钥或 ssh-agent。
- **配置写入不做语义校验。** 插件按原样写入你给的内容，不解析 fast-https 的配置语法。产品级 schema 校验待协议确定后补。
- **尚未对接产品 HTTP API。** `apiBaseUrl` / `apiTokenEnv` 字段已预留但未使用。
- **无 Web UI。** Client 模块为空，仅保证 bundle 声明有效。
- **SSH 文件读写用 `find`/`cat`/`base64`。** 依赖远端有 GNU coreutils；BusyBox 环境需调整。

## 参与贡献

1. Fork 本仓库
2. 新建 `Feat_xxx` 分支
3. 提交代码（提交前跑 `pnpm run check && pnpm test`）
4. 新建 Pull Request

## 许可证

MIT
