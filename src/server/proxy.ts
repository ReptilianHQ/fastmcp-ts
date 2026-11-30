import { SkillsClient, SKILLS_EXTENSION_ID } from '@modelcontextprotocol/client/ext/skills'
import { ProtocolError } from '@modelcontextprotocol/client'
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { parseTemplate } from 'url-template'
import { FastMCP } from './FastMCP'
import { ToolResult } from './tool'
import { ResourceResult } from './resource'
import { PromptResult } from './prompt'
import type { PromptMessage } from './prompt'
import type { Logger, ResolvedLogger, FrameworkLogLevel } from './logger'

type StdioTransport = {
  /** Forward Skills discovery and files from a modern backend. Default false. */
  skills?: boolean
  type: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  /** Milliseconds before catalog refresh. Defaults to 30 000.
   * At 0, persistent sessions use notifications and request sessions keep their first snapshot. */
  cacheTtl?: number
  /** Framework logger for the proxy's own FastMCP instance. Defaults to the stderr sink. */
  logger?: Logger
  /** Framework log level for the proxy's own FastMCP instance. */
  logLevel?: FrameworkLogLevel
}

type HttpTransport = {
  /** Forward Skills discovery and files from a modern backend. Default false. */
  skills?: boolean
  type: 'http'
  url: string
  requestInit?: RequestInit
  /** Use a fresh upstream session for each forwarded operation. Defaults to 'persistent'. */
  sessionScope?: 'persistent' | 'request'
  /** Milliseconds before catalog refresh. Defaults to 30 000.
   * At 0, persistent sessions use notifications and request sessions keep their first snapshot. */
  cacheTtl?: number
  /** Framework logger for the proxy's own FastMCP instance. Defaults to the stderr sink. */
  logger?: Logger
  /** Framework log level for the proxy's own FastMCP instance. */
  logLevel?: FrameworkLogLevel
}

export type ProxyTransport = StdioTransport | HttpTransport

/** Log a swallowed probe failure at the right severity: a missing capability
 * (method not found) is normal and logged at debug; anything else is a real
 * failure worth a warn, since the proxy silently serves none for that type. */
function logProbeFailure(logger: ResolvedLogger, what: string, err: unknown): void {
  const code = (err as { code?: number } | null)?.code
  if (code === -32601) {
    logger.debug(`proxied server does not support ${what}`, { component: 'proxy' })
  } else {
    logger.warn(`proxied server ${what} probe failed; serving none`, { component: 'proxy', error: err })
  }
}

type ProxyOptions = {
  skills?: boolean
  cacheTtl?: number
  name?: string
  logger?: Logger
  logLevel?: FrameworkLogLevel
}

type RequestSessions = {
  run<T>(operation: (client: Client) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/**
 * Build a FastMCP proxy around an already-connected MCP Client.
 * Exported to enable testing with in-memory transports.
 */
export async function buildProxyFromClient(
  client: Client,
  options?: ProxyOptions,
): Promise<FastMCP> {
  return buildProxy(client, options)
}

async function buildProxy(
  client: Client | undefined,
  options?: ProxyOptions,
  sessions?: RequestSessions,
): Promise<FastMCP> {
  const run: RequestSessions['run'] = sessions
    ? (operation) => sessions.run(operation)
    : (operation) => operation(client!)
  const cacheTtl = options?.cacheTtl ?? 30_000

  const serverInfo = client?.getServerVersion()
  const proxyName = options?.name ?? serverInfo?.name ?? 'proxy'
  const proxyVersion = serverInfo?.version ?? '0.0.1'

  const proxy = new FastMCP({
    name: proxyName,
    version: proxyVersion,
    ...(options?.logger !== undefined ? { logger: options.logger } : {}),
    ...(options?.logLevel !== undefined ? { logLevel: options.logLevel } : {}),
  })
  const logger = proxy._logger
  const forwardsSkills = options?.skills && (sessions !== undefined ||
    (client && new SkillsClient(client).supported && client.getProtocolEra() === 'modern'))
  const skillOwner = {}
  if (forwardsSkills) {
    proxy._addSkillSource(async (_ctx, uri) => {
      const entries = await run(async (upstream) => {
        const skills = new SkillsClient(upstream)
        if (!skills.supported || upstream.getProtocolEra() !== 'modern') return []
        if (!uri) return (await skills.list()).skills
        try { return [(await skills.get(uri)).skill] } catch (error) {
          if (error instanceof ProtocolError && error.code === -32602) return []
          throw error
        }
      })
      return entries.map((entry) => ({
        entry,
        owner: skillOwner,
        async read(uri: string) {
          const result = await run((upstream) => upstream.readResource({ uri }))
          if (result.contents.length !== 1 || result.contents[0].uri !== uri) throw new Error(`Invalid proxied skill resource: ${uri}`)
          const content = result.contents[0]
          if ('text' in content) return new TextEncoder().encode(content.text)
          return new Uint8Array(Buffer.from(content.blob, 'base64'))
        },
      }))
    })
  }

  // Track which component identifiers were registered by this proxy so we can diff on resync.
  const proxiedTools = new Set<string>()
  const proxiedResources = new Set<string>()
  const proxiedTemplates = new Set<string>() // the subset of proxiedResources that are URI templates
  const proxiedPrompts = new Set<string>()

  // Per-type timestamp of last successful sync (0 forces an immediate resync on first list request).
  const lastSync = { tools: 0, resources: 0, resourceTemplates: 0, prompts: 0 }

  async function resyncTools(client: Client): Promise<void> {
    // client.listTools() with no cursor auto-aggregates every page for us (v2 SDK
    // behavior — see ClientOptions.listMaxPages, default cap 64 pages).
    const { tools } = await client.listTools()

    const incoming = new Set(tools.map((t) => t.name))

    for (const name of proxiedTools) {
      if (!incoming.has(name)) {
        proxy._removeTool(name)
        proxiedTools.delete(name)
      }
    }

    for (const tool of tools) {
      if (proxiedTools.has(tool.name)) {
        // Update metadata if it changed
        proxy._removeTool(tool.name)
        proxiedTools.delete(tool.name)
      }
      proxy.tool(
        {
          name: tool.name,
          ...(tool.title !== undefined ? { title: tool.title } : {}),
          description: tool.description ?? tool.name,
          inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {},
        },
        async (args: unknown) => {
          const result = await run((upstream) => upstream.callTool(
            { name: tool.name, arguments: args as Record<string, unknown> },
          ))
          // Zod infers _meta on content items as Record<string,unknown> but
          // CallToolResult types it more specifically — identical at runtime.
          return new ToolResult(result as unknown as CallToolResult)
        },
      )
      proxiedTools.add(tool.name)
    }

    lastSync.tools = Date.now()
  }

  async function resyncResources(client: Client): Promise<void> {
    const incoming = new Set<string>()
    // client.listResources() with no cursor auto-aggregates every page for us.
    const { resources } = await client.listResources()

    for (const resource of resources) {
      incoming.add(resource.uri)
      if (!proxiedResources.has(resource.uri)) {
        proxy.resource(
          {
            uri: resource.uri,
            name: resource.name,
            ...(resource.description !== undefined ? { description: resource.description } : {}),
            ...(resource.mimeType !== undefined ? { mimeType: resource.mimeType } : {}),
          },
          async () => {
            const result = await run((upstream) => upstream.readResource({ uri: resource.uri }))
            return new ResourceResult(
              result.contents as Array<{
                uri: string
                mimeType?: string
                text?: string
                blob?: string
              }>,
            )
          },
        )
        if (forwardsSkills) proxy._markSkillResourceOwner(resource.uri, skillOwner)
        proxiedResources.add(resource.uri)
      }
    }
    pruneResources(incoming, false)
    lastSync.resources = Date.now()
  }

  async function resyncResourceTemplates(client: Client): Promise<void> {
    const incoming = new Set<string>()
    // client.listResourceTemplates() with no cursor auto-aggregates every page for us.
    const { resourceTemplates } = await client.listResourceTemplates()

    for (const template of resourceTemplates) {
      const uriTemplate = template.uriTemplate
      incoming.add(uriTemplate)
      if (!proxiedResources.has(uriTemplate)) {
        const expander = parseTemplate(uriTemplate)
        proxy.resource(
          {
            uri: uriTemplate,
            name: template.name,
            ...(template.description !== undefined
              ? { description: template.description }
              : {}),
            ...(template.mimeType !== undefined ? { mimeType: template.mimeType } : {}),
          },
          async (params?: Record<string, string>) => {
            const actualUri = params ? expander.expand(params) : uriTemplate
            const result = await run((upstream) => upstream.readResource({ uri: actualUri }))
            return new ResourceResult(
              result.contents as Array<{
                uri: string
                mimeType?: string
                text?: string
                blob?: string
              }>,
            )
          },
        )
        if (forwardsSkills) proxy._markSkillResourceOwner(uriTemplate, skillOwner)
        proxiedResources.add(uriTemplate)
        proxiedTemplates.add(uriTemplate)
      }
    }
    pruneResources(incoming, true)
    lastSync.resourceTemplates = Date.now()
  }

  function pruneResources(incoming: Set<string>, templates: boolean): void {
    for (const uri of proxiedResources) {
      if (proxiedTemplates.has(uri) === templates && !incoming.has(uri)) {
        proxy._removeResource(uri)
        proxiedResources.delete(uri)
        proxiedTemplates.delete(uri)
      }
    }
  }

  async function resyncPrompts(client: Client): Promise<void> {
    // client.listPrompts() with no cursor auto-aggregates every page for us.
    const { prompts } = await client.listPrompts()

    const incoming = new Set(prompts.map((p) => p.name))

    for (const name of proxiedPrompts) {
      if (!incoming.has(name)) {
        proxy._removePrompt(name)
        proxiedPrompts.delete(name)
      }
    }

    for (const prompt of prompts) {
      if (!proxiedPrompts.has(prompt.name)) {
        proxy.prompt(
          {
            name: prompt.name,
            description: prompt.description,
            ...(prompt.arguments?.length ? { arguments: prompt.arguments } : {}),
          },
          async (args?: Record<string, string>) => {
            const result = await run((upstream) => upstream.getPrompt({ name: prompt.name, arguments: args }))
            return new PromptResult(result.messages as PromptMessage[], result.description)
          },
        )
        proxiedPrompts.add(prompt.name)
      }
    }

    lastSync.prompts = Date.now()
  }

  // Share an in-progress refresh of each catalog across concurrent list requests.
  const resync = {
    tools: resyncTools,
    resources: resyncResources,
    resourceTemplates: resyncResourceTemplates,
    prompts: resyncPrompts,
  }
  type CatalogKind = keyof typeof resync
  const refreshing: Partial<Record<CatalogKind, Promise<void>>> = {}
  const invalidated = new Set<CatalogKind>()
  async function refreshCatalog(kind: CatalogKind): Promise<void> {
    try {
      do {
        invalidated.delete(kind)
        await run(resync[kind]).catch((err) => {
          if (err instanceof ProtocolError && err.code === -32601) lastSync[kind] = Date.now()
          logProbeFailure(logger, kind, err)
        })
      } while (invalidated.has(kind))
    } finally {
      delete refreshing[kind]
    }
  }
  function refresh(kind: CatalogKind): Promise<void> {
    return refreshing[kind] ??= refreshCatalog(kind)
  }
  function invalidate(kind: CatalogKind): void {
    // A notification during a list operation can invalidate its snapshot.
    invalidated.add(kind)
    void refresh(kind)
  }

  if (sessions) {
    // Group initial discovery on the bootstrap connection. Forwarding
    // handlers acquire their own connections in request-scoped mode.
    if (client) {
      await Promise.all((Object.keys(resync) as CatalogKind[]).map((kind) => resync[kind](client).catch((err) => {
        if (err instanceof ProtocolError && err.code === -32601) lastSync[kind] = Date.now()
        logProbeFailure(logger, kind, err)
      })))
    }
    proxy._addCatalogRefresh(async (kind) => {
      if (cacheTtl === 0 && lastSync[kind] !== 0) return
      if (Date.now() - lastSync[kind] >= cacheTtl) await refresh(kind)
    })
    proxy._addCloseCallback(() => sessions.close())
  } else {
    client!.setNotificationHandler('notifications/tools/list_changed', () => invalidate('tools'))
    client!.setNotificationHandler('notifications/resources/list_changed', () => {
      invalidate('resources')
      invalidate('resourceTemplates')
    })
    client!.setNotificationHandler('notifications/prompts/list_changed', () => invalidate('prompts'))
    // Install notification handlers before collecting the initial snapshots.
    await Promise.all((Object.keys(resync) as CatalogKind[]).map(refresh))

    if (cacheTtl > 0) {
      proxy.use({
        async onListTools(ctx, next) {
          if (Date.now() - lastSync.tools > cacheTtl) await refresh('tools')
          return next()
        },
        async onListResources(ctx, next) {
          if (Date.now() - lastSync.resources > cacheTtl) await refresh('resources')
          return next()
        },
        async onListResourceTemplates(ctx, next) {
          if (Date.now() - lastSync.resourceTemplates > cacheTtl) await refresh('resourceTemplates')
          return next()
        },
        async onListPrompts(ctx, next) {
          if (Date.now() - lastSync.prompts > cacheTtl) await refresh('prompts')
          return next()
        },
      })
    }

    proxy._addCloseCallback(() => client!.close())
  }

  return proxy
}

/**
 * Create a FastMCP instance that forwards requests to a remote MCP server.
 * The returned instance can be mounted onto a parent server via `parent.mount(proxy)`.
 *
 * Persistent sessions refresh component lists on backend notifications and
 * cache expiry. Request-scoped HTTP sessions refresh lists on cache expiry.
 */
export async function createProxy(config: ProxyTransport, name?: string): Promise<FastMCP> {
  const options = { skills: config.skills, cacheTtl: config.cacheTtl, name, logger: config.logger, logLevel: config.logLevel }
  const newClient = () => new Client(
    { name: name ?? 'fastmcp-proxy', version: '0.0.1' },
    { capabilities: config.skills ? { extensions: { [SKILLS_EXTENSION_ID]: {} } } : {},
      ...(config.skills ? { versionNegotiation: { mode: 'auto' as const } } : {}) },
  )

  if (config.type === 'stdio') {
    const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
    const client = newClient()
    await client.connect(new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: config.env,
      cwd: config.cwd,
    }))
    return buildProxyFromClient(client, options)
  }

  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
  const url = new URL(config.url)
  const newTransport = () => new StreamableHTTPClientTransport(url, { requestInit: config.requestInit })

  if (config.sessionScope !== 'request') {
    const client = newClient()
    await client.connect(newTransport())
    return buildProxyFromClient(client, options)
  }

  let closed = false
  const active = new Set<() => Promise<void>>()
  const sessions: RequestSessions = {
    async run(operation) {
      if (closed) throw new Error('MCP proxy is closed')
      const client = newClient()
      const transport = newTransport()
      let releasing: Promise<void> | undefined
      const release = () => releasing ??= (async () => {
        const { sessionId, protocolVersion } = transport
        await client.close().catch(() => {})
        try {
          if (!sessionId) return
          // Negotiation or shutdown can abort the operation transport while
          // leaving a known session allocated upstream.
          const cleanup = new StreamableHTTPClientTransport(url, {
            requestInit: config.requestInit, sessionId, protocolVersion,
          })
          let timeout: ReturnType<typeof setTimeout> | undefined
          try {
            await cleanup.start()
            await Promise.race([
              cleanup.terminateSession().catch(() => {}),
              new Promise<void>((resolve) => { timeout = setTimeout(resolve, 1_000) }),
            ])
          } finally {
            clearTimeout(timeout)
            await cleanup.close().catch(() => {})
          }
        } finally {
          active.delete(release)
        }
      })()
      active.add(release)
      try {
        await client.connect(transport)
        if (closed) throw new Error('MCP proxy is closed')
        return await operation(client)
      } finally {
        await release()
      }
    },
    async close() {
      closed = true
      await Promise.all([...active].map((release) => release()))
    },
  }

  let connected = false
  try {
    return await sessions.run((client) => {
      connected = true
      return buildProxy(client, options, sessions)
    })
  } catch (error) {
    if (connected) throw error
    const proxy = await buildProxy(undefined, options, sessions)
    logProbeFailure(proxy._logger, 'initial connection', error)
    return proxy
  }
}
