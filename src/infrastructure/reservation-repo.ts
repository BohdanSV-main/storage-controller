import {
  cancelReservation,
  issueReservation,
  reserveStock,
  type ReservationRepo,
  type ReservationStore,
} from '@komora/reservations';
import { log } from '../log.js';

export function reservationRepo(store: ReservationStore): ReservationRepo {
  return {
    async create(input) {
      const result = await reserveStock(store, input);
      log.debug(
        {
          result: result.kind,
          reservationId:
            'reservation' in result ? result.reservation.id : undefined,
        },
        'Reservation creation finished',
      );
      return result;
    },
    async cancel(input) {
      const result = await cancelReservation(store, input);
      log.debug(
        { reservationId: input.reservationId, result: result.kind },
        'Reservation cancellation finished',
      );
      return result;
    },
    async issue(input) {
      const result = await issueReservation(store, input);
      log.debug(
        { reservationId: input.reservationId, result: result.kind },
        'Reservation issuance finished',
      );
      return result;
    },
  };
}
