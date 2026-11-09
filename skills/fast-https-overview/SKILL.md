# fast-https 总览

## 功能描述

fast-https DSH Plugin 是交互式运维助手。它理解管理员的问题，调用本插件里的只读工具，并说明结果。正式配置的事务、回滚和证书替换属于 fast-https Management Core。

## 适用场景

管理员要知道自己在管哪一台服务器，以及这次该走 CLI 还是 Management API。

## 需要采集的数据

- 已配置的服务器 id、名称和主机
- fast-https CLI 版本
- `config path` 发现到的 config、cert、log、pid

## 推荐执行步骤

1. 调用 `fast_https_server` 的 `list`，确认目标。
2. 多台服务器时，后续每次调用都带上 `server`。
3. 用 `info` 读取版本和路径。若结果带有 log 路径说明，告诉管理员该路径可能只是布局默认值。

## 使用的工具

- `fast_https_server`

## 权限和风险要求

CLI 已经提供的查询、检查和服务状态走 CLI。可能需要回滚的变更走 Management API，本阶段没有对应工具。不要建议管理员把私钥、密码或 Token 贴进对话。

## 结果验证方法

`info` 的 `server_id` 必须是管理员指定的那一台。版本和路径来自工具结果，不靠记忆。

## 失败处理方法

连接失败时报告 `CONNECTION_FAILED` 的原文，不要改用关闭 Host Key 校验的办法重试。
