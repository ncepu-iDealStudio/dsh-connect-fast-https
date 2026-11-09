/**
 * Plugin configuration schema.
 *
 * Two access modes are modelled because the deployment decides who owns the
 * server's files:
 *
 * - `local` — fast-https runs on this machine. The plugin reaches its
 *   configuration and log directories through the workspace filesystem, and
 *   the DSH file sandbox plus approval prompts govern what may be touched.
 * - `ssh` — fast-https runs on a remote (cloud) host. The plugin reaches the
 *   same directories through an SSH connection, and the SSH account's own
 *   permissions decide what may be touched.
 *
 * Secrets never live in this schema. `passwordEnv` and `passphraseEnv` name
 * credential-store keys, resolved through `ctx.credentials`.
 *
 * @module dsh-connect-fast-https/config
 */

import z from '@deepseek-ai/schemastery'

/** Directories a server target exposes to the agent. */
const ServerPaths = z.object({
  /** Absolute path of the fast-https configuration directory. */
  configDir: z.string().default(''),
  /** Absolute path of the fast-https log directory. */
  logDir: z.string().default(''),
  /** Absolute path of a writeable data/runtime directory, when the product has one. */
  dataDir: z.string().default(''),
})

/** Transport settings used only when `mode` is `ssh`. */
const SshOptions = z.object({
  host: z.string().default(''),
  port: z.number().default(22),
  user: z.string().default(''),
  /** known_hosts file. Host key checking stays strict even when this is empty. */
  knownHostsFile: z.string().default(''),
  /** Path of a private key file readable by the Host process. */
  privateKeyPath: z.string().default(''),
  /** Credential-store key holding the SSH password, when key auth is unavailable. */
  passwordEnv: z.string().default(''),
  /** Credential-store key holding the private-key passphrase. */
  passphraseEnv: z.string().default(''),
  /** Extra `ssh` command-line arguments, for example a jump host. */
  extraArgs: z.array(z.string()).default([]),
  /** Seconds before a connection attempt is abandoned. */
  connectTimeoutSecs: z.number().default(10),
})

/** How the product is supervised on the target host. */
const ProcessControl = z.object({
  /** Service manager used for start/stop/restart/status. */
  manager: z.union([
    z.const('systemd'),
    z.const('docker'),
    z.const('direct'),
    z.const('unknown'),
  ]).default('unknown'),
  /** systemd unit name, docker container name, or process match string. */
  unit: z.string().default(''),
  /** Command used when `manager` is `direct`, run under `cwd`. */
  startCommand: z.string().default(''),
  stopCommand: z.string().default(''),
  restartCommand: z.string().default(''),
  statusCommand: z.string().default(''),
})

/** One addressable fast-https server. */
const ServerTarget = z.object({
  /** Stable id the agent uses in every tool call. */
  id: z.string().required(),
  /** Human-facing label. */
  label: z.string().default(''),
  /** `local` reaches files directly; `ssh` reaches them over a connection. */
  mode: z.union([z.const('local'), z.const('ssh')]).default('local'),
  /** fast-https binary on the target. Discovery uses this, not a shell alias. */
  cliPath: z.string().default('fast-https'),
  /** Optional install prefix reported to the operator. Commands use `cliPath`. */
  installDir: z.string().default(''),
  paths: ServerPaths,
  ssh: SshOptions,
  process: ProcessControl,
  /** Base URL of the product's own HTTP API, when it exposes one. */
  apiBaseUrl: z.string().default(''),
  /** Credential-store key holding the API token, when the API needs one. */
  apiTokenEnv: z.string().default(''),
  /** Operations that may run without asking the user first. */
  allow: z.object({
    read: z.boolean().default(true),
    writeConfig: z.boolean().default(false),
    lifecycle: z.boolean().default(false),
  }),
})

/** Plugin configuration. */
export const Config = z.object({
  /** Addressable servers, keyed by `id`. */
  servers: z.array(ServerTarget).default([]),
  /** Default server id used when a tool call omits one. */
  defaultServer: z.string().default(''),
  /**
   * Oldest fast-https CLI this plugin will mutate.
   * Empty means no floor. Read tools still run and carry a warning when older.
   * Phase 1 does not register write tools regardless.
   */
  minCliVersion: z.string().default(''),
  /** Bytes of one log tail, and the hard cap on any single file read. */
  maxReadBytes: z.number().default(262144),
  /** Lines returned by a log tail when the caller does not specify a count. */
  defaultTailLines: z.number().default(200),
  /** Seconds before a single remote command is abandoned. */
  commandTimeoutSecs: z.number().default(30),
  /** Whether to keep a copy of every file this plugin overwrites. */
  backupBeforeWrite: z.boolean().default(true),
})

export default Config
