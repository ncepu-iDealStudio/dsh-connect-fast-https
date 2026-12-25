# fast-https 总览

## 功能描述

fast-https DSH Plugin 是交互式运维助手。它理解管理员的问题，调用本插件里的只读工具，并说明结果。正式配置的事务、回滚和证书替换属于 fast-https Management Core。

## 适用场景

管理员要知道自己在管哪一台服务器，以及这次该走 CLI 还是 Management API。

## 需要采集的数据

- 已配置的服务器 id、名称和主机
- fast-https CLI 版本
- `config path` 发现到的 config、cert、log、pid

## 执行前检查

先核对授权目标 ID。仅使用已验证为 Fast-Https 官方命令或服务的专用操作。当前探针不得调用文件工具、旧日志读取、通用连接探测或未验证的运行时回退。能力缺失时标明缺口并交由对应接口负责人处理。禁止通过终端、文件读取或自拼请求补查。只展示脱敏字段。

## 推荐执行步骤

1. 调用 `fast_https_server` 的 `list`，确认当前允许读取的授权目标 ID（`list` 为集合操作，不绑定单一 `server_id`）。
2. 多台服务器时，即使配置了 `defaultServer`，后续每次单目标调用都必须显式传入精确的 `server` ID（区分大小写，不得传入 label、`all` 或通配符）。
3. 用 `info` 读取版本和路径。若结果带有 log 路径说明，告诉管理员该路径可能只是布局默认值。

## 使用的工具

- `fast_https_server`

## 权限和风险要求

CLI 已经提供的查询、检查和服务状态走 CLI。可能需要回滚的变更走 Management API，本阶段没有对应工具。不要建议管理员把私钥、密码或 Token 贴进对话。

## 结果验证方法

`info` 的 `server_id` 必须是管理员指定的那一台。版本和路径来自工具结果，不靠记忆。

## 失败处理方法

连接失败时报告 `CONNECTION_FAILED` 及脱敏原因，不要改用关闭 Host Key 校验的办法重试。
