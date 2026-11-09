# dsh-connect-fast-https

English | [中文](README.md)

A DeepSeek Harness plugin (bundle) that lets an Agent manage a self-hosted **fast-https web server** through conversation.

> Status: the code in this repository is still a loadable probe. Implementation follows the Chinese [开发落地计划](docs/fast-https-DSH-Plugin开发落地计划.md). The design baseline is [技术设计与开发规范](docs/fast-https-DSH-Plugin技术设计与开发规范.md).
>
> Confirmed on 2026-11-09: the old “do not change fast-https / the plugin writes config files” decision is retired. Skills and approval rules live in this plugin. Operations the CLI already provides go through the CLI. Sensitive, complex operations that may need rollback go through the Management API.
>
> The install, configuration, and tool sections below describe the probe that is checked in today.

## The problem it solves

fast-https is in-house software. This plugin lets an administrator ask questions, read logs, and propose changes in natural language. After the approval step defined in the plugin, it calls the fast-https CLI or the Management API. It does not write official config files itself, and it does not run 24×7 monitoring.

## Two access modes

Where the server runs decides how the plugin reaches its configuration and log directories. The `mode` field selects one:

| Mode | When | How | Permission boundary |
|---|---|---|---|
| `local` | fast-https runs on this machine | Reads and writes through `ctx.fs` | The DSH file sandbox and approval policy keep applying; the plugin never routes around them |
| `ssh` | fast-https runs on a cloud host | Runs remote commands over `ssh` | The SSH account's own file permissions |

Both modes expose the same tools, so the Agent never has to care which one is in use. Switching modes is a configuration change, not a calling-convention change.

## Install

The plugin installs as a DSH bundle. Ask the Agent in any DSH session to install the package directory, or use the profile's package manager:

```bash
# Inside a DSH session (recommended): have the Agent call plugin_manager
# action: install_bundle, target: /home/ubuntu/dsh_workspace/dsh-connect-fast-https
```

Installation applies the bundle's `cordis.patch.yml`, which inserts the `connect-fast-https` row and mounts the plugin.

## Configuration

The schema lives in `lib/config.js` (schemastery). Write `config` under the row in the profile's `cordis.patch.yml`.

Minimal local setup:

```yaml
- id: connect-fast-https
  name: dsh-connect-fast-https
  config:
    servers:
      - id: prod
        label: Production
        mode: local
        paths:
          configDir: /etc/fast-https
          logDir: /var/log/fast-https
        process:
          manager: systemd
          unit: fast-https.service
        allow:
          read: true
          writeConfig: false
          lifecycle: false
```

A cloud host over SSH:

```yaml
    servers:
      - id: cloud
        mode: ssh
        paths:
          configDir: /opt/fast-https/conf
          logDir: /opt/fast-https/logs
        ssh:
          host: 203.0.113.10
          user: root
          privateKeyPath: /home/ubuntu/.ssh/id_ed25519
        process:
          manager: docker
          unit: fast-https
        allow:
          read: true
          writeConfig: true
          lifecycle: true
```

The full field list is in [Configuration](docs/CONFIGURATION.md).

### Safety rules

- **No secrets in configuration.** A password or passphrase is named by `passwordEnv` / `passphraseEnv` and stored in the DSH credential store. Password auth is not implemented in this version: put a key in place or run an ssh-agent, because a secret on the command line leaks to the process list.
- **Least privilege by default.** `allow.writeConfig` and `allow.lifecycle` default to `false`.
- **Mutations need confirmation.** `fast_https_config` and the mutating `fast_https_lifecycle` actions require `confirm: true`, which should only be set after the user approves that exact change.
- **Paths cannot escape their root.** Every path resolves against the `config`, `log`, or `data` root; absolute paths and `..` are refused.
- **Backups before overwrite.** `backupBeforeWrite` defaults to `true` and keeps the previous file as `<file>.dsh-backup`.

## Agent tools

| Tool | Purpose |
|---|---|
| `fast_https_server` | `list` servers and capabilities; `probe` verifies the connection and directories |
| `fast_https_files` | `list` a directory, `read` one configuration file or log |
| `fast_https_config` | Replace one configuration file (needs `confirm`) |
| `fast_https_lifecycle` | `start` / `stop` / `restart` / `status` (mutations need `confirm`) |

One rule holds the design together: **behaviour lives in `lib/service.js` and the transports, and tools only validate and render.** A future Web UI action and the Agent tool then call the same implementation instead of drifting apart.

## Development

```bash
pnpm install        # peer/dev dependencies for local tests only
pnpm run check      # offline manifest checks: exports, patch, locales, syntax
pnpm test           # 25 unit and integration tests
```

Layout:

```
index.js              Host entry: apply / inject / Config
client.js             Client entry (no slot contributions yet)
cordis.patch.yml      Bundle patch inserting the plugin row
lib/config.js         schemastery configuration schema
lib/transport.js      Target contract, path containment, lifecycle command composition
lib/local-target.js   local mode (ctx.fs)
lib/ssh-target.js     ssh mode (ctx.subprocess + ssh)
lib/service.js        Server registry and capability gate
lib/tools.js          Agent tool registration
test/                 Unit, integration, and mount smoke tests
docs/                 Architecture, configuration, permissions, roadmap
```

See the Chinese [开发落地计划](docs/fast-https-DSH-Plugin开发落地计划.md) for the design that new work should follow.

## Known limitations

These limits belong to the probe that is in the tree today. The landing plan is the target.

- **No password authentication.** SSH is key or ssh-agent only.
- **The probe overwrites config files and does not validate them.** That write path is to be removed. Official config changes that may need rollback go through the Management API.
- **`apiBaseUrl` / `apiTokenEnv` are not wired to the confirmed split yet.** CLI operations stay on the CLI. Rollback-class changes, and runtime data the CLI does not expose, use the Management API.
- **Lifecycle commands are still synthesized** (`systemctl` / `docker`) instead of calling the fast-https CLI.
- **No Web UI.** The Client module is empty; it exists so the `dsh.client` declaration stays valid.
- **SSH file access uses `find` / `cat` / `base64`.** That assumes GNU coreutils on the remote host; BusyBox needs different flags.

## Contributing

1. Fork the repository
2. Create a `Feat_xxx` branch
3. Commit your changes (run `pnpm run check && pnpm test` first)
4. Open a Pull Request

## License

MIT
