import { describe, it, expect, afterEach } from 'vitest'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { FastMCP } from '../../src/server/FastMCP'

async function connect(server: FastMCP): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  const [c, s] = InMemoryTransport.createLinkedPair()
  await server.connect(s)
  await client.connect(c)
  return client
}

describe('Server — mount keeps the parent in sync with the child', () => {
  const servers: FastMCP[] = []
  const clients: Client[] = []
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => {})
    for (const s of servers.splice(0)) await s.close().catch(() => {})
  })
  const track = (s: FastMCP) => (servers.push(s), s)

  it('re-registering a child tool replaces the mirror instead of throwing', async () => {
    const child = track(new FastMCP({ name: 'child' }))
    child.tool({ name: 'greet', description: 'v1' }, () => 'one')
    const parent = track(new FastMCP({ name: 'parent' }))
    parent.mount(child, 'p')

    // This is what a createProxy resync does after the remote changes a tool.
    child._removeTool('greet')
    expect(() => child.tool({ name: 'greet', description: 'v2' }, () => 'two')).not.toThrow()

    const client = await connect(parent)
    clients.push(client)
    const { tools } = await client.listTools()
    expect(tools.filter((t) => t.name === 'p_greet').map((t) => t.description)).toEqual(['v2'])
    const res = await client.callTool({ name: 'p_greet', arguments: {} })
    expect((res.content as Array<{ text: string }>)[0]!.text).toBe('two')
  })

  it('overwriting a child tool in place also replaces the mirror', async () => {
    const child = track(new FastMCP({ name: 'child' }))
    child.tool({ name: 'greet', description: 'v1' }, () => 'one')
    const parent = track(new FastMCP({ name: 'parent' }))
    parent.mount(child)
    expect(() => child.tool({ name: 'greet', description: 'v2' }, () => 'two')).not.toThrow()
    const client = await connect(parent)
    clients.push(client)
    const res = await client.callTool({ name: 'greet', arguments: {} })
    expect((res.content as Array<{ text: string }>)[0]!.text).toBe('two')
  })

  it('removing a child tool, resource and prompt removes the mirrors (prefixed and unprefixed)', async () => {
    for (const prefix of ['p', undefined]) {
      const child = track(new FastMCP({ name: 'child' }))
      child.tool({ name: 't', description: 't' }, () => 'x')
      child.resource({ uri: 'data://r', name: 'r' }, () => 'x')
      child.resource({ uri: 'data://items/{id}', name: 'items' }, () => 'x')
      child.prompt({ name: 'pr', description: 'pr' }, () => 'x')
      const parent = track(new FastMCP({ name: 'parent' }))
      parent.mount(child, prefix)
      const client = await connect(parent)
      clients.push(client)
      expect((await client.listTools()).tools).toHaveLength(1)
      expect((await client.listResources()).resources).toHaveLength(1)
      expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(1)
      expect((await client.listPrompts()).prompts).toHaveLength(1)

      child._removeTool('t')
      child._removeResource('data://r')
      child._removeResource('data://items/{id}')
      child._removePrompt('pr')

      expect((await client.listTools()).tools).toHaveLength(0)
      expect((await client.listResources()).resources).toHaveLength(0)
      expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(0)
      expect((await client.listPrompts()).prompts).toHaveLength(0)
    }
  })

  it('removal and replacement cascade through a nested mount', async () => {
    const leaf = track(new FastMCP({ name: 'leaf' }))
    leaf.tool({ name: 't', description: 'v1' }, () => 'one')
    const mid = track(new FastMCP({ name: 'mid' }))
    mid.mount(leaf, 'a')
    const top = track(new FastMCP({ name: 'top' }))
    top.mount(mid, 'b')
    const client = await connect(top)
    clients.push(client)
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['b_a_t'])

    leaf._removeTool('t')
    expect((await client.listTools()).tools).toHaveLength(0)
    expect(() => leaf.tool({ name: 't', description: 'v2' }, () => 'two')).not.toThrow()
    expect((await client.listTools()).tools.map((t) => t.description)).toEqual(['v2'])
  })

  it('still reports a collision with a component the parent owns', () => {
    const child = track(new FastMCP({ name: 'child' }))
    const parent = track(new FastMCP({ name: 'parent' }))
    parent.tool({ name: 'p_t', description: 'own' }, () => 'x')
    parent.mount(child, 'p')
    expect(() => child.tool({ name: 't', description: 'clash' }, () => 'x')).toThrow(/collision/i)
  })

  it('a collision thrown further up the mount chain still propagates, and the mirror stays removable', () => {
    const leaf = track(new FastMCP({ name: 'leaf' }))
    const mid = track(new FastMCP({ name: 'mid' }))
    mid.mount(leaf, 'a')
    const top = track(new FastMCP({ name: 'top' }))
    top.tool({ name: 'b_a_t', description: 'own' }, () => 'own')
    top.mount(mid, 'b')

    expect(() => leaf.tool({ name: 't', description: 'x' }, () => 'x')).toThrow(/collision/i)
    // mid still mirrored it before top refused, and ownership was recorded, so removal cleans mid up.
    expect(mid._removeTool('a_t')).toBe(true)
    leaf._removeTool('t')
    expect(top._removeTool('b_a_t')).toBe(true) // top's own entry was never touched
  })

  it('a parent that replaces a mirror takes it over: child removal and re-registration leave it alone', () => {
    const child = track(new FastMCP({ name: 'child' }))
    child.tool({ name: 't', description: 'c' }, () => 'x')
    child.resource({ uri: 'data://r', name: 'r' }, () => 'x')
    child.prompt({ name: 'pr', description: 'c' }, () => 'x')
    const parent = track(new FastMCP({ name: 'parent' }))
    parent.mount(child, 'p')

    // Case 1: the parent removes the mirror, then registers its own entry under the same key.
    parent._removeTool('p_t')
    parent.tool({ name: 'p_t', description: 'own' }, () => 'own')
    parent._removeResource('data://p/r')
    parent.resource({ uri: 'data://p/r', name: 'own' }, () => 'own')
    parent._removePrompt('p_pr')
    parent.prompt({ name: 'p_pr', description: 'own' }, () => 'own')
    child._removeTool('t')
    child._removeResource('data://r')
    child._removePrompt('pr')
    expect(parent._removeTool('p_t')).toBe(true)
    expect(parent._removeResource('data://p/r')).toBe(true)
    expect(parent._removePrompt('p_pr')).toBe(true)
  })

  it('a parent that overwrites a live mirror makes a later child registration collide', () => {
    const child = track(new FastMCP({ name: 'child' }))
    child.tool({ name: 't', description: 'c' }, () => 'x')
    child.resource({ uri: 'data://r', name: 'r' }, () => 'x')
    child.prompt({ name: 'pr', description: 'c' }, () => 'x')
    const parent = track(new FastMCP({ name: 'parent' }))
    parent.mount(child, 'p')

    parent.tool({ name: 'p_t', description: 'own' }, () => 'own')
    parent.resource({ uri: 'data://p/r', name: 'own' }, () => 'own')
    parent.prompt({ name: 'p_pr', description: 'own' }, () => 'own')
    expect(() => child.tool({ name: 't', description: 'c2' }, () => 'x')).toThrow(/collision/i)
    expect(() => child.resource({ uri: 'data://r', name: 'r2' }, () => 'x')).toThrow(/collision/i)
    expect(() => child.prompt({ name: 'pr', description: 'c2' }, () => 'x')).toThrow(/collision/i)
    // The parent's own entries are untouched.
    expect(parent._removeTool('p_t')).toBe(true)
  })
})

describe('Server — HTTP body handling on run()', () => {
  it.each(['{not json', ''])('answers a POST with body %j with a JSON-RPC parse error', async (body) => {
    const mcp = new FastMCP({ name: 'http-body' })
    await mcp.run({ transport: 'http', port: 0, host: '127.0.0.1' })
    try {
      const { port, path } = mcp.address!
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body,
      })
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('-32700')
    } finally {
      await mcp.close()
    }
  })
})
