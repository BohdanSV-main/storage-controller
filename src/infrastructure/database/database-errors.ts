import { Prisma } from '../../generated/prisma/client.js';

function adapterKind(error: unknown) {
  if (!(error instanceof Error) || error.name !== 'DriverAdapterError') return;
  const cause = error.cause;
  if (cause && typeof cause === 'object' && 'kind' in cause) return cause.kind;
}

export function isTxConflict(error: unknown): boolean {
  return (
    (error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2034') ||
    adapterKind(error) === 'TransactionWriteConflict'
  );
}

const unavailableCodes = new Set([
  'P1001', // Cannot reach the database.
  'P1002', // Connection timed out.
  'P1008', // Operation timed out.
  'P1017', // Connection closed.
  'P2024', // Connection pool timed out.
  'P2034', // Transaction retries were exhausted.
  'P2037', // Too many connections.
]);

export function isDbUnavailable(error: unknown): boolean {
  if (isTxConflict(error)) return true;
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code !== 'P2010') return unavailableCodes.has(error.code);
    error = error.meta?.driverAdapterError;
  }

  if (error instanceof Prisma.PrismaClientInitializationError) {
    return (
      error.errorCode !== undefined && unavailableCodes.has(error.errorCode)
    );
  }

  const kind = adapterKind(error);
  if (
    kind === 'DatabaseNotReachable' ||
    kind === 'ConnectionClosed' ||
    kind === 'SocketTimeout'
  )
    return true;

  if (
    error instanceof Error &&
    'clientVersion' in error &&
    error.message === 'Connection terminated unexpectedly'
  ) {
    return true;
  }

  return false;
}
