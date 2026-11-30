import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockPrisma } = vi.hoisted(() => {
  return {
    mockPrisma: {
      recommendationQuote: {
        create: vi.fn(),
        findFirst: vi.fn(),
      },
      realisedTradeExecution: {
        create: vi.fn(),
        findMany: vi.fn(),
      },
    },
  }
})

vi.mock('../src/db', () => ({
  prisma: mockPrisma,
}))

import {
  getAccuracyReport,
  recordObservedExecutionFromIngest,
  MIN_ACCURACY_SAMPLES,
  MAX_ACCURACY_ROWS,
} from '../src/services/accuracy'

const SAMPLE_TX_HASH = 'a'.repeat(64)

describe('accuracy service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('matches a quote to at most one execution and uses executions: { none: {} }', async () => {
    mockPrisma.recommendationQuote.findFirst.mockResolvedValue({
      id: 'q-1',
      network: 'testnet',
      pairKey: 'XLM/USDC:GBBD47IF6LWK7P7MSVSNRWRMKAOOKOKZBQBK6KWUZU7N2VSM3W3TH2M7',
      recommendedVenue: 'SDEX',
      predictedPrice: '0.200000000000000000',
      predictedSlippage: '0.500000',
      timestamp: new Date('2026-11-30T10:00:00.000Z'),
    })
    mockPrisma.realisedTradeExecution.create.mockResolvedValue({
      id: 'e-1',
      quoteId: 'q-1',
      txHash: SAMPLE_TX_HASH,
    })

    const res = await recordObservedExecutionFromIngest({
      network: 'testnet',
      pairKey: 'XLM/USDC:GBBD47IF6LWK7P7MSVSNRWRMKAOOKOKZBQBK6KWUZU7N2VSM3W3TH2M7',
      venue: 'SDEX',
      realisedPrice: 0.202,
      txHash: SAMPLE_TX_HASH,
      timestamp: new Date('2026-11-30T10:02:00.000Z'),
    })

    expect(res).toBeTruthy()
    expect(mockPrisma.recommendationQuote.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          executions: { none: {} },
        }),
      })
    )
  })

  it('returns WITHIN_THRESHOLD when mean absolute error is within threshold', async () => {
    const now = new Date()
    mockPrisma.realisedTradeExecution.findMany.mockResolvedValue(
      Array.from({ length: MIN_ACCURACY_SAMPLES }, (_, idx) => ({
        id: `exec-${idx}`,
        network: 'testnet',
        pairKey: 'XLM/USDC',
        venue: 'SDEX',
        realisedPrice: '0.202',
        realisedSlippage: '0.5',
        timestamp: new Date(now.getTime() - (MIN_ACCURACY_SAMPLES - idx) * 1000),
        quote: {
          id: `quote-${idx}`,
          predictedPrice: '0.200',
          predictedSlippage: '0.5',
        },
      }))
    )

    const reports = await getAccuracyReport({
      network: 'testnet',
      pairKey: 'XLM/USDC',
      venue: 'SDEX',
    })

    expect(reports).toHaveLength(1)
    expect(reports[0].status).toBe('WITHIN_THRESHOLD')
    expect(reports[0].thresholdPct).toBe(5)
    expect(reports[0].provenance.sampleCount).toBe(MIN_ACCURACY_SAMPLES)
    expect(mockPrisma.realisedTradeExecution.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: MAX_ACCURACY_ROWS,
      })
    )
  })

  it('respects custom thresholdPct when evaluating deviation', async () => {
    const now = new Date()
    mockPrisma.realisedTradeExecution.findMany.mockResolvedValue(
      Array.from({ length: MIN_ACCURACY_SAMPLES }, (_, idx) => ({
        id: `exec-${idx}`,
        network: 'testnet',
        pairKey: 'XLM/USDC',
        venue: 'AMM',
        realisedPrice: '0.204',
        realisedSlippage: '0.5',
        timestamp: new Date(now.getTime() - (MIN_ACCURACY_SAMPLES - idx) * 1000),
        quote: {
          id: `quote-${idx}`,
          predictedPrice: '0.200',
          predictedSlippage: '0.5',
        },
      }))
    )

    const reports = await getAccuracyReport({
      network: 'testnet',
      pairKey: 'XLM/USDC',
      venue: 'AMM',
      thresholdPct: 1.5,
    })

    expect(reports[0].status).toBe('DEVIATION_DETECTED')
    expect(reports[0].thresholdPct).toBe(1.5)
  })
})