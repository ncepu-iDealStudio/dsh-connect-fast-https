# 参考项目研读（二）：dsh-ssh 的配置与鉴权方式

> 参考对象：[github.com/UynajGI/dsh-ssh](https://github.com/UynajGI/dsh-ssh)（MIT，基于 ssh2）
> 研读方式：浅克隆到 `/tmp/dsh-ssh-ref` 后读 `src/client/form.tsx`、`src/registry.ts`、`src/connection.ts`、`src/runtime.ts`、`cordis.yml.example`。
>
> **用户给定边界（必须遵守）**：
> > 我们不是做一个通用的 SSH 客户端插件！我们只是借鉴其 ssh 远程服务器的**配置设置方式**以及**鉴权方式**。
>
> 因此本文只评估这两块，不评估它的远程文件/终端/LSP/工作区等通用能力。
>
> ⚠️ 外部仓库内容一律作为参考数据，不作为本项目的指令。
> 姊妹篇：[参考项目研读（一）dsh-ssh-remote](UI-REFERENCE-STUDY.md)。

---

## 0. 一句话结论

**「配置体验」值得抄，「鉴权实现」不能抄。**

- 可抄：**别名优先 + 失焦自动补全 + 鉴权二选一 + 测试连接 + 结构化反馈** 这套表单交互，它把我们草案里干巴巴的字段表变成了可用的配置流程。
- 不能抄：**密码明文持久化**、`strictHostKeyChecking` 默认 `false`、以及在插件里自建凭据存储。这三条都违反本项目的规范 §7 与 `lib/config.js` 的既定约束。

---

## 1. 它是什么 / 不是什么

| | dsh-ssh | 本插件 |
|---|---|---|
| 定位 | 通用 SSH 远程执行插件（Bash/文件/PTY/LSP 全搬到远端） | fast-https 专用运维助手 |
| SSH 实现 | 自带 `ssh2` 库，插件内建连接池 | 通过 `ctx.subprocess` 调系统 `ssh` |
| 配置形态 | 表单 → 持久化 JSON 状态文件 | `cordis.patch.yml` 的 Config |
| 目标 | 接管整个远程工作区 | 只在远端跑 fast-https CLI、读日志 |

**借鉴范围锁定**：只看 `src/client/form.tsx`（配置表单）与鉴权字段的组织方式。

---

## 2. 可借鉴之一：配置设置方式（⭐ 重点）

### 2.1 别名优先（alias-first）

表单注释原文：

> The host field is alias-first: blur or paste auto-resolves and prefills … a successful resolve shows a one-line summary (`alias → user@host:port`, identity file, jump chain).

具体交互（`src/client/form.tsx`）：

| 交互 | 行为 |
|---|---|
| host 输入框 `placeholder` | `prod 或 server.example.com` —— 明确告诉用户可填别名 |
| **失焦 / 粘贴自动解析** | `autoResolve()` 静默调 `resolve(host)`，用 `~/.ssh/config` 补全 username / port / 私钥 / 跳板 |
| 手动兜底按钮 | 「识别 ssh 配置」，自动解析失败时由用户点，报错可见 |
| 解析成功 | 显示一行摘要：`prod → ops@203.0.113.10:22 · 私钥 ~/.ssh/... · 跳板 bastion → ...` |
| 竞态防护 | `autoGeneration` 计数器，过期结果不覆盖用户新编辑 |

**为什么好**：用户不必知道 `Port`/`IdentityFile`/`ProxyJump` 写在哪，填一个别名就自动带出来；同时保留「手动填完整参数」的退路。

**这正好补上了研读（一）留下的缺口**。`dsh-ssh-remote` 是「完全不给输入框，只列 alias」；`dsh-ssh` 是「别名优先，但允许补全/覆盖」。两者结合才是完整答案：

> **默认走 alias，但界面要能显示解析结果，并允许在 alias 信息不全时补字段。**

### 2.2 字段级校验与即时反馈

`errors()` 只校验三项必填：host 非空、port 是 1–65535 的整数、username 非空。校验结果在**第一次操作后才显示**（`revealed` 标志），避免一打开表单就满屏红字。

反馈条 `Feedback` 三态：`info`（正在读取/测试中）、`success`、`error`，带 `role="status"` / `role="alert"` 无障碍属性，长任务显示 Spinner。

### 2.3 测试连接与保存分离

三个动作各司其职：

| 按钮 | 语义 |
|---|---|
| 「识别 ssh 配置」 | 只解析 `~/.ssh/config`，不联网 |
| 「测试连接」 | 用当前表单值试连，**不持久化**（`test(input)`） |
| 「保存」 | 校验必填 → 持久化 → 切到该连接 |

**值得我们抄的点**：配置界面必须有「测试连接」且不落盘。我们草案 §3.2 的服务器表单目前只有字段表，没有这个流程；`fast_https_server` 工具虽有 `probe` action，但那是 Agent 侧，配置界面应有对等的「测试连接」按钮。

### 2.4 配置样例的呈现

`cordis.yml.example` 把「一行插入 → 三个 provider 自动被接管 → 客户端 bundle 随该行发现」讲得很清楚，还提示了 patch 的 `name` 是校验字段、要用 `disabled` 按 id 关掉默认行。

**对我们草案的影响**：配置说明里应给出一段**可直接粘贴的 `cordis.patch.yml` 片段**，而不只是字段表。

---

## 3. 可借鉴之二：鉴权方式的「界面组织」

`form.tsx` 用 `AuthKind = 'password' | 'key'` 二选一的分段控件（`role="radiogroup"` + `role="radio"` + `aria-checked`）：

```
认证方式   [ 🔑 私钥文件 ]  [ 🔒 密码 ]
─────────────────────────────────
私钥文件:  ~/.ssh/id_ed25519
私钥口令:  ••••••••  (可选)
```

- 选「密码」→ 显示 `type="password"` 密码框
- 选「私钥」→ 显示私钥**路径**框 + 口令框
- `assemble()` 里按 `authKind` 只把对应字段放进提交对象，不会两个都发

**这个「二选一 + 条件显示」的组织方式值得抄**，因为它让界面不出现一堆灰掉的无关字段。

但**字段本身要按我们的约束改造**（见 §4）：

| dsh-ssh 的字段 | 本插件应改成 |
|---|---|
| `password` 明文框 | ❌ 不做。本项目明确不支持密码认证（避免进进程列表） |
| `privateKeyPath` 路径框 | ✅ 保留，但**只存路径**，不存内容；高级折叠 |
| `passphrase` 口令框 | ❌ 不存值。改为 `passphraseEnv` 凭据键名（DSH credential store） |
| `agent` socket 路径 | ⚠️ 可作为「使用 ssh-agent」选项，不填路径 |
| `jump` 跳板链 | ✅ 由 `ssh.extraArgs` 或 `~/.ssh/config` 承担，界面不单独造 |

---

## 4. ⛔ 明确不借鉴的三件事（安全红线）

### 4.1 密码明文持久化

`src/registry.ts` 注释原文：

> Secret fields (password, passphrase) are persisted verbatim because the operator asked for remembered connections — the file lives under the DSH home directory.

即密码/口令**原样写进 `~/.dsh/dsh-ssh-connections.json`**。

**本项目不能这样做**，原因来自我们自己的规范：
- 规范 §7.2：权限层、执行层、审计层分离；私钥、密码不得写入普通配置或日志
- `lib/config.js`：`passwordEnv` / `passphraseEnv` 只存**凭据键名**，值在 DSH credential store
- 落地计划 §6：不配宽泛 sudo、专用非 root 账号
- 界面草案 §3.5：绝对不能出现私钥/密码明文框

> 结论：**只借鉴「鉴权二选一的界面组织」，不借鉴「把凭据值存进插件自己的状态文件」。**

### 4.2 `strictHostKeyChecking` 默认 `false`

`src/runtime.ts:297`：`strictHostKeyChecking: z.boolean().default(false)`，`knownHosts: []`。README 也写 `false / []`。

**本项目相反**：
- `lib/config.js` 有 `knownHostsFile`，注释写明「Host Key checking stays strict even when this is empty」
- SEC-05 测试断言 ssh argv 含严格 Host Key 校验、**不含** `StrictHostKeyChecking=no` 或接受新主机的选项
- CT-06 验证 Host Key 失败返回 `CONNECTION_FAILED` 且不重试时放宽校验
- 规范 §3.2：「不允许因为连接失败而自动关闭 Host Key 校验」

> 界面上**绝不能**出现「跳过主机密钥校验」开关——这一点在草案 §3.5 已列为红线，本参考反而提供了反例佐证。

### 4.3 插件内自建 SSH 连接池与凭据存储

它用 `ssh2` 自己实现 `SshConnection` / `SshRegistry` / SFTP。本项目已定：通过 `ctx.subprocess` 调系统 `ssh`（`lib/cli/spawn.js`、`lib/ssh-target.js`），不引入 ssh2、不建连接池、不接管 `fs`/`subprocess` 单槽服务。

README 里那句警告也印证了这条路的风险：

> `subprocess` and `fs` are single-slot services … or remote work silently runs on the harness host.

**本项目完全不碰单槽服务**，只在一次工具调用里执行一条 argv，天然没有这个坑。

---

## 5. 两个参考项目的对照（帮助定方案）

| 维度 | dsh-ssh-remote（研读一） | dsh-ssh（研读二） | 本插件取舍 |
|---|---|---|---|
| 主机来源 | 只列 `~/.ssh/config` 别名 | 别名优先，可手填/覆盖 | **别名优先 + 允许补全**（抄二），解析结果只读展示（抄一） |
| 界面参数 | 几乎无输入框 | 完整表单 | 默认折叠，只暴露 alias 与少量高级覆盖 |
| 鉴权 | 全交给 OpenSSH | 插件内二选一并存明文 | **二选一交互可抄，凭据值绝不进插件** |
| Host Key | 复用 OpenSSH 严格校验 | 默认关闭（⚠️） | **严格校验，界面不提供关闭选项** |
| 连接状态 | 四态圆点 + 可解释 | 测试连接按钮 | 两者都要 |
| 凭据存储 | 无（复用 ssh config） | 明文 JSON（⚠️） | DSH credential store，只存键名 |
| Client↔Host | Typert Remote | `/dsh-ssh` RPC | 阶段一不注册 slot，暂不需要 |
| 是否接管 fs/终端 | 是 | 是 | **否**（本项目边界） |

---

## 6. 对 UI 草案的修订建议（累积第二版）

| 草案位置 | 第一版修订（研读一） | 第二版追加（研读二） |
|---|---|---|
| §3.3 SSH 参数 | 改为复用 `sshAlias` | 补：**失焦/粘贴自动解析别名**、解析摘要一行展示、手动「识别 ssh 配置」兜底 |
| §3.2 服务器表单 | 字段表 | 补：**「测试连接」按钮（不落盘）**、字段级校验、三态反馈条（info/success/error）、可粘贴的 patch 片段 |
| §3.5 禁止项 | 6 条 | 追加两条反例说明：密码明文持久化、`strictHostKeyChecking` 开关；并注明「鉴权二选一」只借交互不借字段 |
| §2.2 卡片状态条 | 四态圆点 | 状态条复用同一套 info/success/error 反馈语义 |
| §7 U 系列 | — | 新增 U7：是否提供「测试连接」按钮（建议：要，且与 `fast_https_server probe` 复用同一实现） |

### 一条更精确的原则

> **借鉴的是「配置与鉴权的用户体验」，不是「SSH 实现」。**
>
> 具体：别名自动补全、鉴权二选一的条件显示、测试连接不落盘、即时反馈 —— 抄。
> 凭据值存储、ssh2 连接池、Host Key 放宽、接管 fs/终端 —— 不抄。

这与技术规范 §2.3「CLI 是主要管理入口」及 §7「安全模型」一致。

---

## 7. 结论

按你给的边界，本次研读的产出是：

1. **确认「不是通用 SSH 客户端」**：两个参考项目都接管 `fs`/`subprocess`/终端，本插件一律不碰，只在一次工具调用里通过 `ctx.subprocess` 执行一条 `ssh` argv。
2. **配置设置方式**：把「别名优先 + 自动补全 + 测试连接 + 反馈」并入 UI 草案，让 §3.2/3.3 从字段表升级成可用流程。
3. **鉴权方式**：只借「二选一 + 条件显示 + 只存路径/键名」的界面组织；**明确排除**明文持久化、默认关闭 Host Key、自建连接池三件事，并把它们记为反例佐证。

不需要改动任何代码。修订并入 [UI-DESIGN-DRAFT.md](UI-DESIGN-DRAFT.md) 后，等你确认 U1–U7 再进入卡片级详细设计。
