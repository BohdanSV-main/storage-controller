import {
  KeyConflict,
  type ReservationRepo,
  type ReservationStore,
} from '@komora/reservations';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { reservationRepo } from '../reservation-repo.js';
import { runSerializableTx } from './serializable-transaction.js';

function isKeyConflict(error: unknown) {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2002'
  )
    return false;
  const adapter = error.meta?.driverAdapterError as
    | { cause?: { constraint?: { index?: string; fields?: string[] } } }
    | undefined;
  const constraint = adapter?.cause?.constraint;
  return (
    constraint?.index === 'ReservationIdempotencyKey_pkey' ||
    constraint?.fields?.join(',') === 'userId,key'
  );
}

function createStore(prisma: PrismaClient): ReservationStore {
  const findByKey = async (
    client: Pick<PrismaClient, 'reservationIdempotencyKey'>,
    userId: number,
    key: string,
  ) => {
    const row = await client.reservationIdempotencyKey.findUnique({
      where: { userId_key: { userId, key } },
      select: { reservation: true },
    });
    return row?.reservation ?? null;
  };
  return {
    findByKey: (userId, key) => findByKey(prisma, userId, key),
    transaction: (run) =>
      runSerializableTx(prisma, (tx) =>
        run({
          findByKey: (userId, key) => findByKey(tx, userId, key),
          async findProductStock(id) {
            const product = await tx.product.findUnique({
              where: { id },
              include: { stock: true },
            });
            if (!product) return null;
            if (!product.stock)
              throw new Error(`Stock record is missing for product ${id}.`);
            return product.stock;
          },
          findReservation: (id) => tx.reservation.findUnique({ where: { id } }),
          findStock: (productId) =>
            tx.stock.findUnique({ where: { productId } }),
          async closeReservation(row, action) {
            const decrement = { decrement: row.quantity };
            await tx.stock.update({
              where: { productId: row.productId },
              data:
                action.status === 'ISSUED'
                  ? { onHand: decrement, reserved: decrement }
                  : { reserved: decrement },
            });
            return tx.reservation.update({
              where: { id: row.id },
              data: {
                status: action.status,
                closedAt: new Date(),
                issuedById: action.status === 'ISSUED' ? action.workerId : null,
              },
            });
          },
          async saveReservation({
            userId,
            productId,
            quantity,
            idempotencyKey,
          }) {
            await tx.stock.update({
              where: { productId },
              data: { reserved: { increment: quantity } },
            });
            const reservation = await tx.reservation.create({
              data: { userId, productId, quantity },
            });
            try {
              await tx.reservationIdempotencyKey.create({
                data: {
                  userId,
                  productId,
                  quantity,
                  key: idempotencyKey,
                  reservationId: reservation.id,
                },
              });
            } catch (error) {
              if (isKeyConflict(error))
                throw new KeyConflict('Reservation key already exists', {
                  cause: error,
                });
              throw error;
            }
            return reservation;
          },
        }),
      ),
  };
}

export function createPrismaReservationRepo(
  prisma: PrismaClient,
): ReservationRepo {
  return reservationRepo(createStore(prisma));
}
