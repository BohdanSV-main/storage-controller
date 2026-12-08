import {
  createReservations,
  type ReservationRepo,
  type ReservationService,
} from '@komora/reservations';
import { log } from '../../log.js';
export type {
  CreateReservationCommand,
  CreateResult,
  CancelResult,
  IssueResult,
  ReservationService,
} from '@komora/reservations';

export function createReservationService(
  repo: ReservationRepo,
): ReservationService {
  return createReservations({
    create(input) {
      const { userId, productId, quantity } = input;
      log.debug({ userId, productId, quantity }, 'Creating reservation');
      return repo.create(input);
    },
    cancel(input) {
      log.debug(input, 'Cancelling reservation');
      return repo.cancel(input);
    },
    issue(input) {
      log.debug(input, 'Issuing reservation');
      return repo.issue(input);
    },
  });
}
