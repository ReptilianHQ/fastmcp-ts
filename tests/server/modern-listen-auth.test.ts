import { describe, it, expect, afterEach } from 'vitest'
import { Client, BearerAuth } from 'fastmcp-ts/client'
import { FastMCP, staticTokenVerifier, requireScopes } from 'fastmcp-ts/server'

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
    const connect = async (token: string) => {
      const client = await Client.connect(url, {
        auth: new BearerAuth(token),
        versionNegotiation: { mode: { pin: '2026-07-28' } },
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
    await reader.subscribeResource('gated://r', (u) => { readerSeen.push(u) }).catch(() => {})
    await reader.subscribeResource('open://r', (u) => { readerSeen.push(u) })
    await admin.subscribeResource('gated://r', (u) => { adminSeen.push(u) })
    await tick()

    mcp.notifyResourceUpdated('gated://r')
    mcp.notifyResourceUpdated('open://r')
    await tick()

    expect(adminSeen).toEqual(['gated://r'])
    expect(readerSeen).toEqual(['open://r'])
  })
})
