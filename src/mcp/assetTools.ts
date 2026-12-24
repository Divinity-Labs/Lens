import { MCP_ERROR_CODES } from './codes.js'
import type { McpErrorCode } from './codes.js'
import {
  LENS_LIST_ASSETS_ARGUMENTS_SCHEMA,
  LENS_GET_ASSET_ARGUMENTS_SCHEMA,
  formatZodError,
  zodToToolInputSchema,
} from './toolSchemas.js'
import type {
  LensListAssetsArguments,
  LensGetAssetArguments,
} from './toolSchemas.js'
import type { NetworkName } from '../config.js'
import type { AssetId } from '../types.js'

/**
 * #768 — asset codes are not unique on Stellar: anyone can issue a token named
 * `USDC`. The only thing that identifies an asset is its full 56-character
 * issuer address, and the only way to tell whether an issuer is legitimate is
 * its home domain and `stellar.toml`.
 *
 * REST answers this through `GET /assets` and `GET /assets/:code`. These two
 * read-only MCP tools are the pure half of that same surface: argument
 * schemas, validation, result shapes, and error mapping. The reads themselves
 * are injected through {@link LensAssetQueries} and wired in
 * `src/mcp/lensDataQueries.ts`, keeping this module free of database, Prisma,
 * Redis, and `assetMetadata` imports — the same split `marketTools.ts` and
 * `priceTool.ts` enforce.
 */

export const LENS_LIST_ASSETS_TOOL_NAME = 'lens_list_assets'
export const LENS_GET_ASSET_TOOL_NAME = 'lens_get_asset'

export type LensAssetToolName =
  | typeof LENS_LIST_ASSETS_TOOL_NAME
  | typeof LENS_GET_ASSET_TOOL_NAME

const LENS_ASSET_TOOL_NAMES: readonly LensAssetToolName[] = [
  LENS_LIST_ASSETS_TOOL_NAME,
  LENS_GET_ASSET_TOOL_NAME,
]

export function isLensAssetToolName(name: string): name is LensAssetToolName {
  return (LENS_ASSET_TOOL_NAMES as readonly string[]).includes(name)
}

/**
 * Mirrored from `src/services/assetMetadata.ts` so this module never imports
 * the metadata service (which imports Prisma and Redis). Structural equality is
 * checked where `createLensAssetQueries` wires the real functions in.
 */
export interface AssetVerificationDetailsFields {
  status: 'verified' | 'unverified'
  verified: boolean
  checkComplete: boolean
  checkedAt: string
  tomlUrl: string | null
}

export interface AssetProvenanceFields {
  source: string
  checkedAt: string
  tomlUrl: string | null
  verified: boolean
  checkComplete: boolean
}

export interface AssetMetadataFields {
  code: string
  issuer: string | null
  name: string | null
  homeDomain: string | null
  domain: string | null
  decimals: number
  displayDecimals: number | null
  status: 'verified' | 'unverified'
  verified: boolean
  checkedAt: string
  dateChecked: string
  contractId: string | null
  tomlUrl: string | null
  verification: AssetVerificationDetailsFields
  provenance: AssetProvenanceFields
}

/**
 * The reads behind `lens_list_assets` and `lens_get_asset`, supplied by the
 * process that hosts the MCP server. Both functions match `getTrackedAssets`
 * and `resolveAssetMetadata` in `src/services/assetMetadata.ts`.
 */
export interface LensAssetQueries {
  /** Network the caller gets when they name none — the deployment's own default. */
  readonly activeNetwork: NetworkName
  getTrackedAssets(network: NetworkName): Promise<AssetId[]>
  resolveAssetMetadata(asset: AssetId, network: NetworkName): Promise<AssetMetadataFields>
}

export type LensAssetsResult = {
  network: NetworkName
  assets: AssetMetadataFields[]
}

export type LensAssetDetailResult = {
  network: NetworkName
} & AssetMetadataFields

export type LensAssetToolFailure = { code: McpErrorCode; reason: string }

export type LensAssetToolOutcome =
  | { ok: true; result: LensAssetsResult | LensAssetDetailResult }
  | { ok: false; error: LensAssetToolFailure }

function failure(code: McpErrorCode, reason: string): LensAssetToolOutcome {
  return { ok: false, error: { code, reason } }
}

/** Pure equivalent of `normalizeAsset` from `src/services/assetMetadata.ts`. */
function normalizeAssetId(code: string, issuer?: string | null): AssetId {
  const normCode = code.trim().toUpperCase()
  const normIssuer =
    !issuer || issuer.toLowerCase() === 'native' ? null : issuer.trim()
  return { code: normCode, issuer: normIssuer }
}

const VALID_NETWORKS: readonly NetworkName[] = ['testnet', 'mainnet']

const assetMetadataOutputSchema = {
  type: 'object',
  properties: {
    code: { type: 'string' },
    issuer: { type: ['string', 'null'] },
    name: { type: ['string', 'null'] },
    homeDomain: { type: ['string', 'null'] },
    domain: { type: ['string', 'null'] },
    decimals: { type: 'integer' },
    displayDecimals: { type: ['integer', 'null'] },
    status: { type: 'string', enum: ['verified', 'unverified'] },
    verified: { type: 'boolean' },
    checkedAt: { type: 'string' },
    dateChecked: { type: 'string' },
    contractId: { type: ['string', 'null'] },
    tomlUrl: { type: ['string', 'null'] },
    verification: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['verified', 'unverified'] },
        verified: { type: 'boolean' },
        checkComplete: { type: 'boolean' },
        checkedAt: { type: 'string' },
        tomlUrl: { type: ['string', 'null'] },
      },
      required: ['status', 'verified', 'checkComplete', 'checkedAt', 'tomlUrl'],
      additionalProperties: false,
    },
    provenance: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        checkedAt: { type: 'string' },
        tomlUrl: { type: ['string', 'null'] },
        verified: { type: 'boolean' },
        checkComplete: { type: 'boolean' },
      },
      required: ['source', 'checkedAt', 'tomlUrl', 'verified', 'checkComplete'],
      additionalProperties: false,
    },
  },
  required: [
    'code',
    'issuer',
    'name',
    'homeDomain',
    'domain',
    'decimals',
    'status',
    'verified',
    'checkedAt',
    'dateChecked',
  ],
  additionalProperties: false,
} as const

export function lensAssetToolDefinitions() {
  return [
    {
      name: LENS_LIST_ASSETS_TOOL_NAME,
      description:
        'List the Stellar assets tracked by this Lens deployment on one network, with each asset\'s full ' +
        '56-character issuer address, home domain, stellar.toml URL, verification status, and provenance — ' +
        'the exact fields returned by GET /assets. Read-only and free. ' +
        'Use this tool when you need to discover which assets Lens tracks, filter by code to see every ' +
        'tracked issuer sharing a code, or separate verified from unverified assets (verified: false ' +
        'explicitly filters for unverified assets only). ' +
        'An asset code alone is NOT sufficient to establish identity on Stellar: anyone can issue a token ' +
        'called "USDC". Always inspect the full issuer address, homeDomain, tomlUrl, verified, and ' +
        'verification.checkComplete together before selecting an asset for lens_get_price, lens_quote, or ' +
        'any downstream action. Never treat an unverified asset as verified. Stop and report ambiguity ' +
        'rather than assuming legitimacy when verified is false, homeDomain is null, or checkComplete is ' +
        'false (which means the upstream verification lookup did not finish). ' +
        'Results are bounded by the server output limits; if the response reports truncated: true, narrow ' +
        'with code or verified, or look up one asset with lens_get_asset.',
      inputSchema: zodToToolInputSchema(LENS_LIST_ASSETS_ARGUMENTS_SCHEMA),
      outputSchema: {
        type: 'object',
        properties: {
          network: { type: 'string', enum: [...VALID_NETWORKS] },
          assets: {
            type: 'array',
            items: assetMetadataOutputSchema,
          },
        },
        required: ['network', 'assets'],
        additionalProperties: false,
      },
    },
    {
      name: LENS_GET_ASSET_TOOL_NAME,
      description:
        'Look up metadata and stellar.toml verification status for a single Stellar asset on one network — ' +
        'the exact fields returned by GET /assets/:code. Read-only and free. ' +
        'Use this tool when you already have an asset code (and ideally its full 56-character G... issuer ' +
        'address, either via the issuer argument or CODE:ISSUER) and need to check whether that specific ' +
        'issuer is verified before acting on it. Use lens_list_assets instead when you do not yet know ' +
        'which assets or issuers Lens tracks. ' +
        'An asset code alone is NOT unique on Stellar: if multiple tracked assets share a code and issuer ' +
        'is omitted, this tool returns the first matching tracked asset, matching GET /assets/:code. ' +
        'Always pass the full issuer address when disambiguating, or call lens_list_assets with code to ' +
        'inspect every tracked issuer. Always inspect issuer, homeDomain, tomlUrl, verified, and ' +
        'verification.checkComplete. Never present an unverified asset as verified. Stop rather than ' +
        'assuming an asset is legitimate when verified is false, verification.checkComplete is false, ' +
        'homeDomain is null, or the tool returns ERR_NO_RESULTS (not found).',
      inputSchema: zodToToolInputSchema(LENS_GET_ASSET_ARGUMENTS_SCHEMA),
      outputSchema: {
        type: 'object',
        properties: {
          network: { type: 'string', enum: [...VALID_NETWORKS] },
          ...assetMetadataOutputSchema.properties,
        },
        required: [
          'network',
          'code',
          'issuer',
          'name',
          'homeDomain',
          'domain',
          'decimals',
          'status',
          'verified',
          'checkedAt',
          'dateChecked',
        ],
        additionalProperties: false,
      },
    },
  ]
}

export async function readLensAssets(
  args: LensListAssetsArguments,
  queries: LensAssetQueries,
): Promise<LensAssetToolOutcome> {
  const network: NetworkName = args.network ?? queries.activeNetwork
  const tracked = await queries.getTrackedAssets(network)

  let filtered = tracked
  if (args.code !== undefined) {
    const targetCode = args.code.trim().toUpperCase()
    filtered = filtered.filter((a) => a.code.toUpperCase() === targetCode)
  }

  const resolved = await Promise.all(
    filtered.map((asset) => queries.resolveAssetMetadata(asset, network)),
  )

  const finalAssets =
    args.verified === undefined
      ? resolved
      : resolved.filter((a) => a.verified === args.verified)

  return {
    ok: true,
    result: {
      network,
      assets: finalAssets,
    },
  }
}

export async function readLensAsset(
  args: LensGetAssetArguments,
  queries: LensAssetQueries,
): Promise<LensAssetToolOutcome> {
  const network: NetworkName = args.network ?? queries.activeNetwork
  const rawCode = args.code

  let parsedCode = rawCode.trim()
  let parsedIssuer: string | null = args.issuer?.trim() ?? null

  if (parsedCode.includes(':')) {
    const [c, iss] = parsedCode.split(':')
    parsedCode = c.trim()
    if (parsedIssuer === null) {
      parsedIssuer = iss.trim()
    }
  }

  if (parsedIssuer !== null && parsedIssuer.toLowerCase() === 'native') {
    parsedIssuer = null
  }

  const isXlm =
    parsedCode.toUpperCase() === 'XLM' ||
    parsedCode.toUpperCase() === 'NATIVE'

  if (isXlm) {
    const meta = await queries.resolveAssetMetadata({ code: 'XLM', issuer: null }, network)
    return {
      ok: true,
      result: {
        network,
        ...meta,
      },
    }
  }

  const tracked = await queries.getTrackedAssets(network)
  let matched = tracked.find((a) => {
    if (a.code.toUpperCase() !== parsedCode.toUpperCase()) return false
    if (parsedIssuer) {
      return a.issuer === parsedIssuer
    }
    return true
  })

  // If not in tracked assets, but caller gave an explicit valid issuer address
  if (!matched && parsedIssuer) {
    matched = normalizeAssetId(parsedCode, parsedIssuer)
  }

  if (!matched) {
    const safeCode = rawCode.length > 80 ? `${rawCode.slice(0, 80)}...` : rawCode
    return failure(
      MCP_ERROR_CODES.ERR_NO_RESULTS,
      `Asset "${safeCode}" not found on ${network}`,
    )
  }

  const meta = await queries.resolveAssetMetadata(matched, network)
  return {
    ok: true,
    result: {
      network,
      ...meta,
    },
  }
}

/** Run one of the two Lens asset tools. The caller has already matched the name. */
export async function callLensAssetTool(
  name: LensAssetToolName,
  args: unknown,
  queries: LensAssetQueries,
): Promise<LensAssetToolOutcome> {
  const schema =
    name === LENS_LIST_ASSETS_TOOL_NAME
      ? LENS_LIST_ASSETS_ARGUMENTS_SCHEMA
      : LENS_GET_ASSET_ARGUMENTS_SCHEMA

  const parsed = schema.safeParse(args ?? {})
  if (!parsed.success) {
    return failure(MCP_ERROR_CODES.ERR_BAD_REQUEST, formatZodError(parsed.error))
  }

  if (name === LENS_LIST_ASSETS_TOOL_NAME) {
    return readLensAssets(parsed.data as LensListAssetsArguments, queries)
  }

  return readLensAsset(parsed.data as LensGetAssetArguments, queries)
}
