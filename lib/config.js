/**
 * Plugin configuration schema.
 *
 * Targets run the official CLI directly or via SSH. Legacy path and credential
 * fields are retained for configuration compatibility only.
 *
 * @module dsh-connect-fast-https/config
 */

import z from '@deepseek-ai/schemastery'

/** Legacy paths, not used to access files. */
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
  /** Hostname, IPv4/IPv6 address, or SSH config alias (no whitespace or control characters). */
  host: z.string().default(''),
  /** SSH TCP port (integer in 1..65535). Default 22 preserves alias Port settings unless overridden. */
  port: z.number().default(22),
  /** Explicit remote SSH username (required; never defaults to root). */
  user: z.string().default(''),
  /** Dedicated known_hosts file. StrictHostKeyChecking=yes stays enforced; /dev/null, none, and quotes are rejected. */
  knownHostsFile: z.string().default(''),
  /** Private key file for isolated key mode (-F none, IdentityFile, IdentitiesOnly=yes, IdentityAgent=none, CertificateFile=none); requires explicit IP/FQDN. */
  privateKeyPath: z.string().default(''),
  /** Reserved credential-store key for SSH password; non-empty values are rejected in the current phase. */
  passwordEnv: z.string().default(''),
  /** Reserved credential-store key for private-key passphrase; not read in the current phase. */
  passphraseEnv: z.string().default(''),
  /** Reserved field; non-empty extra SSH arguments are rejected. */
  extraArgs: z.array(z.string()).default([]),
  /** Seconds before an SSH connection attempt is abandoned (integer in 1..300). */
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
  /** `local` runs the official fast-https CLI locally; `ssh` runs it over SSH. */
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
  /** Default server id used only in a single-server setup when a tool call omits one. */
  defaultServer: z.string().default(''),
  /**
   * Oldest fast-https CLI this plugin will mutate.
   * Empty means no floor. Read tools still run and carry a warning when older.
   * Phase 1 does not register write tools regardless.
   */
  minCliVersion: z.string().default(''),
  /** Hard byte cap for collected CLI stdout/stderr (and reserved log read budget). */
  maxReadBytes: z.number().default(262144),
  /** Reserved default line count for future official log queries. */
  defaultTailLines: z.number().default(200),
  /** Seconds before a single CLI command (local or SSH) is abandoned. */
  commandTimeoutSecs: z.number().default(30),
  /** Reserved flag for future write operations; Phase 1 is read-only. */
  backupBeforeWrite: z.boolean().default(true),
})

export default Config
