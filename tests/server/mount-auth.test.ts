import { describe, it, expect, afterEach, vi } from 'vitest'
import { AuthorizationError, FastMCP, staticTokenVerifier, requireScopes } from 'fastmcp-ts/server'
import { connectHttpClient } from '../helpers/http'

const MOUNT_SCOPE = 'ops'

async function start(parent: FastMCP): Promise<URL> {
  await parent.run({ transport: 'http', port: 0, host: '127.0.0.1' })
  const { port, path } = parent.address!
  return new URL(`http://127.0.0.1:${port}${path}`)
}

function decodeCursor(cursor: string): string {
  return Buffer.from(cursor, 'base64url').toString('utf8')
}

describe('Server — mount({ auth })', () => {
  const cleanup: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const c of cleanup.splice(0).reverse()) await c().catch(() => {})
  })

  const verifier = staticTokenVerifier({
    none: { scopes: ['read'] },
    ops: { scopes: [MOUNT_SCOPE] },
    admin: { scopes: [MOUNT_SCOPE, 'admin'] },
  })

  function build(opts: { pageSize?: number; onAuthorizationDenied?: ConstructorParameters<typeof FastMCP>[0]['onAuthorizationDenied'] } = {}) {
    const child = new FastMCP({ name: 'child' })
    for (let i = 0; i < 5; i++) child.tool({ name: `hidden${i}`, description: 'd' }, () => 'x')
    child.resource({ uri: 'secret://static', name: 'static' }, () => 'classified')
    child.resource(
      { uri: 'secret://{id}', name: 'tmpl', complete: { id: () => ['a', 'b'] } },
      (params) => `item ${params?.id}`,
    )
    child.prompt({ name: 'hidden-prompt', arguments: [{ name: 'q', complete: () => ['one'] }] }, () => 'hi')
    const parent = new FastMCP({ name: 'parent', auth: verifier, toolsPageSize: opts.pageSize, onAuthorizationDenied: opts.onAuthorizationDenied })
    for (let i = 0; i < 3; i++) parent.tool({ name: `own${i}`, description: 'd' }, () => 'own')
    parent.mount(child, 'p', { auth: requireScopes(MOUNT_SCOPE) })
    cleanup.push(() => parent.close())
    return { parent, child }
  }

  async function connect(parent: FastMCP, token: string) {
    const { client, close } = await connectHttpClient(await start(parent), token)
    cleanup.push(close)
    return client
  }

  it('hides mounted entries from a caller without the scope, across every page and cursor', async () => {
    const observe = vi.fn()
    const { parent } = build({ pageSize: 2, onAuthorizationDenied: observe })
    const client = await connect(parent, 'none')
    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = await client.request({ method: 'tools/list', params: cursor ? { cursor } : {} })
      expect(page.tools.length).toBeLessThanOrEqual(2)
      seen.push(...page.tools.map((t) => t.name))
      cursor = page.nextCursor
      if (cursor) expect(decodeCursor(cursor)).not.toMatch(/hidden/)
    } while (cursor)
    expect(seen.sort()).toEqual(['own0', 'own1', 'own2'])
    expect(seen.join()).not.toMatch(/hidden/)

    expect((await client.listResources()).resources).toEqual([])
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([])
    expect((await client.listPrompts()).prompts).toEqual([])
    expect(observe).not.toHaveBeenCalled()
  })

  it('shows everything to a caller with the scope', async () => {
    const { parent } = build({ pageSize: 2 })
    const client = await connect(parent, 'ops')
    const names: string[] = []
    let cursor: string | undefined
    do {
      const page = await client.request({ method: 'tools/list', params: cursor ? { cursor } : {} })
      names.push(...page.tools.map((t) => t.name))
      cursor = page.nextCursor
    } while (cursor)
    expect(names).toHaveLength(8)
    expect(names).toContain('p_hidden4')
    expect((await client.listResources()).resources.map((r) => r.uri)).toContain('secret://p/static')
    expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(1)
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(['p_hidden-prompt'])
  })

  it('refuses calls, reads, gets, completion and subscribe without the scope', async () => {
    const observe = vi.fn()
    const { parent } = build({ onAuthorizationDenied: observe })
    const denied = await connect(parent, 'none')
    await expect(denied.callTool({ name: 'p_hidden0', arguments: {} })).rejects.toThrow(/Missing required scope/)
    await expect(denied.readResource({ uri: 'secret://p/static' })).rejects.toThrow(/Missing required scope/)
    await expect(denied.readResource({ uri: 'secret://p/42' })).rejects.toThrow(/Missing required scope/)
    await expect(denied.getPrompt({ name: 'p_hidden-prompt' })).rejects.toThrow(/Missing required scope/)
    await expect(
      denied.complete({ ref: { type: 'ref/prompt', name: 'p_hidden-prompt' }, argument: { name: 'q', value: '' } }),
    ).rejects.toThrow(/Missing required scope/)
    await expect(
      denied.complete({ ref: { type: 'ref/resource', uri: 'secret://p/{id}' }, argument: { name: 'id', value: '' } }),
    ).rejects.toThrow(/Missing required scope/)
    await expect(denied.subscribeResource({ uri: 'secret://p/static' })).rejects.toThrow(/Missing required scope/)

    const ok = await connect(parent, 'ops')
    expect((await ok.callTool({ name: 'p_hidden0', arguments: {} })).isError).not.toBe(true)
    expect((await ok.readResource({ uri: 'secret://p/static' })).contents).toHaveLength(1)
    expect((await ok.getPrompt({ name: 'p_hidden-prompt' })).messages).toHaveLength(1)
    const c = await ok.complete({ ref: { type: 'ref/resource', uri: 'secret://p/{id}' }, argument: { name: 'id', value: '' } })
    expect(c.completion.values).toEqual(['a', 'b'])
    await ok.subscribeResource({ uri: 'secret://p/static' })

    const targets = observe.mock.calls.map(([event]) => [event.kind, event.target])
    expect(targets).toEqual([
      ['tool', 'p_hidden0'],
      ['resource', 'secret://p/static'],
      ['resource', 'secret://p/42'],
      ['prompt', 'p_hidden-prompt'],
      ['prompt', 'p_hidden-prompt'],
      ['resource', 'secret://p/{id}'],
      ['resource', 'secret://p/static'],
    ])
    for (const [event] of observe.mock.calls) expect(event.principal).not.toHaveProperty('token')
  })

  it.each(['sync', 'async'])('reports a nested denial without letting a failing %s observer change it', async (mode) => {
    const observe = vi.fn(() => {
      const error = new Error('audit sink unavailable')
      if (mode === 'sync') throw error
      return Promise.reject(error)
    })
    const warn = vi.fn(() => {
      const error = new Error('log sink unavailable')
      if (mode === 'sync') throw error
      return Promise.reject(error)
    })
    const child = new FastMCP({ name: 'child' })
    const handler = vi.fn(() => 'should never execute')
    let checks = 0
    child.tool({
      name: 'dynamic', description: 'dynamic guard',
      auth: () => {
        if (++checks > 1) throw new AuthorizationError('Grant revoked')
      },
    }, handler)
    const middle = new FastMCP({ name: 'middle' }).mount(child, 'child')
    const parent = new FastMCP({
      name: 'parent', auth: verifier, onAuthorizationDenied: observe,
      logger: { debug: () => {}, info: () => {}, warn, error: () => {} },
    }).mount(middle, 'middle', { auth: requireScopes(MOUNT_SCOPE) })
    cleanup.push(() => parent.close())

    const client = await connect(parent, 'ops')
    await expect(client.callTool({ name: 'middle_child_dynamic', arguments: {} })).rejects.toThrow('Grant revoked')
    expect(handler).not.toHaveBeenCalled()
    expect(observe.mock.calls).toEqual([[expect.objectContaining({ kind: 'tool', target: 'middle_child_dynamic' })]])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('covers components the child registers after mounting', async () => {
    const { parent, child } = build()
    child.tool({ name: 'late-tool', description: 'd' }, () => 'x')
    child.resource({ uri: 'late://r', name: 'late' }, () => 'x')
    child.prompt({ name: 'late-prompt' }, () => 'x')
    const denied = await connect(parent, 'none')
    expect((await denied.listTools()).tools.map((t) => t.name)).not.toContain('p_late-tool')
    expect((await denied.listResources()).resources).toEqual([])
    expect((await denied.listPrompts()).prompts).toEqual([])
    await expect(denied.callTool({ name: 'p_late-tool', arguments: {} })).rejects.toThrow(/Missing required scope/)
    await expect(denied.readResource({ uri: 'late://p/r' })).rejects.toThrow(/Missing required scope/)
    await expect(denied.getPrompt({ name: 'p_late-prompt' })).rejects.toThrow(/Missing required scope/)
  })

  it("still enforces the child's own auth in addition to the mount check", async () => {
    const child = new FastMCP({ name: 'child' })
    child.tool({ name: 'plain', description: 'd' }, () => 'x')
    child.tool({ name: 'admin-only', description: 'd', auth: requireScopes('admin') }, () => 'x')
    const parent = new FastMCP({ name: 'parent', auth: verifier })
    parent.mount(child, 'p', { auth: requireScopes(MOUNT_SCOPE) })
    cleanup.push(() => parent.close())
    const url = await start(parent)

    const ops = await connectHttpClient(url, 'ops')
    cleanup.push(ops.close)
    expect((await ops.client.listTools()).tools.map((t) => t.name)).toEqual(['p_plain'])
    await expect(ops.client.callTool({ name: 'p_admin-only', arguments: {} })).rejects.toThrow(/admin/)

    const admin = await connectHttpClient(url, 'admin')
    cleanup.push(admin.close)
    expect((await admin.client.listTools()).tools.map((t) => t.name).sort()).toEqual(['p_admin-only', 'p_plain'])
  })

  it('without options, mounting adds no check', async () => {
    const child = new FastMCP({ name: 'child' })
    child.tool({ name: 'plain', description: 'd' }, () => 'x')
    const parent = new FastMCP({ name: 'parent', auth: verifier })
    parent.mount(child, 'p')
    cleanup.push(() => parent.close())
    const c = await connectHttpClient(await start(parent), 'none')
    cleanup.push(c.close)
    expect((await c.client.listTools()).tools.map((t) => t.name)).toEqual(['p_plain'])
  })

  it('throws when an already-mounted child is mounted again with auth', () => {
    const child = new FastMCP({ name: 'child' })
    const parent = new FastMCP({ name: 'parent' })
    parent.mount(child, 'p')
    expect(() => parent.mount(child, 'p', { auth: requireScopes(MOUNT_SCOPE) })).toThrow(/already mounted/)
    expect(() => parent.mount(child, 'p')).not.toThrow()
  })
})
