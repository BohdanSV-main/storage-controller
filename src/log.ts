import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import pino, { type DestinationStream } from 'pino';

const ctx = new AsyncLocalStorage<string>();
const bootId = randomUUID();

export function currentProcessId() {
  return ctx.getStore() ?? bootId;
}

export function withLog<T>(fn: () => T, id: string = randomUUID()): T {
  return ctx.run(id, fn);
}

export function createLog(stream?: DestinationStream) {
  return pino(
    {
      level: process.env.LOG_LEVEL ?? 'info',
      mixin(_data, _level, logger) {
        return {
          processId: logger.bindings().reqId ?? currentProcessId(),
        };
      },
    },
    stream,
  );
}

export const log = createLog();
