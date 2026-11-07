# 架构

> ⚠️ **本文描述的是调研期探针实现**（2026-11-07 之前）。调研 fast-https 源码后，
> 其中若干设计已被推翻（见文末「已被推翻的设计」）。
>
> 当前有效的约束与方向见：
> - [需求清单与待决问题](REQUIREMENTS.md)
> - [无侵入约束下的能力边界](CAPABILITY-BOUNDARY.md)
> - [远程工作区设计要点](REMOTE-WORKSPACE.md)

## 目标

把「运维一台 fast-https Web 服务器」拆成 Agent 可组合的小动作，并保证同一套动作既能被对话调用，也能在将来被 Web UI 调用。

## 分层

```
┌─────────────────────────────────────────────┐
│ Agent（通过对话）                            │
└───────────────┬─────────────────────────────┘
                │ ctx.tools（fast_https_*）
┌───────────────▼─────────────────────────────┐
│ lib/tools.js    参数校验 + 结果渲染          │
└───────────────┬─────────────────────────────┘
                │
┌───────────────▼─────────────────────────────┐
│ lib/service.js  ServerRegistry 能力门禁      │
└───────────────┬─────────────────────────────┘
                │ Target 接口（lib/transport.js）
        ┌───────┴────────┐
┌───────▼──────┐  ┌──────▼───────┐
│ local-target │  │ ssh-target   │
│ ctx.fs       │  │ ctx.subprocess│
└──────────────┘  └──────────────┘
```

**为什么这样切。**

- 工具层必须薄。`defineTool` 的 `execute` 一旦塞进业务逻辑，Web UI 想复用就得复制一份，两份迟早不一致。
- `Target` 是唯一的传输抽象点。新增访问方式只需要再实现一个 `Target`，工具层和配置层不动。
  > ⚠️ 注意：这个抽象本身仍成立，但**具体的传输实现**需要重做——见文末「已被推翻的设计」。
- 能力门禁放在 `ServerRegistry` 而不是工具里。`requireCapability()` 在发起任何 IO 之前拒绝，因此「配置写权限没开」不会先连上服务器再失败。

## Target 契约

定义在 `lib/transport.js` 的 JSDoc typedef 里，要点：

| 成员 | 语义 |
|---|---|
| `probe(signal)` | 验证连接与两个根目录存在、可读。失败返回 `{ok:false, detail}` 而不是抛错——探活失败是可预期的常态 |
| `resolveRoot(root)` | 返回某个根的绝对路径，用于向用户展示 |
| `list(root, path, signal)` | 列出直接子项，`path` 相对该根 |
| `readFile(root, path, signal)` | 读取文本，超过 `maxReadBytes` 截断并置 `truncated` |
| `writeFile(root, path, text, signal)` | 覆盖写入，备份为 `<file>.dsh-backup` |
| `run(command, signal)` | 执行一条命令，返回 `{exitCode, stdout, stderr, timedOut}` |
| `commandFor(action)` | 由配置合成启停命令，**不接受自由输入** |

`capabilities` 四元组是能力门禁的依据：`readFiles` / `writeFiles` / `runCommands` / `lifecycle`。

### 路径约束

`assertContainedPath()` 是所有文件操作的唯一入口校验：

- 拒绝空串（列表操作里空串特判为「根本身」）
- 拒绝绝对路径
- 拒绝任何 `..` 段

这不是防御性冗余。SSH 模式的路径会拼进远端 shell 命令，一个 `..` 就能跑出配置目录；本地模式则会绕过 DSH 沙箱对目录的约束。两种模式必须用同一套判断，否则行为分歧本身就是漏洞。

### 生命周期命令合成

`lifecycleCommand()` 只接受三种 `manager`：

- `systemd` → `systemctl <action> <unit>`
- `docker` → `docker <action> <unit>`，`status` 特判为 `docker inspect --format '{{.State.Status}}'`
- `direct` → 用配置里显式写的 `startCommand` / `stopCommand` / `restartCommand` / `statusCommand`

`unit` 为空或 `manager` 为 `unknown` 时返回 `undefined`，工具层据此报「没有配置该项」。这样模型永远无法让插件执行任意命令。

## 两种传输

### local（`lib/local-target.js`）

走 `ctx.fs`，不走 `node:fs`。这是刻意的：`ctx.fs` 是 DSH 的沙箱边界，直接 `node:fs` 会绕开用户的沙箱策略与审批。命令执行走 `ctx.subprocess`，它会清除环境里的凭据与 `DSH_*` 变量。

### ssh（`lib/ssh-target.js`）

每条操作都翻译成一条远端命令，经 `ssh` 执行：

- `list` → `find <dir> -mindepth 1 -maxdepth 1 -printf '%y\t%s\t%T@\t%f\n'`
- `readFile` → `wc -c` 判大小，超限用 `tail -c`，否则 `cat`
- `writeFile` → `base64 -d > file`，内容经 base64 避免引号地狱和多次往返
- `probe` → `printf ok` 再逐个 `test -d`

默认 `BatchMode=yes`，所以需要交互的 host 会立刻失败而不是挂住。有凭据需求时改为允许交互——但当前版本对密码认证直接报错：把密码塞进 argv 会泄漏到进程列表，用 `sshpass` 又引入额外依赖。正确做法是私钥或 ssh-agent。

## 配置与装配

`cordis.patch.yml` 只插入一行，不带 `config`：服务器条目含凭据键名和机器相关路径，属于用户数据，应该由用户在 profile 的 patch 层维护，而不是硬编码进 bundle 的 patch。bundle 升级时不会覆盖用户的服务器列表。

`index.js` 的 `inject: ['tools']` 只声明必需服务；`fs` / `subprocess` / `credentials` 通过 `ctx.get()` 惰性解析。这样在缺少某服务的 profile 里插件仍能挂载（比如只有 tools 的极简组合），并在真正用到时给出明确错误，而不是 mount 阶段整体失败。

## 测试策略

| 文件 | 覆盖 |
|---|---|
| `test/plugin.test.js` | 纯函数：路径约束、命令合成、SSH argv、Config 默认值 |
| `test/local-target.test.js` | 真实临时目录上的 local 传输：列目录、截断读、备份写、越权拒绝 |
| `test/mount.test.js` | 用 stub ctx 真实调用 `apply()`，验证 4 个工具注册、卸载清理、参数校验、错误文案 |

`mount.test.js` 会真实经过 `defineTool` 的 schema 编译，所以工具声明写错会在这里失败，而不是等到用户安装时才发现。

## 待定

见 [REQUIREMENTS.md](REQUIREMENTS.md) 的待决问题。

## 已被推翻的设计

调研 fast-https `V1.5.0` 源码后，以下设计已确认是错的：

| 原设计 | 问题 | 正确方向 |
|---|---|---|
| 预留 `apiBaseUrl` / `apiTokenEnv`，设想接 HTTP API | **fast-https 没有 HTTP 管理 API**，且已排除新增（D5） | 删除这两个字段 |
| 自己合成 `systemctl` / `docker` 命令 | fast-https 有完整 CLI | 改为调用 `fast-https start/stop/reload/status` |
| 要求用户手填 `configDir` / `logDir` | 有 `config path --json` | 自动发现，并二次修正 `log_root` |
| 整份覆盖写配置 | 配置是 JSONC，会丢注释 | 字段级修改（`jsonc.PatchMember` 范式） |
| 假设能拿到活动连接数/时延 | 无计数出口 | **接受做不到**，用日志近似并标注精度 |
