import {
  type ReservationRepo,
  type ReservationTx,
  type ReservationStore,
} from '@komora/reservations';
import { reservationRepo } from '../reservation-repo.js';
import type { MemoryStore, IdempotencyRecord } from './memory-store.js';
import type { Reservation } from '../../modules/reservations/reservation.types.js';

const writes = new WeakMap<MemoryStore, Promise<void>>();

function createStore(store: MemoryStore): ReservationStore {
  const tx: ReservationTx = {
    async findByKey(userId, key) {
      const record = store.reservationKeys.get(userId)?.get(key);
      if (!record) return null;
      const row = store.reservations.get(record.reservationId);
      if (!row) throw new Error('Missing reservation for idempotency key');
      return structuredClone(row);
    },
    async findProductStock(id) {
      return store.products.get(id)?.stock ?? null;
    },
    async findReservation(id) {
      const row = store.reservations.get(id);
      return row ? structuredClone(row) : null;
    },
    findStock(id) {
      return tx.findProductStock(id);
    },
    async closeReservation(row, action) {
      const stock = store.products.get(row.productId)?.stock;
      if (!stock) throw new Error('Reservation references a missing product');
      const closed = {
        ...row,
        status: action.status,
        closedAt: new Date(),
        issuedById: action.status === 'ISSUED' ? action.workerId : null,
      };
      stock.reserved -= row.quantity;
      if (action.status === 'ISSUED') stock.onHand -= row.quantity;
      store.reservations.set(row.id, closed);
      return structuredClone(closed);
    },
    async saveReservation({ userId, productId, quantity, idempotencyKey }) {
      const product = store.products.get(productId);
      if (!product) throw new Error('Reservation references a missing product');
      const row: Reservation = {
        id: store.nextReservationId++,
        userId,
        productId,
        quantity,
        status: 'ACTIVE',
        createdAt: new Date(),
        closedAt: null,
        issuedById: null,
      };
      const keys =
        store.reservationKeys.get(userId) ??
        new Map<string, IdempotencyRecord>();
      store.reservations.set(row.id, row);
      product.stock.reserved += quantity;
      keys.set(idempotencyKey, { productId, quantity, reservationId: row.id });
      store.reservationKeys.set(userId, keys);
      return structuredClone(row);
    },
  };
  return {
    findByKey: tx.findByKey,
    transaction(run) {
      const previous = writes.get(store) ?? Promise.resolve();
      const result = previous.then(() => run(tx));
      writes.set(
        store,
        result.then(
          () => {},
          () => {},
        ),
      );
      return result;
    },
  };
}

export function createMemoryReservationRepo(
  store: MemoryStore,
): ReservationRepo {
  return reservationRepo(createStore(store));
}
