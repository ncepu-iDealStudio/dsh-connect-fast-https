/**
 * Model-facing tools.
 *
 * Each tool is a thin wrapper over `ServerRegistry`: validate, call, render.
 * Names are grouped by the object they act on (`fast_https_*`) so the model can
 * find them, and every mutating tool reports exactly what it changed.
 *
 * @module dsh-connect-fast-https/lib/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { ROOTS } from './transport.js'
import { ServerRegistry } from './service.js'

/** Which root the caller means; defaults to the config directory. */
const ROOT_PARAMETER = {
  type: 'string',
  enum: [...ROOTS],
  description: 'Which configured root the path is relative to. Defaults to "config".',
}

/** Server id, or omitted for the configured default. */
const SERVER_PARAMETER = {
  type: 'string',
  description: 'Target server id. Omit to use the configured default server.',
}

/** Render a list of lines as one text block. */
function text(lines) {
  return [{ type: 'text', text: lines.filter((line) => line !== undefined).join('\n') }]
}

/**
 * Register every tool on the given tool registry.
 *
 * @param {import('@deepseek-ai/dsh-tools').ToolsService} tools
 * @param {ServerRegistry} registry
 * @returns {() => void} disposer for all registrations
 */
export function registerTools(tools, registry) {
  const disposers = []

  disposers.push(tools.register(defineTool({
    name: 'fast_https_server',
    description:
      'Inspect or verify the fast-https web server targets this plugin manages. ' +
      'Use action "list" to see configured ids, access mode and allowed operations, ' +
      'and "probe" to check that the connection and the configuration/log directories actually work.',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'probe'],
        required: true,
        description: 'The inspection to perform.',
      },
      server: SERVER_PARAMETER,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          servers: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                label: { type: 'string' },
                mode: { type: 'string', required: true },
                ok: { type: 'boolean' },
                detail: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => text(value.servers.map((server) =>
        `${server.id} (${server.mode}${server.ok === undefined ? '' : server.ok ? ', reachable' : ', unreachable'})` +
        (server.detail ? `: ${server.detail}` : ''),
      )),
    },
    async execute(args, exec) {
      if (args.action === 'list') {
        return {
          servers: registry.list().map((server) => ({
            id: server.id,
            label: server.label,
            mode: server.mode,
            detail: Object.entries(server.capabilities)
              .filter(([, allowed]) => allowed)
              .map(([name]) => name)
              .join(', ') || 'no operations allowed',
          })),
        }
      }
      const target = registry.require(args.server)
      const probe = await target.probe(exec.signal)
      return {
        servers: [{ id: target.id, label: target.label, mode: target.mode, ok: probe.ok, detail: probe.detail }],
      }
    },
  })))

  disposers.push(tools.register(defineTool({
    name: 'fast_https_files',
    description:
      'Read the fast-https server’s configuration and log files. Use action "list" to browse a directory ' +
      'and "read" to show one file. Paths are always relative to a configured root (config, log or data); ' +
      'absolute paths and ".." are refused.',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'read'],
        required: true,
        description: 'The read operation to perform.',
      },
      path: {
        type: 'string',
        description: 'Path relative to the chosen root. Use "" for the root directory when listing.',
      },
      root: ROOT_PARAMETER,
      server: SERVER_PARAMETER,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                type: { type: 'string', required: true },
                size: { type: 'number' },
              },
            },
          },
          content: { type: 'string', required: true },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => {
        if (value.entries.length > 0) {
          return text(value.entries.map((entry) =>
            `${entry.type === 'directory' ? 'dir ' : 'file'} ${entry.path}${entry.size === undefined ? '' : ` (${entry.size} bytes)`}`,
          ))
        }
        return text([
          value.content,
          ...(value.truncated ? ['[truncated to the configured maxReadBytes]'] : []),
        ])
      },
    },
    async execute(args, exec) {
      const target = registry.require(args.server)
      ServerRegistry.requireCapability(target, 'read')
      const root = args.root ?? 'config'
      if (args.action === 'list') {
        const entries = await target.list(root, args.path ?? '', exec.signal)
        return { entries, content: '' }
      }
      const file = await target.readFile(root, args.path ?? '', exec.signal)
      return { entries: [], content: file.text, truncated: file.truncated }
    },
  })))

  disposers.push(tools.register(defineTool({
    name: 'fast_https_config',
    description:
      'Replace one fast-https configuration file with new content. The previous file is kept beside it as ' +
      '".dsh-backup" when backups are enabled. Read the file with fast_https_files first: this tool writes ' +
      'the content you supply verbatim and does not merge or validate product-specific syntax.',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Configuration file path, relative to the configured config root.',
      },
      content: {
        type: 'string',
        required: true,
        description: 'The complete new file content.',
      },
      confirm: {
        type: 'boolean',
        description: 'Must be true. Set it only after the user approved this exact change.',
      },
      server: SERVER_PARAMETER,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          written: { type: 'number', required: true },
          backupPath: { type: 'string' },
        },
      },
      render: (_args, value) => text([
        `Wrote ${value.written} bytes to ${value.path}`,
        ...(value.backupPath === undefined ? [] : [`Previous content kept at ${value.backupPath}`]),
      ]),
    },
    async execute(args, exec) {
      if (args.confirm !== true) {
        throw new Error('fast_https_config requires confirm: true after the user approves the change')
      }
      const target = registry.require(args.server)
      ServerRegistry.requireCapability(target, 'write')
      const result = await target.writeFile('config', args.path, args.content, exec.signal)
      return {
        path: result.path,
        written: Buffer.byteLength(args.content, 'utf8'),
        ...(result.backupPath === undefined ? {} : { backupPath: result.backupPath }),
      }
    },
  })))

  disposers.push(tools.register(defineTool({
    name: 'fast_https_lifecycle',
    description:
      'Control the fast-https server process: start, stop, restart, or read status. The command comes from the ' +
      'target’s process configuration, so this tool never runs arbitrary commands.',
    parameters: {
      action: {
        type: 'string',
        enum: ['start', 'stop', 'restart', 'status'],
        required: true,
        description: 'The lifecycle action to perform.',
      },
      confirm: {
        type: 'boolean',
        description: 'Required true for start, stop and restart; ignored for status.',
      },
      server: SERVER_PARAMETER,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          exitCode: { type: 'number', required: true },
          output: { type: 'string', required: true },
        },
      },
      render: (_args, value) => text([
        `${value.action}: exit ${value.exitCode}`,
        ...(value.output.trim().length === 0 ? [] : [value.output.trim()]),
      ]),
    },
    async execute(args, exec) {
      const target = registry.require(args.server)
      const mutating = args.action !== 'status'
      if (mutating && args.confirm !== true) {
        throw new Error(`fast_https_lifecycle ${args.action} requires confirm: true after the user approves it`)
      }
      ServerRegistry.requireCapability(target, 'lifecycle')
      const command = target.commandFor(args.action)
      if (command === undefined) {
        throw new Error(
          `server "${target.id}" has no ${args.action} command configured under servers[].process`,
        )
      }
      const result = await target.run(command, exec.signal)
      return {
        action: args.action,
        exitCode: result.exitCode,
        output: [result.stdout, result.stderr].filter((part) => part.trim().length > 0).join('\n'),
      }
    },
  })))

  return () => {
    for (const dispose of disposers) dispose()
  }
}
