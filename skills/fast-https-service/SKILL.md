# fast-https 服务状态

## 功能描述

查看 fast-https 是否在运行。阶段一只有查询。启动、停止、重载和重启是 CLI 已有操作，但本阶段不注册这些工具。

## 适用场景

管理员问服务是否在跑、进程号是多少，或诊断前需要确认进程还在。

## 需要采集的数据

- `fast_https_service` 的 `status`
- 需要对照路径时，再取 `fast_https_server` 的 `info`

## 执行前检查

先核对授权目标 ID。仅使用已验证为 Fast-Https 官方命令或服务的专用操作。当前探针不得调用文件工具、旧日志读取、通用连接探测或未验证的运行时回退。能力缺失时标明缺口并交由对应接口负责人处理。禁止通过终端、文件读取或自拼请求补查。只展示脱敏字段。

## 推荐执行步骤

1. 通过 `fast_https_server` 的 `list` 确认精确的授权目标 ID；多台服务器时必须显式传入 `server`，不得传 label、`all` 或通配符。
2. 调用 `fast_https_service`，action 为 `status`。
3. 报告运行状态及来源，仅在结果中存在 pid 时展示。

## 使用的工具

- `fast_https_service`
- `fast_https_server`

## 权限和风险要求

不要调用 restart、reload、start 或 stop。管理员要求启停时，说明本阶段只提供状态，启停要等后续阶段的 CLI 工具和审批步骤。

## 结果验证方法

状态以 CLI JSON 为准。命令超时用 `OPERATION_TIMEOUT` 说明，不要再发一次相同命令当作补救。

## 失败处理方法

`SERVICE_NOT_RUNNING` 只说明进程状态，不自动启动服务。
