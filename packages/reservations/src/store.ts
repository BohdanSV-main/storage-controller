import type {
  CreateReservationInput,
  CreateReservationResult,
  Reservation,
} from './types.js';

interface KeyLookup {
  findByKey(userId: number, key: string): Promise<Reservation | null>;
}

type CloseAction =
  { status: 'CANCELLED' } | { status: 'ISSUED'; workerId: number };

export interface ReservationTx extends KeyLookup {
  findProductStock(
    productId: number,
  ): Promise<{ onHand: number; reserved: number } | null>;
  findReservation(id: number): Promise<Reservation | null>;
  closeReservation(row: Reservation, action: CloseAction): Promise<Reservation>;
  findStock(
    productId: number,
  ): Promise<{ onHand: number; reserved: number } | null>;
  saveReservation(input: CreateReservationInput): Promise<Reservation>;
}

export interface ReservationStore extends KeyLookup {
  transaction<T>(run: (tx: ReservationTx) => Promise<T>): Promise<T>;
}

export class KeyConflict extends Error {}

function replay(
  row: Reservation,
  input: CreateReservationInput,
): CreateReservationResult {
  if (row.productId !== input.productId || row.quantity !== input.quantity)
    return { kind: 'idempotency-conflict' };
  return { kind: 'replayed', reservation: row };
}

export async function reserveStock(
  store: ReservationStore,
  input: CreateReservationInput,
): Promise<CreateReservationResult> {
  if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0)
    throw new Error('Quantity must be a positive integer');

  const { userId, productId, quantity, idempotencyKey } = input;
  try {
    return await store.transaction<CreateReservationResult>(async (tx) => {
      const row = await tx.findByKey(userId, idempotencyKey);
      if (row) return replay(row, input);
      const stock = await tx.findProductStock(productId);
      if (!stock) return { kind: 'product-not-found' };
      if (quantity > stock.onHand - stock.reserved)
        return { kind: 'insufficient-stock' };
      return { kind: 'created', reservation: await tx.saveReservation(input) };
    });
  } catch (error) {
    if (!(error instanceof KeyConflict)) throw error;
    const row = await store.findByKey(userId, idempotencyKey);
    if (!row) throw error.cause ?? error;
    return replay(row, input);
  }
}
