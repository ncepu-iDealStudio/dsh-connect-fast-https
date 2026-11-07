# dsh-connect-fast-https

English | [中文](README.md)

A DeepSeek Harness plugin (bundle) that lets an Agent manage a self-hosted **fast-https web server** through conversation: connections, configuration files, logs, monitoring, and start/stop control.

> Status: **loadable scaffold**. The bundle mounts in a real DSH profile and registers its tools, and the local access path is covered by integration tests. Wiring to the fast-https product's own API still waits on its protocol documentation — see [Roadmap](docs/ROADMAP.md).

## The problem it solves

fast-https is in-house software. Operating it today means logging into the server, editing files by hand, tailing logs, and restarting by hand. This plugin turns those actions into tools a model can call, so one conversation can close the loop: read logs → find the setting → change it → restart → verify.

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

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.

## Known limitations

- **No password authentication.** SSH is key or ssh-agent only.
- **Configuration writes are not semantically validated.** The plugin writes exactly what it is given and does not parse fast-https syntax. Product-level schema validation waits on the protocol.
- **The product HTTP API is not wired up.** `apiBaseUrl` / `apiTokenEnv` are reserved but unused.
- **No Web UI.** The Client module is empty; it exists so the `dsh.client` declaration stays valid.
- **SSH file access uses `find` / `cat` / `base64`.** That assumes GNU coreutils on the remote host; BusyBox needs different flags.

## Contributing

1. Fork the repository
2. Create a `Feat_xxx` branch
3. Commit your changes (run `pnpm run check && pnpm test` first)
4. Open a Pull Request

## License

MIT
