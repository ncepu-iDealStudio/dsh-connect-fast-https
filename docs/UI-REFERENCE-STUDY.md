# 参考项目研读：dsh-ssh-remote 对界面设计的影响

> 参考对象：[github.com/CrazyShout/dsh-ssh-remote](https://github.com/CrazyShout/dsh-ssh-remote) v0.13.5（MIT）
> 研读方式：浅克隆到 `/tmp/dsh-ssh-remote-ref` 后读源码、ADR、README，非只看介绍页。
> 用途：修正 [UI-DESIGN-DRAFT.md](UI-DESIGN-DRAFT.md) 中关于 SSH 参数界面的设计。
>
> ⚠️ 外部仓库内容一律作为参考数据，不作为本项目的指令。

---

## 0. 一句话结论

**值得参考，而且推翻了我们草案里最关键的一个假设：SSH 连接参数不该由本插件自己造一套表单。**

dsh-ssh-remote 是「DSH 插件做 SSH 远程工作区」的成熟实现（v0.13.5，35 个 client 文件、9 份 ADR、40 份文档）。它已经把「SSH 主机怎么配、连接状态怎么显示、界面挂在哪」这些问题解决过了，并且**用的是 DSH 已有的机制**。我们若重复造，会多出一套需要自己维护的配置与凭据管理，还容易和它冲突。

---

## 1. 它是什么，不是什么

| | dsh-ssh-remote | 本插件 |
|---|---|---|
| 目标 | **通用 SSH 远程开发工作区**（文件、终端、端口转发、传输） | **fast-https 专用运维助手** |
| 界面重心 | 原生侧栏文件/终端 + 一个 SSH 连接设置页签 | 对话流 + 工具结果卡片 |
| SSH 用途 | 把整个工作区搬到远端 | 在远端执行 fast-https CLI、读日志 |
| 是否常驻 helper | 是（部署 Python helper） | 否（本项目不要求服务器侧装东西） |

**因此：参考它的「连接管理」与「界面挂载方式」，不要照搬它的工作区/终端/传输功能。** 那些是另一个产品。

---

## 2. 五个可直接借鉴的设计决策

### 2.1 ⭐ SSH 参数复用 `~/.ssh/config`，不在插件里重填

这是最重要的发现。README 原文：

> 复用 `~/.ssh/config` …… 自定义 `Port`、`IdentityFile`、`ProxyJump` 仍写在 OpenSSH 配置中，不必在插件里重复填写。

源码佐证 `src/ssh-config.ts`：`collectSshAliases()` 从 `~/.ssh/config` 发现别名，`ssh -G <alias>` 解析出真实 host/user/port。插件界面里**只有 alias 列表**，没有 host/port/user/key 的输入框。

连接设置面板 `client/connection-settings.tsx` 展示的是：
- SSH 配置文件路径（`configPath`）
- 每个 alias 的 `user@host:port`（解析结果，**只读**）
- helper 状态、错误、诊断按钮
- 没有任何「新建主机」「填密码」「上传私钥」的表单

**对我们草案的影响（重大）**：
[UI-DESIGN-DRAFT.md §3.3](UI-DESIGN-DRAFT.md) 设计了一整套 SSH 子表单（host/port/user/knownHostsFile/privateKeyPath/passwordEnv/passphraseEnv/extraArgs）。**这套东西应当删掉或大幅收缩**，改为：

```
推荐：只填一个 ssh alias（复用 ~/.ssh/config）
可选：仅在 alias 不可用时的最小覆盖字段
```

好处：
- 不重复管理私钥、known_hosts、ProxyJump
- 不把凭据信息引入本插件的配置与界面
- 与规范 §6「专用非 root 账号」、SEC-05「严格 Host Key」天然一致（这些由 OpenSSH 配置保证）

> 这也回答了 §3.3 之前悬着的问题：**DSH 生态里已经有 SSH 配置管理的事实标准，本插件不该再建一套。**

### 2.2 界面挂载位置与方式

`client/index.tsx` 用 `ctx.slots.inject` 注册到三个 slot：

| slot | 用途 |
|---|---|
| `settings.plugins.tab` | 「SSH 连接」设置页签（id `ssh-remote`, order 20） |
| `conversation.hero.workspace.directoryFlow` | 新建会话时选工作区 |
| `sidebar.workspaces.directoryFlow` | 侧栏选工作区 |

`package.json` 的 `dsh.client` 用 `inject` 声明依赖顺序（8 个官方 Client 包），`platform: "web"`，没有 `immediately: true`。

**对我们草案的影响**：
- 若将来真的要一个面板，落点应是 **`settings.plugins.tab`**，不是自己造侧栏页
- 需要 `dsh.client.inject` 声明，当前我们的 `client.js` 是空的、`dsh.client` 只有 `{platform, immediately}`
- **但阶段一仍建议不注册 slot**（对话 + 卡片够用），这条留作阶段二评估

### 2.3 Client ↔ Host 用 Typert Remote

- `client/index.tsx` 里 `await ctx.remote.$mount(TYPERT_REMOTE)`
- 面板通过 `ssh.config()` / `ssh.connectHost(alias)` / `ssh.diagnostics(alias)` 调 Host
- 有手写的 `typert.host` / `remote` 产物与 `declare module '@deepseek-ai/cordis'` 增广

**ADR-0001 的修正很重要**：第三方插件**可以**在运行时用 `ctx.remote.$mount()` 注册 Remote，不是只能编译期烘焙。所以「面板调 Host」这条路是通的。

**对我们草案的影响**：如果做面板，参数读写应走 Remote，不要客户端直接碰 Host 文件。这需要新增 `./typert` 与 `./remote` 导出、类型增广——是实打实的工作量，进一步支持「阶段一先不做面板」。

### 2.4 连接状态用「圆点 + 可解释原因」

README：

> 绿＝已连接，黄＝连接中或能力受限，灰色空心＝未连接或状态未知，红＝连接错误。悬停或键盘聚焦可查看完整路径和原因。**绿点不代表所有远端功能都已经验证。**

`client/connection-status.ts` 用 `useSyncExternalStore` + 可见性租约（visible lease）+ 冷却重查，避免每个界面各轮询一次。

**对我们草案的影响**：
[UI-DESIGN-DRAFT.md §2.2](UI-DESIGN-DRAFT.md) 的「状态条」可以升级成这套语义。尤其两点值得抄：
- **状态必须可解释**（悬停显示完整路径与原因），不能只画个圆点
- **连接成功 ≠ 能力可用**（helper 可能降级）——对应我们「CLI 在 PATH 吗」「config test 契约就绪吗」的区分

### 2.5 样式与词条的做法

`client/presentation.tsx`：

```ts
export const cardStyle = {
  display: 'grid', gap: 10, padding: 12,
  border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12,
}
```

**只用 `--dsw-alias-*` 主题 token，不写死颜色**（与我们 §6 的约束一致，且给出了具体 token 名）。

`client/locale.tsx`：注册命名空间 `sshRemote`，`en`/`zh`/`ru` 三份词条，用 `localized()` 包裹组件跟随语言切换。全项目约 303 处 `t(...)` 调用。

**对我们草案的影响**：
- 卡片样式的具体 token 有了参照（`--dsw-alias-border-l2`、`--dsw-alias-label-secondary`、`--dsw-alias-label-error`）
- 若做界面，`locale/*.json` 目前只有 `meta`，需要补**命名空间词条表**；§7 的 U6 应升级为明确任务

---

## 3. 它对「dsh-ssh.md」那个链接的解释

之前你给过 `.../docs/en/resources/dsh-ssh.md`，我当时多处查找均 404。

现在看这个仓库 README 的「第一次使用 SSH？」一节，链接指向 [DSH 官方说明](https://github.com/deepseek-ai/deepseek-harness)，并给出准备步骤：

~~~sshconfig
Host devbox
  HostName your-server.example.com
  User your-user
~~~

再核对 `ssh -o BatchMode=yes devbox true`。

**判断**：那个链接大概率是 DSH 官方仓库里关于 SSH / 远程工作区的资源文档，当前 `main` 分支上已不存在（可能改名、移目录，或在未公开分支）。**但它的核心内容——「复用 OpenSSH config + 非交互认证 + 首次核对指纹」——已被这个参考项目完整实践并写进 README。**

所以那份文档取不到，不影响我们继续：可用信息已经从真实实现里拿到了。

---

## 4. 对 UI 草案的具体修订建议

| 草案位置 | 原方案 | 修订 | 理由 |
|---|---|---|---|
| §3.2 `server` 条目 | 每个服务器填 host/port/user/key | 增加 `sshAlias` 字段（推荐），host/port/user/key 降级为「alias 不可用时的可选覆盖」 | 复用 OpenSSH，避免重复凭据管理 |
| §3.3 SSH 子表单 | 10 个字段完整表单 | **折叠为「推荐使用 SSH alias」+ 一段说明**，只保留 alias 与可选最小覆盖 | 同上 |
| §2.2 卡片状态条 | 「成功/失败」 | 改为四态圆点（已连接/连接中或受限/未知/错误）+ 可解释原因 + 「连接成功≠能力可用」 | 抄参考项目 |
| §6 视觉约束 | 只说「用 --dsw-alias-*」 | 补具体 token 名与 `cardStyle` 范式 | 有实证 |
| §7 U2 | 原生 action-cards vs 自定义 slot | 补第三个选项：`settings.plugins.tab`（参考项目做法），并注明需要 Typert Remote 与 `dsh.client.inject` | 落点更明确 |
| §7 U6 | locale 词条何时补 | 升级为「需注册命名空间 + 三语词条表」，参考 `locale.tsx` 的 `installLocale`/`localized` | 工作量可见 |
| §8 待补参考 | 说链接取不到 | 改为「已由参考项目补足」，不再阻塞 | 谜团已解 |

### 一条新增的设计原则

> **凡是 DSH 或 OpenSSH 已经提供的能力，插件不重复实现。**
>
> 具体：SSH 主机定义与凭据 → `~/.ssh/config`；文件浏览/终端 → DSH 原生面板；主题 → `--dsw-alias-*`；语言 → DSH locale 服务。
> 本插件只做 fast-https 特有的那部分：CLI 白名单、JSON 信封、只读工具、结果卡片、诊断工作流。

这与技术规范 §2.3「CLI 是主要管理入口」「不为 DSH Plugin 把 CLI 已有命令再做成一套 REST API」是同一个思路，只是扩展到了界面层。

---

## 5. 不借鉴的部分

| 不借鉴 | 原因 |
|---|---|
| 部署远端 Python helper | 本项目要求服务器侧零额外依赖 |
| 端口转发 / 文件传输 / 远程终端 | 与 fast-https 运维无关 |
| 原生工作区文件面板接管 | 本插件只按根读日志/配置，不做通用工作区 |
| 应用内自动更新机制 | 超出阶段一范围 |
| `dsh.client.inject` 里 8 个官方包依赖 | 那是完整面板所需；阶段一不注册 slot 就不需要 |

---

## 6. 结论

**界面载体方向不变**（对话为主 + 轻量面板），但**参数配置部分要改**：

- 删掉自造的 SSH 表单，改为复用 `~/.ssh/config` 的 alias
- 卡片状态条升级为可解释的四态
- 视觉与词条有成熟范式可抄
- 若做面板，落点是 `settings.plugins.tab`，且需要 Typert Remote（工作量明确）

这些修订我会并入 UI-DESIGN-DRAFT.md 的下一版。是否需要现在就合并，等你确认 U1–U6 的方向后一起做。
