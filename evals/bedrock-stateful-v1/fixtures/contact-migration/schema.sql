CREATE TABLE imports (
    id INTEGER PRIMARY KEY,
    team TEXT NOT NULL,
    email TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1))
);
PRAGMA user_version = 1;
