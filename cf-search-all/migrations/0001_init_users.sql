-- Exact 1:1 mirror of local app/auth.py schema.
-- Stores ONLY identity & salted PBKDF2-SHA256 password hashes; ZERO user research data!
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    second_password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_login_at TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
