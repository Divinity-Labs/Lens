import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { BazaarMcpServer } from '../src/mcp/server'
import { createLensAssetQueries } from '../src/mcp/lensDataQueries'
import type { McpLimits } from '../src/mcp/limits'
import type { LensAssetQueries } from '../src/mcp/assetTools'

// Hoist mock functions so one mocked metadata backend answers both REST and MCP.
const {
  mockLoadAccount,
  mockAssetsCall,
  mockSsrfSafeFetch,
  mockAssertUrlSafe,
  mockGetCachedAsset,
  mockGetCachedLastGoodAsset,
  mockSetCachedAsset,
  mockDbFindMany,
  mockGetActivePairs,
} = vi.hoisted(() => ({
  mockLoadAccount: vi.fn(),
  mockAssetsCall: vi.fn(),
  mockSsrfSafeFetch: vi.fn(),
  mockAssertUrlSafe: vi.fn(),
  mockGetCachedAsset: vi.fn(),
  mockGetCachedLastGoodAsset: vi.fn(),
  mockSetCachedAsset: vi.fn(),
  mockDbFindMany: vi.fn(),
  mockGetActivePairs: vi.fn(),
}))

vi.mock('../src/db', () => ({
  prisma: {
    pairConfig: {
      findMany: mockDbFindMany,
    },
  },
  pgPool: { query: vi.fn() },
}))

vi.mock('../src/redis', () => ({
  getCachedAsset: mockGetCachedAsset,
  getCachedLastGoodAsset: mockGetCachedLastGoodAsset,
  setCachedAsset: mockSetCachedAsset,
  getCachedPrice: vi.fn().mockResolvedValue(null),
  setCachedPrice: vi.fn().mockResolvedValue(undefined),
  redis: { get: vi.fn(), set: vi.fn(), on: vi.fn() },
}))

vi.mock('../src/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('../src/network/clients', () => ({
  getHorizonServer: vi.fn(() => ({
    loadAccount: mockLoadAccount,
    assets: () => ({
      forCode: () => ({
        forIssuer: () => ({
          call: mockAssetsCall,
        }),
      }),
    }),
  })),
  getRpcServer: vi.fn(),
  resetNetworkClients: vi.fn(),
}))

vi.mock('../src/net/ssrf', () => ({
  assertUrlSafe: mockAssertUrlSafe,
  ssrfSafeFetch: mockSsrfSafeFetch,
  SsrfError: class SsrfError extends Error {
    reason: string
    constructor(reason: string, message: string) {
      super(message)
      this.reason = reason
    }
  },
}))

vi.mock('../src/pairsRegistry', () => ({
  getActivePairs: mockGetActivePairs,
  hasPair: vi.fn().mockReturnValue(false),
  registerPair: vi.fn(),
  persistPair: vi.fn(),
  parseAssetStr: vi.fn(),
  makePairKey: vi.fn(),
}))

import { registerNetworkSelector } from '../src/middleware/network'
import { registerAssetRoutes } from '../src/routes/assets'
import { clearAssetCache } from '../src/services/assetMetadata'
import { activeNetwork } from '../src/config'

const VERIFIED_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
const SECOND_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const VALID_CONTRACT = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'

const VERIFIED_USDC_TOML = `
[[CURRENCIES]]
code = "USDC"
issuer = "${VERIFIED_ISSUER}"
name = "USD Coin"
display_decimals = 2
contract_id = "${VALID_CONTRACT}"
`

const UNVERIFIED_TOML = `
[[CURRENCIES]]
code = "OTHER"
issuer = "${SECOND_ISSUER}"
`

function buildServer(options: { withAssets?: boolean; limits?: Partial<McpLimits>; assetQueries?: LensAssetQueries } = {}) {
  const withAssets = options.withAssets ?? true
  const queries = options.assetQueries ?? (withAssets ? createLensAssetQueries() : undefined)
  const server = new BazaarMcpServer({
    fetchWithPayment: vi.fn(),
    ...(queries ? { assetQueries: queries } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  })
  const handlers: Record<string, any> = {}
  ;(server as any).server.setRequestHandler = (schema: any, fn: any) => {
    if (schema === CallToolRequestSchema) handlers.call = fn
    if (schema === ListToolsRequestSchema) handlers.list = fn
  }
  ;(server as any).setupHandlers()
  return {
    listTools: async () => (await handlers.list()).tools,
    callTool: async (name: string, args?: Record<string, unknown>) =>
      handlers.call({ params: { name, arguments: args } }),
  }
}

async function callToolJson(server: ReturnType<typeof buildServer>, name: string, args?: Record<string, unknown>) {
  const response = await server.callTool(name, args)
  expect(response.isError, `tool ${name} errored: ${response.content[0].text}`).toBeFalsy()
  return response.structuredContent ?? JSON.parse(response.content[0].text)
}

async function buildRestApp() {
  const app = Fastify({ logger: false })
  await app.register(registerNetworkSelector)
  await registerAssetRoutes(app)
  await app.ready()
  return app
}

function mockMixedIssuersHorizon() {
  mockLoadAccount.mockImplementation(async (issuer: string) => {
    if (issuer === VERIFIED_ISSUER) {
      return { id: VERIFIED_ISSUER, home_domain: 'circle.example' }
    }
    if (issuer === SECOND_ISSUER) {
      return { id: SECOND_ISSUER, home_domain: 'unverified.example' }
    }
    return { id: issuer }
  })
  mockAssetsCall.mockResolvedValue({ records: [] })
  mockSsrfSafeFetch.mockImplementation(async (url: string) => {
    if (String(url).includes('circle.example')) {
      return { ok: true, status: 200, text: async () => VERIFIED_USDC_TOML }
    }
    if (String(url).includes('unverified.example')) {
      return { ok: true, status: 200, text: async () => UNVERIFIED_TOML }
    }
    return { ok: false, status: 404, text: async () => 'Not found' }
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T12:00:00.000Z'))
  clearAssetCache()
  mockLoadAccount.mockReset()
  mockAssetsCall.mockReset()
  mockSsrfSafeFetch.mockReset()
  mockAssertUrlSafe.mockReset().mockResolvedValue(undefined)
  mockGetCachedAsset.mockReset().mockResolvedValue(null)
  mockGetCachedLastGoodAsset.mockReset().mockResolvedValue(null)
  mockSetCachedAsset.mockReset().mockResolvedValue(undefined)
  mockGetActivePairs.mockReset().mockReturnValue([])
  mockDbFindMany.mockReset().mockResolvedValue([
    {
      network: 'testnet',
      assetACode: 'USDC',
      assetAIssuer: VERIFIED_ISSUER,
      assetBCode: 'XLM',
      assetBIssuer: null,
    },
    {
      network: 'testnet',
      assetACode: 'USDC',
      assetAIssuer: SECOND_ISSUER,
      assetBCode: 'XLM',
      assetBIssuer: null,
    },
  ])
})

afterEach(() => {
  vi.useRealTimers()
})

// ── Tool registration & descriptions ──────────────────────────────────────────

describe('lens asset MCP tools — registration', () => {
  it('advertises both asset tools alongside existing tools when assetQueries is configured', async () => {
    const server = buildServer({ withAssets: true })
    const names = (await server.listTools()).map((t: { name: string }) => t.name)
    expect(names).toEqual(expect.arrayContaining(['bazaar_search', 'paid_call']))
    expect(names).toEqual(expect.arrayContaining(['lens_list_assets', 'lens_get_asset']))
  })

  it('omits both asset tools when assetQueries is absent and refuses direct calls', async () => {
    const server = buildServer({ withAssets: false })
    const names = (await server.listTools()).map((t: { name: string }) => t.name)
    expect(names).not.toContain('lens_list_assets')
    expect(names).not.toContain('lens_get_asset')
    expect(names).toEqual(expect.arrayContaining(['bazaar_search', 'paid_call']))

    for (const name of ['lens_list_assets', 'lens_get_asset']) {
      const response = await server.callTool(name, { code: 'XLM' })
      expect(response.isError).toBe(true)
      const payload = JSON.parse(response.content[0].text)
      expect(payload.code).toBe('ERR_INTERNAL_FAILURE')
      expect(payload.reason).toMatch(/no Lens asset metadata source/)
    }
  })

  it('provides agent-oriented descriptions and strict schemas for both tools', async () => {
    const server = buildServer({ withAssets: true })
    const tools = (await server.listTools()) as {
      name: string
      description: string
      inputSchema: any
      outputSchema: any
    }[]
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    expect(byName.lens_list_assets.description).toMatch(/GET \/assets/)
    expect(byName.lens_list_assets.description).toMatch(/verified: false/)
    expect(byName.lens_list_assets.description).toMatch(/issuer/)
    expect(byName.lens_list_assets.description).toMatch(/homeDomain/)
    expect(byName.lens_list_assets.description).toMatch(/Stop/i)
    expect(byName.lens_list_assets.inputSchema.additionalProperties).toBe(false)
    expect(byName.lens_list_assets.outputSchema).toBeTruthy()

    expect(byName.lens_get_asset.description).toMatch(/GET \/assets\/:code/)
    expect(byName.lens_get_asset.description).toMatch(/lens_list_assets/)
    expect(byName.lens_get_asset.description).toMatch(/not unique/i)
    expect(byName.lens_get_asset.description).toMatch(/issuer/)
    expect(byName.lens_get_asset.description).toMatch(/homeDomain/)
    expect(byName.lens_get_asset.description).toMatch(/ERR_NO_RESULTS/)
    expect(byName.lens_get_asset.description).toMatch(/Stop/i)
    expect(byName.lens_get_asset.inputSchema.additionalProperties).toBe(false)
    expect(byName.lens_get_asset.inputSchema.required).toContain('code')
    expect(byName.lens_get_asset.outputSchema).toBeTruthy()
  })
})

// ── REST parity ───────────────────────────────────────────────────────────────

describe('lens_list_assets vs GET /assets', () => {
  it('returns the exact same body as GET /assets with no filters', async () => {
    mockMixedIssuersHorizon()
    const server = buildServer()
    const app = await buildRestApp()

    const rest = (await app.inject({ method: 'GET', url: '/assets' })).json()
    const tool = await callToolJson(server, 'lens_list_assets', {})

    expect(tool).toEqual(rest)
    expect(tool.network).toBe(activeNetwork)
    for (const asset of tool.assets) {
      if (asset.issuer !== null) {
        expect(asset.issuer).toHaveLength(56)
        expect(asset.issuer).toMatch(/^G[A-Z2-7]{55}$/)
        expect(asset.issuer).not.toContain('…')
        expect(asset.issuer).not.toContain('...')
      }
      if (asset.contractId !== null) {
        expect(asset.contractId).toHaveLength(56)
      }
    }

    await app.close()
  })

  it('filters by code case-insensitively and returns multiple issuers sharing the code', async () => {
    mockMixedIssuersHorizon()
    const server = buildServer()
    const app = await buildRestApp()

    const rest = (await app.inject({ method: 'GET', url: '/assets?code=usdc' })).json()
    const tool = await callToolJson(server, 'lens_list_assets', { code: 'usdc' })

    expect(tool).toEqual(rest)
    expect(tool.assets).toHaveLength(2)
    expect(tool.assets.map((a: any) => a.issuer)).toEqual([VERIFIED_ISSUER, SECOND_ISSUER])
    expect(tool.assets.find((a: any) => a.issuer === VERIFIED_ISSUER).verified).toBe(true)
    expect(tool.assets.find((a: any) => a.issuer === SECOND_ISSUER).verified).toBe(false)

    await app.close()
  })

  it('handles verified: true and verified: false strictly (never treats false as omitted)', async () => {
    mockMixedIssuersHorizon()
    const server = buildServer()
    const app = await buildRestApp()

    const restTrue = (await app.inject({ method: 'GET', url: '/assets?verified=true' })).json()
    const toolTrue = await callToolJson(server, 'lens_list_assets', { verified: true })
    expect(toolTrue).toEqual(restTrue)
    expect(toolTrue.assets.length).toBeGreaterThanOrEqual(1)
    expect(toolTrue.assets.every((a: any) => a.verified === true)).toBe(true)

    const restFalse = (await app.inject({ method: 'GET', url: '/assets?verified=false' })).json()
    const toolFalse = await callToolJson(server, 'lens_list_assets', { verified: false })
    expect(toolFalse).toEqual(restFalse)
    expect(toolFalse.assets.length).toBeGreaterThanOrEqual(1)
    expect(toolFalse.assets.every((a: any) => a.verified === false)).toBe(true)
    expect(toolFalse.assets.some((a: any) => a.issuer === SECOND_ISSUER)).toBe(true)
    expect(toolFalse.assets.some((a: any) => a.issuer === VERIFIED_ISSUER)).toBe(false)

    await app.close()
  })

  it('scopes lookups to the requested network and matches GET /assets?network=mainnet', async () => {
    mockMixedIssuersHorizon()
    mockDbFindMany.mockResolvedValue([])
    const server = buildServer()
    const app = await buildRestApp()

    const rest = (await app.inject({ method: 'GET', url: '/assets?network=mainnet' })).json()
    const tool = await callToolJson(server, 'lens_list_assets', { network: 'mainnet' })

    expect(tool).toEqual(rest)
    expect(tool.network).toBe('mainnet')
    await app.close()
  })

  it('returns an empty asset array cleanly when no assets match', async () => {
    const server = buildServer()
    const tool = await callToolJson(server, 'lens_list_assets', { code: 'DOESNOTEXIST' })
    expect(tool).toEqual({ network: activeNetwork, assets: [] })
  })
})

describe('lens_get_asset vs GET /assets/:code', () => {
  it('matches GET /assets/XLM and GET /assets/native', async () => {
    const server = buildServer()
    const app = await buildRestApp()

    const restXlm = (await app.inject({ method: 'GET', url: '/assets/XLM' })).json()
    const toolXlm = await callToolJson(server, 'lens_get_asset', { code: 'XLM' })
    expect(toolXlm).toEqual(restXlm)

    const restNative = (await app.inject({ method: 'GET', url: '/assets/native' })).json()
    const toolNative = await callToolJson(server, 'lens_get_asset', { code: 'native' })
    expect(toolNative).toEqual(restNative)
    expect(toolNative.issuer).toBeNull()
    expect(toolNative.verified).toBe(true)

    await app.close()
  })

  it('matches GET /assets/:code for verified, unverified, issuer-specific, and CODE:ISSUER lookups', async () => {
    mockMixedIssuersHorizon()
    const server = buildServer()
    const app = await buildRestApp()

    // First matching tracked asset when issuer is omitted
    const restFirst = (await app.inject({ method: 'GET', url: '/assets/USDC' })).json()
    const toolFirst = await callToolJson(server, 'lens_get_asset', { code: 'USDC' })
    expect(toolFirst).toEqual(restFirst)
    expect(toolFirst.issuer).toBe(VERIFIED_ISSUER)
    expect(toolFirst.issuer).toHaveLength(56)
    expect(toolFirst.contractId).toBe(VALID_CONTRACT)
    expect(toolFirst.contractId).toHaveLength(56)
    expect(toolFirst.homeDomain).toBe('circle.example')
    expect(toolFirst.verified).toBe(true)

    // Disambiguate second issuer with explicit issuer argument
    const restSecond = (await app.inject({ method: 'GET', url: `/assets/USDC?issuer=${SECOND_ISSUER}` })).json()
    const toolSecond = await callToolJson(server, 'lens_get_asset', { code: 'USDC', issuer: SECOND_ISSUER })
    expect(toolSecond).toEqual(restSecond)
    expect(toolSecond.issuer).toBe(SECOND_ISSUER)
    expect(toolSecond.issuer).toHaveLength(56)
    expect(toolSecond.homeDomain).toBe('unverified.example')
    expect(toolSecond.verified).toBe(false)
    expect(toolSecond.status).toBe('unverified')

    // Canonical CODE:ISSUER input form
    const restCanonical = (await app.inject({ method: 'GET', url: `/assets/USDC:${SECOND_ISSUER}` })).json()
    const toolCanonical = await callToolJson(server, 'lens_get_asset', { code: `USDC:${SECOND_ISSUER}` })
    expect(toolCanonical).toEqual(restCanonical)

    await app.close()
  })

  it('matches GET /assets/:code for an untracked asset with an explicit valid issuer', async () => {
    mockLoadAccount.mockResolvedValue({ id: SECOND_ISSUER, home_domain: 'unverified.example' })
    mockAssetsCall.mockResolvedValue({ records: [] })
    mockSsrfSafeFetch.mockResolvedValue({ ok: true, status: 200, text: async () => UNVERIFIED_TOML })
    const server = buildServer()
    const app = await buildRestApp()

    const rest = (await app.inject({ method: 'GET', url: `/assets/CUSTOM?issuer=${SECOND_ISSUER}` })).json()
    const tool = await callToolJson(server, 'lens_get_asset', { code: 'CUSTOM', issuer: SECOND_ISSUER })
    expect(tool).toEqual(rest)
    expect(tool.code).toBe('CUSTOM')
    expect(tool.issuer).toBe(SECOND_ISSUER)
    expect(tool.verified).toBe(false)

    await app.close()
  })

  it('returns ERR_NO_RESULTS for an unknown asset instead of throwing', async () => {
    const server = buildServer()
    const response = await server.callTool('lens_get_asset', { code: 'UNKNOWNASSET' })
    expect(response.isError).toBe(true)
    const payload = JSON.parse(response.content[0].text)
    expect(payload.code).toBe('ERR_NO_RESULTS')
    expect(payload.reason).toContain('UNKNOWNASSET')
    expect(payload.reason).toContain(`not found on ${activeNetwork}`)
  })
})

// ── Argument validation & error handling ──────────────────────────────────────

describe('lens asset MCP tools — validation and errors', () => {
  it('rejects missing required code on lens_get_asset with ERR_BAD_REQUEST naming code', async () => {
    const server = buildServer()
    const response = await server.callTool('lens_get_asset', {})
    expect(response.isError).toBe(true)
    const payload = JSON.parse(response.content[0].text)
    expect(payload.code).toBe('ERR_BAD_REQUEST')
    expect(payload.reason).toMatch(/'code'/)
  })

  it('rejects invalid argument types and empty code values', async () => {
    const server = buildServer()

    const badVerified = await server.callTool('lens_list_assets', { verified: 'false' })
    expect(badVerified.isError).toBe(true)
    expect(JSON.parse(badVerified.content[0].text).code).toBe('ERR_BAD_REQUEST')
    expect(JSON.parse(badVerified.content[0].text).reason).toMatch(/'verified'/)

    const badCodeList = await server.callTool('lens_list_assets', { code: '   ' })
    expect(badCodeList.isError).toBe(true)
    expect(JSON.parse(badCodeList.content[0].text).code).toBe('ERR_BAD_REQUEST')
    expect(JSON.parse(badCodeList.content[0].text).reason).toMatch(/'code'/)

    const badCodeType = await server.callTool('lens_get_asset', { code: 42 })
    expect(badCodeType.isError).toBe(true)
    expect(JSON.parse(badCodeType.content[0].text).code).toBe('ERR_BAD_REQUEST')
    expect(JSON.parse(badCodeType.content[0].text).reason).toMatch(/'code'/)
  })

  it('rejects invalid network values with ERR_BAD_REQUEST naming network', async () => {
    const server = buildServer()
    for (const [name, args] of [
      ['lens_list_assets', { network: 'devnet' }],
      ['lens_get_asset', { code: 'XLM', network: 'devnet' }],
    ] as const) {
      const response = await server.callTool(name, args)
      expect(response.isError).toBe(true)
      const payload = JSON.parse(response.content[0].text)
      expect(payload.code).toBe('ERR_BAD_REQUEST')
      expect(payload.reason).toMatch(/'network'/)
    }
  })

  it('rejects malformed issuers and extra colons without echoing long invalid values', async () => {
    const server = buildServer()
    const longBadIssuer = `G${'A'.repeat(70)}`

    for (const args of [
      { code: 'USDC', issuer: 'not-an-account' },
      { code: 'USDC', issuer: 'GBBD47IF...FLA5' },
      { code: 'USDC', issuer: longBadIssuer },
      { code: 'USDC', issuer: '' },
      { code: `USDC:${longBadIssuer}` },
      { code: 'USDC:' },
    ]) {
      const response = await server.callTool('lens_get_asset', args)
      expect(response.isError, `expected error for ${JSON.stringify(args)}`).toBe(true)
      const payload = JSON.parse(response.content[0].text)
      expect(payload.code).toBe('ERR_BAD_REQUEST')
      expect(payload.reason).toMatch(/'issuer'/)
      expect(payload.reason).not.toContain(longBadIssuer)
    }

    const extraColon = await server.callTool('lens_get_asset', { code: `USDC:${VERIFIED_ISSUER}:extra` })
    expect(extraColon.isError).toBe(true)
    const payload = JSON.parse(extraColon.content[0].text)
    expect(payload.code).toBe('ERR_BAD_REQUEST')
    expect(payload.reason).toMatch(/'code'/)
  })

  it('rejects unrecognized arguments rather than ignoring them', async () => {
    const server = buildServer()
    const response = await server.callTool('lens_list_assets', { bogus: true })
    expect(response.isError).toBe(true)
    const payload = JSON.parse(response.content[0].text)
    expect(payload.code).toBe('ERR_BAD_REQUEST')
    expect(payload.reason).toMatch(/bogus/)
  })

  it('maps unexpected backing-store errors to ERR_SERVICE_UNREACHABLE without leaking details', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failingQueries: LensAssetQueries = {
      activeNetwork: 'testnet',
      getTrackedAssets: vi.fn().mockRejectedValue(new Error('postgres://admin:supersecret@db:5432/lens')),
      resolveAssetMetadata: vi.fn(),
    }
    const server = buildServer({ assetQueries: failingQueries })

    const response = await server.callTool('lens_list_assets', {})
    expect(response.isError).toBe(true)
    const payload = JSON.parse(response.content[0].text)
    expect(payload.code).toBe('ERR_SERVICE_UNREACHABLE')
    expect(response.content[0].text).not.toMatch(/supersecret/)
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})

// ── Bounding with src/mcp/limits.ts ───────────────────────────────────────────

describe('lens_list_assets bounded results', () => {
  const makeMeta = (index: number) => {
    const now = '2026-12-24T12:00:00.000Z'
    return {
      code: `AST${index}`,
      issuer: VERIFIED_ISSUER,
      name: `Asset ${index}`,
      homeDomain: 'example.com',
      domain: 'example.com',
      decimals: 7,
      displayDecimals: 7,
      status: 'verified' as const,
      verified: true,
      checkedAt: now,
      dateChecked: now,
      contractId: null,
      tomlUrl: 'https://example.com/.well-known/stellar.toml',
      verification: {
        status: 'verified' as const,
        verified: true,
        checkComplete: true,
        checkedAt: now,
        tomlUrl: 'https://example.com/.well-known/stellar.toml',
      },
      provenance: {
        source: 'stellar-toml',
        checkedAt: now,
        tomlUrl: 'https://example.com/.well-known/stellar.toml',
        verified: true,
        checkComplete: true,
      },
    }
  }

  it('bounds the asset list by maxPageLimit and drops structuredContent when truncated', async () => {
    const stubQueries: LensAssetQueries = {
      activeNetwork: 'testnet',
      getTrackedAssets: async () =>
        Array.from({ length: 5 }, (_, i) => ({ code: `AST${i}`, issuer: VERIFIED_ISSUER })),
      resolveAssetMetadata: async (asset) => makeMeta(Number(asset.code.slice(3))),
    }
    const server = buildServer({
      assetQueries: stubQueries,
      limits: { maxPageLimit: 2, maxResultBytes: 1024 * 1024 },
    })

    const raw = await server.callTool('lens_list_assets', {})
    expect(raw.isError).toBeFalsy()
    expect(raw.structuredContent).toBeUndefined()
    const body = JSON.parse(raw.content[0].text)
    expect(body.truncated).toBe(true)
    expect(body.total).toBe(5)
    expect(body.limit).toBe(2)
    expect(body.assets).toHaveLength(2)
    expect(body.assets[0].issuer).toBe(VERIFIED_ISSUER)
    expect(body.assets[0].issuer).toHaveLength(56)
  })

  it('bounds the asset list by maxResultBytes', async () => {
    const stubQueries: LensAssetQueries = {
      activeNetwork: 'testnet',
      getTrackedAssets: async () =>
        Array.from({ length: 20 }, (_, i) => ({ code: `AST${i}`, issuer: VERIFIED_ISSUER })),
      resolveAssetMetadata: async (asset) => makeMeta(Number(asset.code.slice(3))),
    }
    const server = buildServer({
      assetQueries: stubQueries,
      limits: { maxPageLimit: 200, maxResultBytes: 1536 },
    })

    const raw = await server.callTool('lens_list_assets', {})
    expect(raw.isError).toBeFalsy()
    expect(raw.structuredContent).toBeUndefined()
    expect(Buffer.byteLength(raw.content[0].text, 'utf8')).toBeLessThanOrEqual(1536)
    const body = JSON.parse(raw.content[0].text)
    expect(body.truncated).toBe(true)
    expect(body.total).toBe(20)
    expect(body.assets.length).toBeLessThan(20)
    if (body.assets.length > 0) {
      expect(body.assets[0].issuer).toHaveLength(56)
    }
  })
})

// ── Architectural isolation ───────────────────────────────────────────────────

describe('assetTools module isolation', () => {
  it('does not import ../db, pg, @prisma/client, ../redis, or ../services/assetMetadata', () => {
    const src = readFileSync(join(__dirname, '../src/mcp/assetTools.ts'), 'utf8')
    expect(src).not.toMatch(/from\s+['"]\.\.\/db(?:\.js)?['"]/)
    expect(src).not.toMatch(/require\(\s*['"]\.\.\/db(?:\.js)?['"]\s*\)/)
    expect(src).not.toMatch(/from\s+['"]pg['"]/)
    expect(src).not.toMatch(/require\(\s*['"]pg['"]\s*\)/)
    expect(src).not.toMatch(/from\s+['"]@prisma\/client['"]/)
    expect(src).not.toMatch(/require\(\s*['"]@prisma\/client['"]\s*\)/)
    expect(src).not.toMatch(/from\s+['"]\.\.\/redis(?:\.js)?['"]/)
    expect(src).not.toMatch(/require\(\s*['"]\.\.\/redis(?:\.js)?['"]\s*\)/)
    expect(src).not.toMatch(/from\s+['"]\.\.\/services\/assetMetadata(?:\.js)?['"]/)
    expect(src).not.toMatch(/require\(\s*['"]\.\.\/services\/assetMetadata(?:\.js)?['"]\s*\)/)
  })

  it('wires assetMetadata imports only through lensDataQueries.ts', () => {
    const wiringSrc = readFileSync(join(__dirname, '../src/mcp/lensDataQueries.ts'), 'utf8')
    expect(wiringSrc).toMatch(/from\s+['"]\.\.\/services\/assetMetadata['"]/)
  })
})
