import type { ReservationStore, ReservationTx } from './store.js';
import type {
  CancelReservationInput,
  CancelReservationResult,
  IssueReservationInput,
  IssueReservationResult,
  Reservation,
} from './types.js';

async function checkStock(tx: ReservationTx, row: Reservation, issue: boolean) {
  const stock = await tx.findStock(row.productId);
  if (
    !stock ||
    stock.reserved < row.quantity ||
    (issue && stock.onHand < row.quantity)
  )
    throw new Error('Stock is inconsistent with the reservation.');
}

export function cancelReservation(
  store: ReservationStore,
  { reservationId, userId }: CancelReservationInput,
): Promise<CancelReservationResult> {
  return store.transaction(async (tx) => {
    const row = await tx.findReservation(reservationId);
    if (!row) return { kind: 'not-found' };
    if (row.userId !== userId) return { kind: 'forbidden' };
    if (row.status === 'CANCELLED')
      return { kind: 'replayed', reservation: row };
    if (row.status !== 'ACTIVE') return { kind: 'invalid-status' };
    await checkStock(tx, row, false);
    return {
      kind: 'cancelled',
      reservation: await tx.closeReservation(row, { status: 'CANCELLED' }),
    };
  });
}

export function issueReservation(
  store: ReservationStore,
  { reservationId, workerId }: IssueReservationInput,
): Promise<IssueReservationResult> {
  return store.transaction(async (tx) => {
    const row = await tx.findReservation(reservationId);
    if (!row) return { kind: 'not-found' };
    if (row.status === 'ISSUED') return { kind: 'replayed', reservation: row };
    if (row.status !== 'ACTIVE') return { kind: 'invalid-status' };
    await checkStock(tx, row, true);
    return {
      kind: 'issued',
      reservation: await tx.closeReservation(row, {
        status: 'ISSUED',
        workerId,
      }),
    };
  });
}
