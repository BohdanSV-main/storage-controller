INSERT INTO "Product" ("articleCode", name, "desc")
SELECT 'LOAD-' || n, 'Product ' || n, 'Load fixture'
FROM generate_series(1, 100) n ORDER BY n;

WITH fixtures AS (
    SELECT u.id AS owner, n, 1 + (u.id * 7 + n) % 99 AS product,
           CASE WHEN n <= 20 THEN 'ACTIVE' WHEN n <= 60 THEN 'ISSUED' ELSE 'CANCELLED' END AS status,
           timestamptz '2026-01-01 00:00:00+00' + (u.id * 100 + n) * interval '1 minute' AS created
    FROM "User" u CROSS JOIN generate_series(1, 100) n
    WHERE u.role = 'USER'
)
INSERT INTO "Reservation" ("userId", "productId", quantity, status, "createdAt", "closedAt", "issuedById")
SELECT owner, product, 1, status::"ReservationStatus", created,
       CASE WHEN status <> 'ACTIVE' THEN created + interval '1 hour' END,
       CASE WHEN status = 'ISSUED' THEN (SELECT id FROM "User" WHERE role = 'WORKER') END
FROM fixtures ORDER BY owner, n;

INSERT INTO "Stock" ("productId", "onHand", reserved)
SELECT p.id, 100, coalesce(sum(r.quantity), 0)
FROM "Product" p LEFT JOIN "Reservation" r ON r."productId" = p.id AND r.status = 'ACTIVE'
GROUP BY p.id;

INSERT INTO "ReservationIdempotencyKey" ("userId", key, "productId", quantity, "reservationId")
SELECT "userId", 'seed-' || id, "productId", quantity, id FROM "Reservation";
