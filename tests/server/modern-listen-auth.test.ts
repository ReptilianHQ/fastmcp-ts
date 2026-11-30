import { describe, it, expect, afterEach, vi } from 'vitest'
import { Client, BearerAuth } from 'fastmcp-ts/client'
import { FastMCP, staticTokenVerifier, requireScopes, Skill } from 'fastmcp-ts/server'

const tick = (ms = 150) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('Server — modern subscriptions/listen honours per-resource auth', () => {
  const cleanup: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const c of cleanup.splice(0).reverse()) await c().catch(() => {})
  })

  async function setup() {
    const mcp = new FastMCP({
      name: 'listen-auth',
      auth: staticTokenVerifier({
        reader: { scopes: ['read'] },
        admin: { scopes: ['admin'] },
      }),
    })
    mcp.resource({ uri: 'gated://r', name: 'gated', auth: requireScopes('admin') }, () => 'secret')
    mcp.resource({ uri: 'open://r', name: 'open' }, () => 'public')
    cleanup.push(() => mcp.close())
    await mcp.run({ transport: 'http', port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${mcp.address!.port}/mcp`
    const connect = async (token: string, mode: 'legacy' | { pin: '2026-07-28' } = { pin: '2026-07-28' }) => {
      const client = await Client.connect(url, {
        auth: new BearerAuth(token),
        versionNegotiation: { mode },
      })
      cleanup.push(() => client.close())
      return client
    }
    return { mcp, connect }
  }

  it('does not deliver updates for a gated URI to a caller without the scope', async () => {
    const { mcp, connect } = await setup()
    const reader = await connect('reader')
    const admin = await connect('admin')
    const readerSeen: string[] = []
    const adminSeen: string[] = []
    await expect(reader.subscribeResource('gated://r', (u) => { readerSeen.push(u) })).rejects.toThrow(/did not honor/)
    await reader.subscribeResource('open://r', (u) => { readerSeen.push(u) })
    await admin.subscribeResource('gated://r', (u) => { adminSeen.push(u) })
    await tick()

    mcp.notifyResourceUpdated('gated://r')
    mcp.notifyResourceUpdated('open://r')
    await tick()

    expect(adminSeen).toEqual(['gated://r'])
    expect(readerSeen).toEqual(['open://r'])
  })

  it('answers unknown and forbidden URIs identically (no existence oracle)', async () => {
    const { connect } = await setup()
    const reader = await connect('reader')
    const msg = async (uri: string) =>
      reader.subscribeResource(uri, () => {}).then(() => 'ok', (e: Error) => e.message.replace(uri, '<uri>').replace(JSON.stringify(uri), '<uri>'))
    expect(await msg('gated://r')).toBe(await msg('nope://missing'))
  })

  it('gates a template resource with auth by concrete instance URI', async () => {
    const { mcp, connect } = await setup()
    mcp.resource({ uri: 'tmpl://{id}', name: 'tmpl', auth: requireScopes('admin') }, () => 'x')
    const reader = await connect('reader')
    const admin = await connect('admin')
    const rs: string[] = []
    const as: string[] = []
    await expect(reader.subscribeResource('tmpl://1', (u) => { rs.push(u) })).rejects.toThrow(/did not honor/)
    await admin.subscribeResource('tmpl://1', (u) => { as.push(u) })
    mcp.notifyResourceUpdated('tmpl://1')
    await tick()
    expect(rs).toEqual([])
    expect(as).toEqual(['tmpl://1'])
  })

  it('gates a resource mounted with mount({ auth })', async () => {
    const { mcp, connect } = await setup()
    const child = new FastMCP({ name: 'child' })
    child.resource({ uri: 'kid://r', name: 'kid' }, () => 'x')
    mcp.mount(child, 'k', { auth: requireScopes('admin') })
    const reader = await connect('reader')
    const admin = await connect('admin')
    const rs: string[] = []
    const as: string[] = []
    await expect(reader.subscribeResource('kid://k/r', (u) => { rs.push(u) })).rejects.toThrow(/did not honor/)
    await admin.subscribeResource('kid://k/r', (u) => { as.push(u) })
    mcp.notifyResourceUpdated('kid://k/r')
    await tick()
    expect(rs).toEqual([])
    expect(as).toEqual(['kid://k/r'])
  })

  it.each(['modern', 'legacy'] as const)('refuses subscriptions to synthetic Skill URIs (%s)', async (era) => {
    const { mcp, connect } = await setup()
    const child = new FastMCP({ name: 'skills' }).skills([
      await Skill.create({ name: 'review', description: 'Review code', instructions: 'Read the diff.' }),
    ])
    mcp.mount(child, 'team', { auth: requireScopes('admin') })
    const mode = era === 'legacy' ? 'legacy' : { pin: '2026-07-28' as const }
    const reader = await connect('reader', mode)
    const admin = await connect('admin', mode)
    const skill = 'skill://team/review/SKILL.md'
    const refusal = era === 'legacy' ? /Unknown resource/ : /did not honor/

    await expect(reader.readResource(skill)).rejects.toThrow()
    await expect(admin.readResource(skill)).resolves.toHaveLength(1)
    await expect(reader.subscribeResource(skill, () => {})).rejects.toThrow(refusal)
    await expect(reader.subscribeResource('skill://missing/SKILL.md', () => {})).rejects.toThrow(refusal)
    await reader.subscribeResource('open://r', () => {})
  })

  describe('fetch() entrypoint', () => {
    async function listen(mcp: FastMCP, subs: string[], token: string, withParsedBody: boolean, methodHeader = 'subscriptions/listen') {
      const body = {
        jsonrpc: '2.0',
        id: 1,
        method: 'subscriptions/listen',
        params: { notifications: { resourceSubscriptions: subs }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
      }
      const ctl = new AbortController()
      const res = await mcp.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          signal: ctl.signal,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': methodHeader,
          },
          body: JSON.stringify(body),
        }),
        { authInfo: { token, clientId: 'c', scopes: token === 'admin' ? ['admin'] : ['read'] }, ...(withParsedBody ? { parsedBody: body } : {}) },
      )
      const reader = res.body!.getReader()
      let text = ''
      const dec = new TextDecoder()
      for (let i = 0; i < 5 && !text.includes('acknowledged'); i++) {
        const { value, done } = await reader.read()
        if (done) break
        text += dec.decode(value)
      }
      ctl.abort()
      await reader.cancel().catch(() => {})
      return text
    }

    it('reports each refused URI once after the SDK accepts the listen request', async () => {
      const denied = vi.fn()
      const mcp = new FastMCP({ name: 'listen-audit', onAuthorizationDenied: denied })
      mcp.resource({ uri: 'gated://r', name: 'gated', auth: requireScopes('admin') }, () => 's')
      mcp.resource({ uri: 'open://r', name: 'open' }, () => 'p')
      cleanup.push(() => mcp.close())

      const rejected = await listen(mcp, ['gated://r'], 'reader', false, 'tools/list')
      expect(rejected).not.toContain('acknowledged')
      expect(denied).not.toHaveBeenCalled()

      const accepted = await listen(mcp, ['gated://r', 'gated://r', 'open://r'], 'reader', false)
      expect(accepted).toContain('open://r')
      expect(accepted).not.toContain('gated://r')
      expect(denied.mock.calls).toEqual([[{
        kind: 'resource', target: 'gated://r', principal: { clientId: 'c', claims: {} },
      }]])
    })

    // Counts Request.clone() calls, which is how the SDK's capped reader (and
    // `_withParsedBody`) read a body without consuming the original. It pins "one
    // read by FastMCP"; if the SDK itself starts cloning, update the expected count.
    it('reads and parses the request body only once on the fetch() path', async () => {
      const mcp = new FastMCP({ name: 'fetch-once' })
      mcp.resource({ uri: 'open://r', name: 'open' }, () => 'p')
      cleanup.push(() => mcp.close())
      const ctl = new AbortController()
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        signal: ctl.signal,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'subscriptions/listen',
          params: { notifications: { resourceSubscriptions: ['open://r'] }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
        }),
      })
      let clones = 0
      const realClone = req.clone.bind(req)
      req.clone = () => { clones++; return realClone() }
      const res = await mcp.fetch(req)
      const reader = res.body!.getReader()
      const { value } = await reader.read()
      expect(new TextDecoder().decode(value)).toContain('open://r')
      ctl.abort()
      await reader.cancel().catch(() => {})
      expect(clones).toBe(1)
    })

    it('returns 413 for an oversized streamed body with no content-length, without buffering it', async () => {
      const mcp = new FastMCP({ name: 'fetch-big' })
      cleanup.push(() => mcp.close())
      const chunk = new Uint8Array(1024 * 1024).fill(32)
      let sent = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent++ < 6) c.enqueue(chunk)
          else c.close()
        },
      })
      const res = await mcp.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' },
          body: stream,
          duplex: 'half',
        } as RequestInit),
      )
      expect(res.status).toBe(413)
    })

    it('reads an oversized streamed body exactly twice and answers 413', async () => {
      const mcp = new FastMCP({ name: 'fetch-big-once' })
      cleanup.push(() => mcp.close())
      const chunk = new Uint8Array(1024 * 1024).fill(32)
      let sent = 0
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' },
        body: new ReadableStream<Uint8Array>({ pull(c) { if (sent++ < 6) c.enqueue(chunk); else c.close() } }),
        duplex: 'half',
      } as RequestInit)
      let clones = 0
      const realClone = req.clone.bind(req)
      req.clone = () => { clones++; return realClone() }
      expect((await mcp.fetch(req)).status).toBe(413)
      // One capped read by FastMCP plus the one the SDK handler makes to produce its 413
      // (was 4 reads before the gate short-circuited on a failed parse).
      expect(clones).toBe(2)
    })

    it('answers invalid JSON with a parse error, reading the body once', async () => {
      const mcp = new FastMCP({ name: 'fetch-bad-json' })
      cleanup.push(() => mcp.close())
      const req = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: '{not json',
      })
      let clones = 0
      const realClone = req.clone.bind(req)
      req.clone = () => { clones++; return realClone() }
      const res = await mcp.fetch(req)
      expect(res.status).toBe(400)
      expect(await res.text()).toContain('-32700')
      expect(clones).toBe(1)
    })

    for (const withParsedBody of [false, true]) {
      it(`narrows the honored filter (parsedBody: ${withParsedBody})`, async () => {
        const mcp = new FastMCP({
          name: 'fetch-listen',
          auth: staticTokenVerifier({ reader: { scopes: ['read'] }, admin: { scopes: ['admin'] } }),
        })
        mcp.resource({ uri: 'gated://r', name: 'gated', auth: requireScopes('admin') }, () => 's')
        mcp.resource({ uri: 'open://r', name: 'open' }, () => 'p')
        cleanup.push(() => mcp.close())
        const denied = await listen(mcp, ['gated://r', 'open://r', 'nope://x'], 'reader', withParsedBody)
        expect(denied).toContain('open://r')
        expect(denied).not.toContain('gated://r')
        expect(denied).not.toContain('nope://x')
        const allowed = await listen(mcp, ['gated://r'], 'admin', withParsedBody)
        expect(allowed).toContain('gated://r')
      })
    }
  })
})
