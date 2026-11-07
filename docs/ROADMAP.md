# 路线图

> ⚠️ **本文已过时**（2026-11-07 调研后）。
>
> 以下内容基于"fast-https 可能有 HTTP API、需要协议文档"的旧假设，已被推翻。
> 当前有效的约束与待决问题见：
> - [需求清单与待决问题](REQUIREMENTS.md)
> - [无侵入约束下的能力边界](CAPABILITY-BOUNDARY.md)
>
> 保留原文仅作历史参考。

---


按依赖顺序排列。每一项都写明「为什么现在不能做」，避免把未知当成待办。

## 已完成（本次初始化）

- [x] bundle 清单与 patch，可在真实 profile 挂载
- [x] schemastery 配置 schema（local / ssh 双模式）
- [x] `Target` 传输抽象 + 路径约束 + 生命周期命令合成
- [x] local 与 ssh 两种实现
- [x] 4 个 Agent 工具，带能力门禁与确认门槛
- [x] 25 项测试（纯函数 / 真实目录集成 / stub ctx 挂载冒烟）
- [x] 离线清单校验脚本 `pnpm run check`

## 下一步：等待输入

### 1. fast-https 配置文件的语法

**为什么等：** 现在 `fast_https_config` 只做整体替换，不解析也不校验。要做「改这一个字段」而不是「整份重写」，必须知道文件格式（YAML / JSON / INI / 自定义）。

**需要：** 一份配置样例，以及字段是否有强类型约束。

**做完之后：** 新增 `fast_https_config_patch` 类工具，按字段路径改单值；写入前用产品自身的校验逻辑验证，失败则回滚 `.dsh-backup`。

### 2. fast-https 是否提供 HTTP API

**为什么等：** `apiBaseUrl` / `apiTokenEnv` 已预留但未使用。有没有 API 决定监控走哪条路。

**需要：** API 文档（端点、认证方式、返回结构）。

**做完之后：**

- 有 API：新增第三个 `Target`，监控读结构化指标；SSH/文件退化为兜底
- 无 API：监控靠解析日志，需要日志格式说明

### 3. 日志格式

**为什么等：** `defaultTailLines` 只是原样返回文本。要做「过去一小时 5xx 比例」「最近报错摘要」，需要能解析行结构。

**需要：** access log 与 error log 的格式说明。

## 其后

- [ ] `fast_https_monitor` 工具：请求量、错误率、响应时延、连接数
- [ ] `fast_https_config` 写入前做 schema 校验与差异预览
- [ ] Web UI 面板：服务器列表、状态、日志实时滚动、配置表单
  - 前提是先确定 slot 与 Remote 入口，见 DSH 的 `cordis-plugin-development` 参考
  - 面板与工具必须调用同一份 `lib/service.js` 方法
- [ ] SSH 密码认证之外的替代：文档化 ssh-agent forwarding 步骤
- [ ] BusyBox 兼容的远端文件操作（当前依赖 GNU `find -printf`）
- [ ] 多服务器批量操作（同一动作应用到一组 id）
- [ ] 操作审计：把每次写配置/启停记进 session，便于回溯

## 明确不做

- **不做通用 SSH 客户端让模型跑任意命令。** `fast_https_lifecycle` 只执行配置里合成的命令；放开这一点等于把 shell 暴露给模型，超出「管理 fast-https」的范围。
- **不把服务器密码存进配置文件。** 见 [配置参考](CONFIGURATION.md#密码认证) 的原因。
