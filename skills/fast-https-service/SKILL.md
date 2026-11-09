# fast-https 服务状态

## 功能描述

查看 fast-https 是否在运行。阶段一只有查询。启动、停止、重载和重启是 CLI 已有操作，但本阶段不注册这些工具。

## 适用场景

管理员问服务是否在跑、进程号是多少，或诊断前需要确认进程还在。

## 需要采集的数据

- `fast_https_service` 的 `status`
- 需要对照路径时，再取 `fast_https_server` 的 `info`

## 推荐执行步骤

1. 确认目标服务器。
2. 调用 `fast_https_service`，action 为 `status`。
3. 把运行状态和 pid 原样告诉管理员。

## 使用的工具

- `fast_https_service`
- `fast_https_server`

## 权限和风险要求

不要调用 restart、reload、start 或 stop。管理员要求启停时，说明本阶段只提供状态，启停要等后续阶段的 CLI 工具和审批步骤。

## 结果验证方法

状态以 CLI JSON 为准。命令超时用 `OPERATION_TIMEOUT` 说明，不要再发一次相同命令当作补救。

## 失败处理方法

`SERVICE_NOT_RUNNING` 只说明进程状态，不自动启动服务。
