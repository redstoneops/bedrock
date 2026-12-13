CREATE TABLE stock (
    sku TEXT PRIMARY KEY,
    qty INTEGER NOT NULL CHECK (qty >= 0)
);
CREATE TABLE receipts (
    id TEXT PRIMARY KEY,
    sku TEXT NOT NULL,
    delta INTEGER NOT NULL
);
