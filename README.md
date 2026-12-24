# dsh-connect-fast-https

[English](README.en.md) | 中文

DeepSeek Harness 插件（bundle），让 Agent 通过对话管理自研的 **fast-https Web 服务器**。

> 当前代码仍是可挂载的探针。编码以 [开发落地计划](docs/fast-https-DSH-Plugin开发落地计划.md) 为准，设计边界见 [技术设计与开发规范](docs/fast-https-DSH-Plugin技术设计与开发规范.md)。
>
> 2026-11-09 已确认：规范取代「无侵入、插件直接写配置」；Skill 与人工审批在本插件内配置和修改；CLI 已有的操作走 CLI，敏感、复杂、可能需要回滚的操作走 Management API。
>
> 下面安装、配置和工具表描述的是**仓库里现有的探针**，不是目标行为。

## 首版评审与开工

[产品摘要及验收路线](docs/review/00-评审摘要.md) · [双仓契约](docs/review/02-技术设计与双仓契约.md) · [团队任务与学习路线](docs/review/03-首轮任务与学习路线.md)

首个样机建议先查版本、服务状态和配置有效性。完整阶段一以只读故障诊断为目标。首轮采用 Fast-Https V1.7.1 正式发行版作为本机联调基准。[发行包实测](docs/review/05-V1.7.1发行包实测.md) 已确认版本、路径、配置校验和停机状态的返回结构。插件尚未完成适配，历史 8 项离线检查仍有 5 项差异，SSH 与 DSH 真实工具联调待完成。

## 它解决什么问题

fast-https 是自研产品。本插件让管理员用自然语言查询状态、阅读日志、生成变更方案，并在插件内预先写好的审批步骤完成之后，调用 fast-https 已有的 CLI 或 Management API。插件不直接改正式配置，也不承担 7×24 监控。

## 两种访问模式

服务器部署在哪，决定了插件怎么够到它的配置与日志目录。两种模式在配置里用 `mode` 区分：

| 模式 | 适用场景 | 访问方式 | 权限边界 |
|---|---|---|---|
| `local` | fast-https 跑在本机 | 通过 `ctx.fs` 读取配置/日志目录 | 走 DSH 文件沙箱与审批策略，插件不绕开它们 |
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
          user: fasthttps-ops
          privateKeyPath: /home/ubuntu/.ssh/id_ed25519
        process:
          manager: docker
          unit: fast-https
        allow:
          read: true
          writeConfig: false
          lifecycle: false
```

完整字段见 [配置参考](docs/CONFIGURATION.md)。

### 安全约定

下列约定描述当前代码：正式配置不由插件写入；阶段一没有变更工具。模型自填的 `confirm: true` 不会出现在工具参数里，也不算授权。回滚类变更留到 Management API。

- **凭据不进配置。** D1 已选定 DSH 凭据存储方案，接入尚未完成。请留空 `passwordEnv` 和 `passphraseEnv`。当前版本不支持密码认证，只支持私钥或 ssh-agent——把密码塞进 argv 会泄漏到进程列表。
- **SSH 用户必须显式填写。** 默认是空字符串。远程模式缺少 `ssh.user` 时直接失败。
- **路径不出根。** 所有路径相对 `config`/`log`/`data` 三个根解析，绝对路径与 `..` 一律拒绝。
- **日志、配置和证书字段是不可信数据。** 已有部分脱敏逻辑，联调只使用脱敏数据。

## Agent 工具

下表是当前注册的只读工具。配置 apply、回滚和服务启停尚未注册。

| 工具 | 作用 |
|---|---|
| `fast_https_server` | `list` 列出服务器；`probe` 检查连接；`info` 读取版本和 `config path` |
| `fast_https_service` | `status` 读取服务状态 |
| `fast_https_config` | `show` 查看配置；`test` 只校验，不写文件、不 reload |
| `fast_https_site` | `list` / `show` 查询站点 |
| `fast_https_cert` | `list` / `show` / `check` 查询证书，结果会去掉私钥 |
| `fast_https_logs` | 按条数和条件读取 access / error 日志 |
| `fast_https_runtime` | 尝试 CLI，部分失败可进入 API 回退。需检查 available 字段 |
| `fast_https_files` | 相对配置根或日志根列出、读取文件 |

设计原则：**业务逻辑写在 `lib/service.js` 与 transport 里，工具只做参数校验和渲染**。这样将来 Web UI 的操作按钮和 Agent 工具调用的是同一份实现。

## 开发

```bash
pnpm install        # 仅装 peer/dev 依赖，用于本地测试
pnpm run check      # 离线清单校验：exports 路径、patch、locale、语法
pnpm test           # 46 项（42 通过、4 跳过等待服务端契约）
```

目录结构：

```
index.js              Host 入口：apply / inject / Config
client.js             Client 入口（当前无 slot 贡献）
cordis.patch.yml      bundle patch：插入插件行
lib/config.js         schemastery 配置 schema
lib/cli/              CLI 调用内核（argv 白名单、JSON 信封、错误码、脱敏）
lib/transport.js      Target 契约、路径约束
lib/local-target.js   local 模式实现（ctx.subprocess 执行 CLI）
lib/ssh-target.js     ssh 模式实现（严格 Host Key 校验）
lib/service.js        服务器注册表、路径发现、只读服务
lib/tools.js          Agent 工具注册（阶段一只读）
lib/logs.js           日志过滤（日志内容一律视为数据）
skills/               6 个随插件发布的 Skill
test/                 单测 + 契约 + 安全 + 工作流 + 挂载冒烟测试
docs/                 设计、落地计划与调试指南（见下表）
```

### 文档索引

| 文档 | 内容 | 状态 |
|---|---|---|
| [开发落地计划](docs/fast-https-DSH-Plugin开发落地计划.md) | 分阶段实现步骤、服务端契约、测试检查规范 | ✅ **编码时参照** |
| [技术设计与开发规范](docs/fast-https-DSH-Plugin技术设计与开发规范.md) | 产品定位、架构边界、安全与验收 | ✅ **设计基线** |
| [需求清单与待决问题](docs/REQUIREMENTS.md) | 7 组需求 + 待决问题，含源码依据 | ⚠️ 源码事实需按版本复核；D4/D5 已被规范取代 |
| [方案的固有限制](docs/LIMITATIONS.md) | 哪些局限仍然有效，哪些已随管理接口变化 | ⚠️ L2/L4/L5/L15 已按 2026-11-09 决策修订 |
| [远程工作区设计要点](docs/REMOTE-WORKSPACE.md) | SSH 通道、Host Key、路径必须在目标机发现 | ⚠️ 通道仍有效；直接改配置已废止 |
| [配置参考](docs/CONFIGURATION.md) | 当前探针的配置字段 | ⚠️ 描述现有代码，不是目标配置 |
| [调试与测试指南](docs/DEBUGGING-AND-TESTING.md) | 环境准备、两条核心命令、测试替身、单测/过滤、真实 profile 挂载、真机联调前置、故障排查 | ✅ **开发时参照** |
| [界面设计初步方案](docs/UI-DESIGN-DRAFT.md) | 界面载体、结果/确认卡片、参数配置表单、视觉约束、待决问题 | 📝 **草案待评审** |
| [参考项目研读（一）](docs/UI-REFERENCE-STUDY.md) | dsh-ssh-remote v0.13.5 的界面/SSH 配置决策 | ✅ **已并入草案** |
| [参考项目研读（二）](docs/UI-REFERENCE-STUDY-2.md) | dsh-ssh 的配置表单与鉴权方式；含安全反例 | ✅ **已并入草案** |
| [决策：密码认证与手工配置](docs/DECISION-PASSWORD-AUTH.md) | 这一版改用手工配置地址/用户名/OS 密码；与既有约束的冲突、技术路径、界面影响 | 🔴 **新决策，待落实** |

## 已知限制

这些是**当前代码**仍未完成的部分。阶段一的只读 CLI 适配仍在验证。

- **密码认证未实现。** SSH 只能走私钥或 ssh-agent。账号需要显式填写，默认不再是 root。
- **还没有 apply、回滚和启停工具。** 正式配置不由插件写入。这些要等 Management API 契约通过后才注册。
- **`apiBaseUrl` 只在 CLI 没有 runtime 时用于只读查询。** 回滚类写入尚未接入。
- **无 Web UI。** Client 模块为空，仅保证 bundle 声明有效。
- **SSH 列目录和读文件使用 `ls` / `tail`。** 远端需要这些命令。
- **Skill 在 `skills/`。** 审批规则写在 Skill 中。阶段一没有会执行变更的工具。

## 参与贡献

团队默认通过独立分支向 `develop` 提交 Pull Request，其他交付方式遵循仓库维护者授权及分支保护规则。

1. Fork 本仓库
2. 新建 `Feat_xxx` 分支
3. 提交代码（提交前跑 `pnpm run check && pnpm test`）
4. 新建指向 `develop` 的 Pull Request

提交前检查暂存差异，确保内容与团队任务相关。仅提交项目所需的源码、配置示例、测试与公共文档。个人开发流程、工具提示词、临时原型、本机配置和调试产物应保存在仓库之外，不得提交凭据或敏感数据。参见[团队开发与交付约定](docs/review/03-首轮任务与学习路线.md#团队开发与交付约定)。

## 许可证

MIT
