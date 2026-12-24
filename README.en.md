# dsh-connect-fast-https

English | [中文](README.md)

A DeepSeek Harness bundle for inspecting Fast-Https servers from a conversation. The first milestone is a read-only check of version, service status and configuration validity. The proposed diagnostic flow connects a 502 report to timestamped evidence, identifies missing data and suggests a next check.

## Current scope

The Host registers eight read-only tools. The Client has no live settings UI.

| Tool prefix `fast_https_` | Registered purpose |
|---|---|
| server | List targets, probe and discover version and paths |
| service | Inspect status |
| config | Show or validate configuration |
| site | List or inspect sites |
| cert | List, inspect or check certificates |
| logs | Inspect access and error logs |
| runtime | Query runtime information. Check availability before reporting health |
| files | List or read entries under configured roots |

Registration alone does not establish CLI compatibility. Fast-Https V1.7.1 is the initial local integration target. Direct CLI observations confirm version, path, valid configuration and stopped-service status responses; see the [release verification record](docs/review/05-V1.7.1发行包实测.md). Five of eight historical synthetic checks differ from the server development snapshot, and plugin integration remains pending. In particular, V1.7.1 uses `config validate` and its source does not register `cert show`. See the [contract comparison](docs/review/02-技术设计与双仓契约.md). Do not substitute reload for validation. The plugin exposes no apply, rollback or service control action.

## Try it safely

Use Node.js ≥24.9 and an isolated DSH profile. Install this directory as a bundle using the Host plugin manager. Follow the [configuration examples](README.md#配置) and [debugging guide](docs/DEBUGGING-AND-TESTING.md). Start with a disposable target and synthetic logs.

Local access uses Host services. SSH requires an explicit user, trusted host key and key-based authentication or an agent. The target needs ls and tail for file operations. Leave password and passphrase references empty. Manual password entry and DSH credential storage are planned. Never put secrets in chat, fixtures or configuration.

## Development

```sh
pnpm install --lockfile=false
pnpm run check
pnpm test
node docs/review/contract-check.mjs
```

The last command is a separate diagnostic expected to exit 1 on the original baseline. It uses synthetic samples. For contributions, fork the repository and open a pull request against develop. Other delivery methods follow repository maintainer authorization and branch protection. Review staged changes before committing. Keep personal workflows, tool prompts, temporary prototypes, machine-specific settings, and debug artifacts outside the repository. Never commit secrets or sensitive data.

MIT
