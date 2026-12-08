import { setTimeout as delay } from 'node:timers/promises';
import { channel } from 'node:diagnostics_channel';
import { currentProcessId } from '../../log.js';
import { isTxConflict } from './database-errors.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';

const MAX_ATTEMPTS = 3;
const attempts = channel('komora.tx.attempt');

export async function runSerializableTx<T>(
  prisma: PrismaClient,
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await prisma.$transaction(operation, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 5_000,
        timeout: 5_000,
      });
      if (attempts.hasSubscribers) {
        attempts.publish({
          processId: currentProcessId(),
          attempt,
          action: 'ok',
        });
      }
      return result;
    } catch (error: unknown) {
      const retry = isTxConflict(error) && attempt < MAX_ATTEMPTS;
      if (attempts.hasSubscribers) {
        const cause = error instanceof Error ? error.cause : undefined;
        attempts.publish({
          processId: currentProcessId(),
          attempt,
          action: retry ? 'retry' : 'stop',
          name: error instanceof Error ? error.name : 'unknown',
          code: error instanceof Error && 'code' in error ? error.code : null,
          kind:
            cause && typeof cause === 'object' && 'kind' in cause
              ? cause.kind
              : null,
        });
      }
      if (!retry) {
        throw error;
      }

      const backoffMs = 25 * 2 ** (attempt - 1);
      const jitterMs = Math.floor(Math.random() * 25);

      await delay(backoffMs + jitterMs);
    }
  }

  throw new Error('Transaction attempt limit was exceeded.');
}
