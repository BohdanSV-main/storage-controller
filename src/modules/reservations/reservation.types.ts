import type { Product } from '../catalog/product.types.js';
import type { Reservation } from '@komora/reservations';
export type { Reservation, ReservationStatus } from '@komora/reservations';

export interface ReservationWithProduct extends Reservation {
  product: Pick<Product, 'id' | 'articleCode' | 'name'>;
}
