# 远程工作区设计要点

> **状态（2026-11-09）**：SSH 通道仍然成立：目标机不安装 DSH，路径必须在目标机上发现，Host Key 必须严格校验。D5 已废止。插件不再把「读写正式配置文件、发信号」当作管理手段；查询和启停走 CLI，可能需要回滚的变更走 Management API。下文第 1 节里「读写配置、发信号」是探针期范围，以 [开发落地计划](./fast-https-DSH-Plugin开发落地计划.md) 为准。

> 前提：插件通过本地工作区或远程工作区到达 fast-https。
> 本文讨论远程工作区必须满足什么、有哪些坑。

---

## 1. 远程工作区的定义

目标机上跑着 fast-https，但 DSH 在另一台机器上。插件需要：

1. 执行 `fast-https` CLI（查询、检查、服务启停）
2. 调用 Management API（可能需要回滚的变更，以及 CLI 没有的 Runtime）
3. 在字节上限内读取日志

正式配置由 Management API 落盘。插件不经 SSH 直接改写配置文件，也不把发信号当作另一套生命周期管理。

**关键约束**：目标机上不安装 DSH。远程通道使用目标机已有的 SSH。正式配置不由插件经 SSH 直接改写。

---

## 2. 好消息：fast-https 是静态编译

`build/goreleaser.yaml` 全部使用 `CGO_ENABLED=0`，产物是单二进制：

| 平台 | 架构 |
|---|---|
| linux | amd64, arm64 |
| darwin | amd64, arm64 |
| windows | amd64 |

**含义**：无运行时依赖，可以直接 `scp` 一个二进制到远端执行，不需要在远端装 Go 或任何库。

> 但注意：这**不意味着**应该把二进制拷过去。目标机上本就应该装好了 fast-https（否则它怎么在跑？）。拷二进制只在"本地校验配置"这类场景有意义，且会带来版本不一致风险。

---

## 3. 坑一：pid 文件与信号

`reload` / `stop` / `status` 的机制（`cmd/commands.go`）：

```
读 pid 文件 → os.FindProcess(pid) → 发信号（SIGINT 重载 / SIGTERM 停机）
```

**推论**：

- pid 文件路径必须与**正在运行的进程**一致。`config path --json` 给出的 `pid` 是权威来源。
- 通过 SSH 执行时，命令必须在**目标机的同一命名空间**里跑——容器场景要 `docker exec` 进去，不能只连宿主。
- 发给进程的信号需要**相同用户权限**。root 起的进程，普通用户发不了信号。

**设计要求**：远程执行不能简单 `ssh host 'fast-https stop'`，必须先确认 pid 文件路径与进程归属。

---

## 4. 坑二：路径发现必须在目标机上做

不能这样：

```
❌ 本地跑 fast-https config path --json，拿到的却是本地路径
```

必须：

```
✅ ssh host 'fast-https config path --json'
```

原因：路径由**编译期 build tag** 决定（`/etc/fast-https` vs `./config`），远程主机装的可能是另一种布局。

**而且**：`config path` 输出的是**布局默认路径**，不读配置里的 `log_root`。

已核对源码 `cmd/config_path.go` `ResolvePaths()`：

```go
Log: toAbs(config.DEFAULT_LOG_ROOT)   // 用的是常量，不是配置值
```

文档自己也承认这点：

> `log` 是当前布局的默认日志目录；配置里写了 `log_root` 时以配置为准，控制面可读取配置文件同名字段覆盖本值。

**设计要求**：拿到 `config path` 结果后，必须再读配置文件的 `log_root` 做二次修正。同理，`http.include` 也必须自己解析——它决定了站点文件在哪。

---

## 5. 坑三：站点文件位置不固定

`http.include` 默认 `./conf.d`，但可配置为任意目录或单文件列表：

```json
"http": {
  "include": ["./conf.d", "/opt/shared/sites/api.json"]
}
```

**设计要求**：定位站点文件必须**解析主配置的 `include`**，不能硬编码 `conf.d/`。

---

## 6. 坑四：权限

`docs/usage.md` 原文：

> `/etc/fast-https/`、`/var/log/fast-https/` 归 root 所有，手工执行 `start` / `reload` 要用 `sudo`，普通用户会因为写不了日志而失败。

远程场景下三个选择：

| 方案 | 说明 | 风险 |
|---|---|---|
| SSH 以 root 登录 | 最简单 | 高危，且多数云厂商默认禁用 root 登录 |
| SSH 普通用户 + sudoers | 需在目标机配 sudoers 放行 `fast-https` | 需一次性人工配置 |
| 专用运维用户 | 给该用户 `/etc/fast-https`、`/var/log/fast-https` 的读写 | 相对安全，仍需人工配置 |

**建议**：文档明确要求"专用运维用户 + 最小 sudoers 规则"，插件在权限不足时给出**具体的 sudoers 配置示例**，而不是笼统报"权限不足"。

---

## 7. 坑五：SSH 的交互性

`ssh` 默认可能在以下情况阻塞：

- 主机密钥未收录（`StrictHostKeyChecking`）
- 私钥需要口令
- 密码认证提示

**设计要求**：

- 非交互模式（`BatchMode=yes`）是默认，让需要交互的情况**快速失败**而不是挂住
- `StrictHostKeyChecking=accept-new` 首次自动收录，但要在文档里说明
- 私钥口令走凭据存储，**不进命令行**
- 密码认证不支持（理由见 [配置参考](CONFIGURATION.md#密码认证)）

---

## 8. 坑六：日志读取的体量与轮转

- fast-https 日志**无内置轮转**，明确交给 logrotate
- 生产环境 `access.log` 可能非常大

**设计要求**：

- 永远不整文件读取，用 `tail -c N` 或按行尾扫描
- 必须处理"读到一半文件被轮转/截断"（inode 变化或大小回退）
- 远程读取要考虑带宽：先 `wc -c` 判大小，再决定读多少

---

## 9. 坑七：远程与本地行为一致性

两种模式必须语义一致，否则 Agent 的推理会出错。

**必须统一的**：

- 路径约束（拒绝 `..`、拒绝逃出根目录）
- 错误语义（同样的失败给同样的错误类型）
- 能力门禁（关掉写权限时，两种模式都拒绝）

**天然不同的**（必须在文档中明确）：

- 延迟（远程慢）
- 权限模型（本地是 DSH 沙箱，远程是 SSH 账号权限）
- 可用性（远程可能断线）

---

## 10. 建议的最小实现

如果要从零实现远程工作区，按这个顺序：

1. **`ssh` 直连 + 单命令执行**（`ctx.subprocess` 已经是现成的）
2. **`config path --json` 解析** → 得到四个根
3. **读配置修正 `log_root` / `include`**
4. **按根约束的路径读写**（复用本地模式的约束逻辑）
5. **PID 感知的启停**（读 pid 文件 → 校验进程存在 → 发信号或调 CLI）

第 1 步的关键是：**不要试图做通用 SSH 客户端**，只做"执行 fast-https CLI + 读写它的目录"这两件事。

---

## 11. 待确认

| 问题 | 说明 |
|---|---|
| 容器部署如何定位？ | 若 fast-https 跑在 docker 里，需要 `docker exec`；插件是否需要感知？ |
| 多跳/跳板机？ | 是否需要 `ProxyJump` 支持？ |
| SSH 连接复用？ | 每次操作都建新连接代价高，是否用 `ControlMaster`？ |
| 目标机无 `fast-https` 在 PATH？ | 包安装后通常在 `/usr/bin/fast-https`，但归档部署可能不在 PATH |
