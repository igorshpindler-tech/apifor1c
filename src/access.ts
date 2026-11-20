import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue } from 'node:sqlite';
import { RequestError } from './errors.ts';

export interface Credentials { login: string; password: string }
export interface UserIdentity {
  id: string;
  login: string;
  role: 'staff' | 'portal';
  counterpartyId: string | null;
}

export interface Counterparty {
  id: string;
  name: string;
  verified: boolean;
  priceTypeId: string | null;
}
export interface PortalUser extends UserIdentity { accessGranted: boolean }
export interface AccessDirectory { counterparties: Counterparty[]; users: PortalUser[] }

const sessionLifetime = 8 * 60 * 60 * 1000;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

function validateNewCredentials(credentials: Credentials): Credentials {
  const login = credentials.login.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._@-]{2,63}$/.test(login)) throw new RequestError(400, 'Логин: 3–64 латинских символа, цифры, точка, @, дефис или подчёркивание');
  if (credentials.password.length < 12 || credentials.password.length > 256) throw new RequestError(400, 'Пароль: от 12 до 256 символов');
  return { login, password: credentials.password };
}

function toCounterparty(row: Record<string, SQLOutputValue>): Counterparty {
  return {
    id: String(row.id), name: String(row.name), verified: row.verified === 1,
    priceTypeId: row.price_type_id === null ? null : String(row.price_type_id),
  };
}

async function derivePassword(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key));
  });
}

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await derivePassword(password, salt)).toString('hex')}`;
}

async function verifyPassword(password: string, stored: string) {
  const [salt, encoded] = stored.split(':');
  if (!salt || !encoded) return false;
  const expected = Buffer.from(encoded, 'hex');
  const actual = await derivePassword(password, salt);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createAccessStore(databasePath: string, admin?: Credentials) {
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS counterparties (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 0,
      price_type_id TEXT
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      login TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('staff', 'portal')),
      counterparty_id TEXT REFERENCES counterparties(id),
      access_granted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
  `);
  if (databasePath !== ':memory:' && !admin && !database.prepare("SELECT id FROM users WHERE role = 'staff'").get()) {
    database.close();
    throw new Error('Для первого запуска задайте PORTAL_ADMIN_PASSWORD (не менее 12 символов)');
  }
  if (admin && !database.prepare('SELECT id FROM users WHERE role = ?').get('staff')) {
    let credentials: Credentials;
    try {
      credentials = validateNewCredentials(admin);
    } catch (error) {
      database.close();
      throw error;
    }
    database.prepare(`INSERT INTO users
      (id, login, password_hash, role, access_granted) VALUES (?, ?, ?, 'staff', 1)`)
      .run(randomUUID(), credentials.login, await hashPassword(credentials.password));
  }
  const dummyPassword = await hashPassword(randomBytes(32).toString('hex'));

  function counterpartyForUser(user: UserIdentity): Counterparty | null {
    if (!user.counterpartyId) return null;
    const row = database.prepare('SELECT * FROM counterparties WHERE id = ?').get(user.counterpartyId);
    if (!row) return null;
    return toCounterparty(row);
  }

  return {
    directory(): AccessDirectory {
      return {
        counterparties: database.prepare('SELECT * FROM counterparties ORDER BY name, id').all().map(toCounterparty),
        users: database.prepare("SELECT id, login, counterparty_id, access_granted FROM users WHERE role = 'portal' ORDER BY login, id").all().map(row => ({
          id: String(row.id), login: String(row.login), role: 'portal',
          counterpartyId: row.counterparty_id === null ? null : String(row.counterparty_id), accessGranted: row.access_granted === 1,
        })),
      };
    },
    addCounterparty(name: string, verified: boolean): Counterparty {
      if (name.trim().length < 2 || name.length > 160) throw new RequestError(400, 'Название контрагента: от 2 до 160 символов');
      const counterparty = { id: randomUUID(), name: name.trim(), verified, priceTypeId: null };
      database.prepare('INSERT INTO counterparties (id, name, verified) VALUES (?, ?, ?)')
        .run(counterparty.id, counterparty.name, Number(verified));
      return counterparty;
    },
    verifyCounterparty(id: string) {
      const result = database.prepare('UPDATE counterparties SET verified = 1 WHERE id = ?').run(id);
      if (!result.changes) throw new RequestError(404, 'Контрагент не найден');
    },
    async addUser(credentials: Credentials, counterpartyId: string) {
      const { login, password } = validateNewCredentials(credentials);
      if (!database.prepare('SELECT id FROM counterparties WHERE id = ?').get(counterpartyId)) throw new RequestError(400, 'Контрагент не найден');
      if (database.prepare('SELECT id FROM users WHERE login = ?').get(login)) throw new RequestError(409, 'Логин уже используется');
      const id = randomUUID();
      const passwordHash = await hashPassword(password);
      database.prepare(`INSERT INTO users (id, login, password_hash, role, counterparty_id)
        VALUES (?, ?, ?, 'portal', ?)`).run(id, login, passwordHash, counterpartyId);
      return { id, login, role: 'portal' as const, counterpartyId, accessGranted: false };
    },
    grant(userId: string) {
      const row = database.prepare(`SELECT u.id, c.verified FROM users u
        LEFT JOIN counterparties c ON c.id = u.counterparty_id WHERE u.id = ? AND u.role = 'portal'`).get(userId);
      if (!row) throw new RequestError(404, 'Пользователь портала не найден');
      if (row.verified !== 1) throw new RequestError(409, 'Сначала подтвердите проверку контрагента');
      database.prepare('UPDATE users SET access_granted = 1 WHERE id = ?').run(userId);
    },
    revoke(userId: string) {
      if (!database.prepare("SELECT id FROM users WHERE id = ? AND role = 'portal'").get(userId)) {
        throw new RequestError(404, 'Пользователь портала не найден');
      }
      database.exec('BEGIN');
      try {
        database.prepare('UPDATE users SET access_granted = 0 WHERE id = ?').run(userId);
        database.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    counterpartyForUser,
    catalogContext(user: UserIdentity): Counterparty {
      const allowed = database.prepare('SELECT access_granted FROM users WHERE id = ?').get(user.id);
      const counterparty = counterpartyForUser(user);
      if (user.role !== 'portal' || allowed?.access_granted !== 1 || !counterparty?.verified) {
        throw new RequestError(403, 'Доступ к каталогу не предоставлен. Обратитесь к сотруднику компании.');
      }
      return counterparty;
    },
    async login(credentials: Credentials) {
      const row = database.prepare('SELECT id, password_hash FROM users WHERE login = ?')
        .get(credentials.login.trim().toLowerCase());
      const matches = await verifyPassword(credentials.password, String(row?.password_hash ?? dummyPassword));
      if (!row || !matches) return null;
      database.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
      const token = randomBytes(32).toString('base64url');
      database.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(tokenHash(token), String(row.id), Date.now() + sessionLifetime);
      return token;
    },
    userForSession(token: string): UserIdentity | null {
      const row = database.prepare(`SELECT u.id, u.login, u.role, u.counterparty_id
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`)
        .get(tokenHash(token), Date.now());
      if (!row) return null;
      return {
        id: String(row.id), login: String(row.login),
        role: row.role === 'staff' ? 'staff' : 'portal',
        counterpartyId: row.counterparty_id === null ? null : String(row.counterparty_id),
      };
    },
    logout(token: string) {
      database.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
    },
    close() { database.close(); },
  };
}
