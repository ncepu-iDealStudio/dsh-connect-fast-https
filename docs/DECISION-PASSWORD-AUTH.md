# 决策记录：这一版改用「手工配置 + 操作系统用户名/密码」

> **状态：新决策，待落实到设计与代码。本文只做记录与影响分析，不改实现。**
> 决策时间：2026-11-09
> 关联：[UI-DESIGN-DRAFT.md](UI-DESIGN-DRAFT.md) §3.2/§3.3/§3.5、[研读二](UI-REFERENCE-STUDY-2.md)、
> [技术设计与开发规范](fast-https-DSH-Plugin技术设计与开发规范.md) §3.2/§7、[开发落地计划](fast-https-DSH-Plugin开发落地计划.md) §4 步骤 2。

---

## 1. 决策原文与含义

> 我们一定需要通过插件，**手工配置好远程 fast-https 服务器的 SSH 访问地址和用户名、密码**（这一版先用服务器操作系统的用户名和密码）；
> 然后才可以使用这个插件，通过 AI 对话的方式，结合定义好的技能，实现对服务器的操作和管理。

拆成四条可执行的约束：

| # | 约束 | 含义 |
|---|---|---|
| C1 | **手工配置是前置条件** | 先在插件界面/配置里把服务器填好，才能开始对话管理。不支持「对话中临时连一台没配过的机器」 |
| C2 | **配置项 = 地址 + 用户名 + 密码** | 三样都要，界面上要有对应输入 |
| C3 | **这一版用操作系统账号密码** | 不走密钥、不走 ssh-agent、不走凭据键名；用 OS 用户的明文口令做 SSH 认证 |
| C4 | **之后通过 AI 对话 + 预定义 Skill 操作** | 配置完成后，所有运维动作由模型结合 `skills/` 里的 Skill 驱动工具完成 |

**这确立了产品的两段式流程：**

```
阶段 A（人工，一次性）          阶段 B（对话，日常）
┌──────────────────────┐      ┌────────────────────────────┐
│ 界面填：              │      │ 管理员：「查一下 502」       │
│  · host / port        │ ───► │  → Skill 选择工具            │
│  · username           │      │  → 工具用已存凭据连服务器     │
│  · password           │      │  → 结果卡片 / 诊断回答        │
│  · [测试连接] [保存]   │      └────────────────────────────┘
└──────────────────────┘
  没有这一步，阶段 B 不启动
```

---

## 2. ⚠️ 这与既有约束的冲突（必须显式承认）

这个决策**推翻了当前代码与设计文档里的三条设定**。不写清楚，后面实现会自相矛盾。

| 既有约束 | 出处 | 冲突性质 |
|---|---|---|
| 「密码认证不支持，声明 `passwordEnv` 直接报错」 | `lib/ssh-target.js` `passwordAuthError()`；`test/plugin.test.js` 有一项断言 | **直接推翻**：这一版必须支持密码 |
| 「不应在配置文件中直接保存 SSH 密码或私钥」「不允许将私钥、密码写入普通配置文件或日志」 | 技术规范 §3.2、§6.2（行 256、721） | **需要重新界定**：密码要存，但存在哪、怎么保护 |
| 「私钥和口令只通过现有凭据引用进入 ssh；配置、日志、工具结果里不写私钥内容」 | 落地计划 §4 步骤 2（行 172） | **部分推翻**：口令不再只是引用，需要真实值传给 ssh |
| 界面草案 §3.5「绝对不能出现私钥、密码、Token 的明文输入框」 | [UI-DESIGN-DRAFT.md](UI-DESIGN-DRAFT.md) §3.5 | **直接推翻**：密码框必须有（但要做遮罩） |
| 研读二 §4.1 把「密码明文持久化」列为不可借鉴的反例 | [UI-REFERENCE-STUDY-2.md](UI-REFERENCE-STUDY-2.md) §4.1 | **决策优先级更高**：用户明确要求这一版用密码 |

> **结论：这是产品决策变更，不是 bug。** 既有文档里"禁止密码"的条款需要按本文修订，代码里的 `passwordAuthError` 与对应测试需要移除或改写。

### 但有一条不能让步

规范 §7 的**注入防护、命令白名单、审计不记凭据**仍然有效，与本决策不冲突：
- 密码不进 argv、不进日志、不进工具结果、不进审计记录
- 参数仍按白名单拆成独立 argv 元素
- 高风险操作仍需独立授权（G2）

---

## 3. 技术可行性（已实测核实）

### 3.1 系统 `ssh` 不接受命令行密码

当前实现走 `ctx.subprocess` 调系统 `ssh`（`lib/cli/spawn.js`）。实测：

```
ssh -h  → 选项里没有任何 -password / --password 参数
ssh -G  → passwordauthentication yes / numberofpasswordprompts 3
```

`ssh` 的密码只从 **tty** 或 **`SSH_ASKPASS` 程序**读取。而且当前 `lib/ssh-target.js` 用 `BatchMode=yes`，会**主动禁用**密码提示。

### 3.2 可行路径：SSH_ASKPASS + 临时文件

OpenSSH 标准机制（本机 OpenSSH_10.2p1 已确认支持 `SSH_ASKPASS_REQUIRE`）：

```
1. 插件把密码写进一个 0700 的临时 askpass 脚本（只输出密码到 stdout）
2. 设置环境变量：
     SSH_ASKPASS=<临时脚本路径>
     SSH_ASKPASS_REQUIRE=force      # 即使有 tty 也强制走 askpass
     DISPLAY=:0                     # ssh 要求有 DISPLAY 才读 askpass
3. ssh 参数：
     -o BatchMode=no               # 允许交互认证
     -o PreferredAuthentications=password
     -o PasswordAuthentication=yes
     -o NumberOfPasswordPrompts=1  # 密码错就立刻失败，不反复提示
     -o StrictHostKeyChecking=yes  # ⚠️ 严格校验不能关
4. 命令结束（无论成败）立即删除临时脚本
```

`ctx.subprocess.spawn()` 支持 `env` 覆盖（落地计划/DSH 文档已确认），因此这条路在当前架构里可行，**不需要引入 `ssh2` 或 `sshpass`**。

> 注：`sshpass` 本机未安装，且会新增外部依赖；askpass 是 OpenSSH 自带能力，更合适。

### 3.3 三条必须守住的实现约束

| # | 约束 | 原因 |
|---|---|---|
| T1 | **密码绝不进 argv** | `ps` 对同机其他用户可见。askpass 走环境变量 + 文件，不进命令行 |
| T2 | **askpass 脚本 `0700`、用完即删、内容不落日志** | 临时文件里是明文密码，生命周期必须最短 |
| T3 | **`StrictHostKeyChecking=yes` 保持开启** | SEC-05/CT-06 的既有要求；不能为了方便连上而关掉 |

---

## 4. 密码存哪里：**D1 已定 = P1（DSH credential store）**

> ✅ **决策（2026-11-09）**：采纳 P1。C3 要求"手工配置密码"，密码值存入 DSH credential store，配置里只保留键名。

C3 要求"手工配置密码"，但没说存哪。三个候选与最终取舍：

| 方案 | 做法 | 优点 | 风险 | 结论 |
|---|---|---|---|---|
| **P1 DSH credential store** | 配置里只写 `passwordEnv` 键名，密码值存 `ctx.credentials`；运行时 `resolve()` 取出喂给 askpass | 密码不进 `cordis.patch.yml`、不进 git、可轮换、已有基础设施 | 需要界面提供「写入凭据」的入口，比直接存配置多一步 | ✅ **采纳** |
| P2 插件自己的加密状态文件 | 参考 `dsh-ssh` 的 JSON 状态文件，但加密 + `0600` | 表单里直接填、体验最顺 | 要自己实现加密与密钥管理；研读二已指出明文持久化的风险 | ❌ 不采纳 |
| P3 直接写 `cordis.patch.yml` | 密码明文进配置文件 | 最简单 | patch 常被提交到 git、会被 `--dump-config` 打印、违背规范 §7 | ❌ 不采纳 |

### 4.1 P1 的完整数据流（已核实 API）

核实来源：`@deepseek-ai/dsh-credentials` 的 README 与 `lib/types/index.d.ts`（DSH 0.2.2-rc.1）。

```
阶段 A · 保存（人工，一次性）
  界面填 password 明文
      │
      ▼
  ctx.credentials.set(credentialRef(key), value)
      │  key 是 POSIX shell 标识符，建议由 server.id 派生，例如：
      │  FAST_HTTPS_PROD_PASSWORD
      ▼
  config.servers[].ssh.passwordEnv = "FAST_HTTPS_PROD_PASSWORD"
      （配置里只有键名，没有值；不进 git、不会被 --dump-config 打印）

阶段 B · 每次连接（日常，AI 对话驱动）
  const hit = await ctx.credentials.resolve(credentialRef(key))
      │  → { value, source } | undefined
      ▼
  把 value 写进 0700 的临时 askpass 脚本
      ▼
  spawnCollected({ env: { SSH_ASKPASS, SSH_ASKPASS_REQUIRE, DISPLAY }, argv })
      ▼
  命令结束 → 删除临时脚本
```

**四条必须遵守的实现约束**（来自已核实的类型契约）：

| # | 约束 | 依据 |
|---|---|---|
| P1-1 | **每次操作重新 `resolve()`，绝不缓存密码值** | `CredentialProvider.resolve()` 文档原文：*"consumers re-resolve at each operation and must not cache across operations — that per-operation read is what makes a changed credential reach the next operation without a restart"*。这样轮换密码后下一次操作立即生效 |
| P1-2 | 键名必须能被 `credentialRef()` 接受（POSIX shell 标识符） | 类型签名 `credentialRef(value: string): CredentialRef`；建议 `FAST_HTTPS_<ID>_PASSWORD` |
| P1-3 | `set()` 拒绝空值；删除用 `unset()`（对不存在的键是 no-op） | 类型契约；界面「清除密码」用 `unset` 而不是写空串 |
| P1-4 | 界面用 `describe()` 判断「是否已配置」，**它不返回值** | `describe()` → `{ configured, source?, writable }`；所以密码框不回显已存值，只显示「已配置 / 未配置」 |

**额外核实**：`ctx.subprocess.spawn()` 的 spec 支持 `env`（`SubprocessSpawnSpec.env?: NodeJS.ProcessEnv`），而当前 `lib/cli/spawn.js` **尚未传 `env`** —— 这是 P1 + askpass 落地时必须补的一处。

> 这一版 P1 的最小形态：界面填密码 → `ctx.credentials.set()` → 配置写键名 → 连接时 `resolve()` → askpass → 用完即删。

---

## 5. 对界面设计的影响

### 5.1 必须新增/修改的界面元素

| 位置 | 变更 |
|---|---|
| §3.2 服务器条目 | `mode: ssh` 时，**host / port / username / password 四项变为必填且可见**（不再是高级折叠） |
| §3.3 SSH 子表单 | 「复用 `~/.ssh/config` alias」降级为**可选加速**（填别名自动补全 host/user/port），不再是默认路径 |
| 新增 | **密码输入框**：`type="password"`、遮罩、可切换显示、不回显已存值 |
| 新增 | **「测试连接」按钮**（U7）：用当前值试连、不落盘、反馈 info/success/error |
| 新增 | **「保存」按钮**：校验四项必填 → `ctx.credentials.set(credentialRef(key), password)` → 配置里只留 `passwordEnv` 键名（D1/P1） |
| 新增 | **凭据状态提示**：用 `describe()` 显示「已配置 / 未配置」，**不回显已存值**（P1-4） |
| 新增 | **「清除密码」**：调 `ctx.credentials.unset(ref)`，不写空串（P1-3） |
| §3.5 禁止项 | 删除「密码明文输入框」一条；保留「密码不进 argv / 不进日志 / 不进审计 / 不记明文到配置」 |
| 状态条 | 四态圆点沿用；新增「凭据未配置」作为独立提示态 |

### 5.2 配置表单的最终形态（这一版）

```
┌─ 服务器配置 · 新增 / 编辑 ──────────────────┐
│ 名称 label        [生产机]                   │
│ 模式 mode         ○ local   ● ssh           │
│ SSH 别名(可选)    [prod]      [识别 ssh 配置] │  ← 填了自动补全下面三项
│ ─────────────────────────────────────────── │
│ 地址 host *       [203.0.113.10]            │
│ 端口 port *       [22]                      │
│ 用户名 username * [fasthttps-ops]           │
│ 密码 password *   [••••••••]  [显示]         │
│ ─────────────────────────────────────────── │
│ 高级（折叠）：knownHostsFile / extraArgs /  │
│              cliPath / connectTimeoutSecs   │
│ ─────────────────────────────────────────── │
│ 状态：● 未测试                               │
│ [识别 ssh 配置] [测试连接]      [取消] [保存] │
└─────────────────────────────────────────────┘
```

**「测试连接」是这一版的关键按钮**：C1 要求"先配好才能用"，用户需要一个明确信号确认配对了。它与 `fast_https_server probe` 应复用同一实现（U7）。

### 5.3 引用边界仍然成立

你上一轮强调的「不做通用 SSH 客户端」**依然有效**：这里的表单只服务于「连上 fast-https 服务器」，不提供工作区浏览、终端、端口转发、文件传输等通用能力。

---

## 6. 对代码的影响（仅列出，不在本阶段实现）

| 文件 | 需要的改动 | 原因 |
|---|---|---|
| `lib/ssh-target.js` | 移除 `passwordAuthError()` 的拒绝分支；`sshArgv` 增加 `BatchMode=no` + `PreferredAuthentications=password` + `NumberOfPasswordPrompts=1`；新增 askpass 临时文件的创建/清理 | C3 |
| `lib/cli/spawn.js` | `spawn()` 的 `env` 传入 `SSH_ASKPASS` / `SSH_ASKPASS_REQUIRE` / `DISPLAY` | 3.2 |
| `lib/config.js` | `ssh.user` 不再是「空且必须显式填」的语义；`passwordEnv` 从「引用」变为「这一版的必需项」（存 credential store 的键名） | C2/C3、D1 |
| `lib/service.js` | 每次连接前从 `ctx.credentials.resolve(credentialRef(key))` 取值（**不缓存**），注入 target；`describe()` 供界面判断配置状态 | D1、P1-1/P1-4 |
| `lib/cli/spawn.js` | ① `spawn()` 的 `env` 传入 `SSH_ASKPASS` / `SSH_ASKPASS_REQUIRE` / `DISPLAY`；② 支持传入一个「临时 askpass 文件」的创建/清理钩子 | 3.2、4.1 |
| 新增 `lib/cli/askpass.js`（建议） | 创建 `0700` 临时脚本（内容只输出密码）、返回路径、提供 `cleanup()`；保证命令结束/异常都删除 | T2 |
| `test/plugin.test.js` | 删除「密码被拒绝」断言，改为「密码走 askpass、不进 argv」 | 冲突表 |
| `test/security.test.js` | 新增 SEC-08：密码不出现在 argv / 日志 / 工具结果 / 审计 | T1/T2 |
| `test/contract.test.js` | 新增：密码错时 `NumberOfPasswordPrompts=1`，不反复重试 | 3.2 |
| `docs/*` 多处 | 修订「禁止密码」条款，标注本决策 | 冲突表 |

> ⚠️ **不要现在改代码。** 本阶段先确认 P1/P2/P3 与设计方向；实现另开任务。

---

## 7. 决策状态

| # | 问题 | 结论 |
|---|---|---|
| **D1** | 密码存哪（P1/P2/P3）？ | ✅ **已定：P1 DSH credential store**（2026-11-09 用户确认）。完整数据流与四条实现约束见 §4.1 |
| D2 | 是否接受「复用 OpenSSH alias 降级为可选加速」？ | 待确认。建议接受：alias 只用来自动补全，四项必填仍要可见 |
| D3 | 密码错误时是否允许重试？ | 待确认。建议不允许自动重试；提示用户回去改密码（避免锁定账号） |
| D4 | 严格 Host Key 校验在这版是否保持？ | 待确认。建议**保持**，界面不给关闭选项 |
| D5 | 是否现在就修订既有文档里的「禁止密码」条款？ | 待确认。建议先出本决策记录，等实现时统一修订，避免文档来回改 |
| D6 | 凭据键名由谁生成？ | 待确认。建议由 `server.id` 派生为 `FAST_HTTPS_<ID>_PASSWORD`，界面自动生成、可覆盖 |
| D7 | 「测试连接」时密码是否已写入 store？ | 待确认。建议**测试不写 store**（沿用 U7「不落盘」），只有「保存」才 `set()` |

> D1 已闭环。剩下 D2–D7 不阻塞设计方向，可在实现前一次性确认。

---

## 8. 一句话总结

> **这一版的产品流程定为：先人工在界面配好「地址 / 用户名 / 密码」并测试连通 → 之后才由 AI 对话结合 Skill 驱动运维。**
>
> 技术上用 OpenSSH 的 `SSH_ASKPASS` 传密码（不进 argv、临时文件用完即删、严格 Host Key 不关）。
> 密码值存 **DSH credential store**，配置里只留 `passwordEnv` 键名，每次连接重新 `resolve()` 以便轮换即时生效（D1 = P1）。
> 这会推翻当前「密码认证不支持」的代码与文档条款，属于**有意的产品决策变更**，需在设计定稿后统一修订。
