import { pgPool } from '../db'
import { activeNetwork, type NetworkName } from '../config'
import { getEnabledNetworks } from '../network/enabledNetworks'
import { createLogger } from '../logger'
import { runJob, recordJobRowsDeleted } from './jobMetrics'
import type { ScheduledJobDefinition } from './scheduledJob'

const log = createLogger('job:accuracy-retention')

function resolvePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim()
  if (!trimmed) return fallback
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/** Recommendation quotes and matched trade prints older than this many days are pruned. */
export const ACCURACY_RETENTION_DAYS = resolvePositiveIntEnv(process.env.ACCURACY_RETENTION_DAYS, 30)

/** Maximum rows removed by one database statement during a retention run. */
export const ACCURACY_PRUNE_BATCH_SIZE = resolvePositiveIntEnv(process.env.ACCURACY_PRUNE_BATCH_SIZE, 1_000)

export interface AccuracyPruneProgress {
  network: NetworkName
  table: 'realised_trade_executions' | 'recommendation_quotes'
  batch: number
  batchRows: number
  totalPruned: number
}

async function pruneTableBatches(
  table: 'realised_trade_executions' | 'recommendation_quotes',
  retentionDays: number,
  network: NetworkName,
  batchSize: number,
  onProgress?: (progress: AccuracyPruneProgress) => void
): Promise<number> {
  let totalPruned = 0
  let batchNumber = 0

  while (true) {
    const result = await pgPool.query(
      `WITH batch AS (
         SELECT ctid
         FROM ${table}
         WHERE network = $1 AND timestamp < NOW() - ($2 || ' days')::interval
         ORDER BY timestamp
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM ${table} AS target
       USING batch
       WHERE target.ctid = batch.ctid`,
      [network, retentionDays, batchSize]
    )
    const pruned = result.rowCount ?? 0
    if (pruned === 0) break

    totalPruned += pruned
    batchNumber += 1
    recordJobRowsDeleted('accuracy-retention', network, pruned)
    log.info(
      { network, table, batch: batchNumber, batchRows: pruned, totalPruned },
      'pruned accuracy retention batch'
    )
    onProgress?.({ network, table, batch: batchNumber, batchRows: pruned, totalPruned })

    await new Promise<void>(resolve => setImmediate(resolve))
  }

  return totalPruned
}

/**
 * Deletes one network's old realised_trade_executions and recommendation_quotes
 * rows in bounded batches. Locked rows are skipped so concurrent workers can
 * make progress without contending for the same batch.
 */
export async function pruneOldAccuracyRecords(
  retentionDays: number = ACCURACY_RETENTION_DAYS,
  network: NetworkName = activeNetwork,
  batchSize: number = ACCURACY_PRUNE_BATCH_SIZE,
  onProgress?: (progress: AccuracyPruneProgress) => void
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError('Accuracy prune batch size must be a positive integer')
  }

  const prunedExecutions = await pruneTableBatches(
    'realised_trade_executions',
    retentionDays,
    network,
    batchSize,
    onProgress
  )
  const prunedQuotes = await pruneTableBatches(
    'recommendation_quotes',
    retentionDays,
    network,
    batchSize,
    onProgress
  )

  return prunedExecutions + prunedQuotes
}

/**
 * Prunes recommendation_quotes and realised_trade_executions across all
 * enabled networks and returns the pruned row count per network.
 */
export async function pruneAllAccuracyNetworks(
  retentionDays: number = ACCURACY_RETENTION_DAYS
): Promise<Partial<Record<NetworkName, number>>> {
  const counts: Partial<Record<NetworkName, number>> = {}
  const errors: Error[] = []
  for (const network of getEnabledNetworks()) {
    try {
      counts[network] = await runJob('accuracy-retention', network, () =>
        pruneOldAccuracyRecords(retentionDays, network)
      )
    } catch (err) {
      errors.push(new Error(`${network}: ${(err as Error).message}`))
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, errors.map(e => e.message).join('; '))
  }
  return counts
}

export async function runAccuracyRetention(): Promise<void> {
  const counts = await pruneAllAccuracyNetworks()
  for (const [network, pruned] of Object.entries(counts)) {
    if (pruned && pruned > 0) {
      log.info(
        { network, pruned, retentionDays: ACCURACY_RETENTION_DAYS },
        'pruned old accuracy quotes and executions'
      )
    }
  }
}

export const accuracyRetentionJob: ScheduledJobDefinition = {
  name: 'accuracy-retention',
  queueName: `${activeNetwork}:accuracy-retention`,
  everyMs: 60 * 60 * 1000,
  firstRunDelayMs: 60 * 1000,
  run: runAccuracyRetention,
}