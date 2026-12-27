import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './http.js';

export type Role = 'owner' | 'editor' | 'viewer';
export const ROLES: readonly Role[] = ['owner', 'editor', 'viewer'];
export type ShareRole = 'viewer' | 'editor';
export type ShareLinkStatus = 'active' | 'expired' | 'revoked';

const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{1,39}$/;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SHARE_LINK_DAY_MS = 24 * 60 * 60 * 1000;
const SHARE_LINK_DEFAULT_TTL_MS = 7 * SHARE_LINK_DAY_MS;
const SHARE_LINK_MAX_DAYS = 365;

export interface AccountUser {
  id: string;
  username: string;
}

export interface Membership {
  notebookId: string;
  userId: string;
  role: Role;
  createdAt: string;
}

export interface MemberView extends Membership {
  username: string;
}

export interface PendingInvitation {
  id: string;
  role: Role;
  createdBy: string;
  createdByUsername: string;
  createdAt: string;
  expiresAt: string;
}

export interface AccountSession {
  user: AccountUser;
  token: string;
  expiresAt: string;
}

export interface CreatedInvitation {
  id: string;
  code: string;
  role: Role;
  expiresAt: string;
}

export interface ClaimResult {
  membership: Membership;
  created: boolean;
}

export interface ShareLinkSummary {
  id: string;
  role: ShareRole;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  status: ShareLinkStatus;
}

export interface CreatedShareLink {
  id: string;
  role: ShareRole;
  token: string;
  url: string;
  expiresAt: string | null;
}

export interface ShareLinkAccess {
  notebookId: string;
  role: ShareRole;
  expiresAt: string | null;
  revokedAt: string | null;
}

interface UserRow {
  id: string;
  username: string;
  passwordSalt: string;
  passwordHash: string;
}

interface SessionRow {
  userId: string;
  username: string;
  expiresAt: string;
}

interface InvitationRow {
  id: string;
  notebookId: string;
  role: Role;
  expiresAt: string;
  acceptedAt: string | null;
}

export function ensureAccountsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notebook_members (
      notebook_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('owner','editor','viewer')),
      created_at TEXT NOT NULL,
      PRIMARY KEY(notebook_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS invitations (
      id TEXT PRIMARY KEY,
      notebook_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('owner','editor','viewer')),
      token_hash TEXT UNIQUE NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      accepted_by TEXT,
      accepted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS share_links (
      id TEXT PRIMARY KEY,
      notebook_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('viewer','editor')),
      token_hash TEXT UNIQUE NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT
    );
  `);
}

function nowIso(): string {
  return new Date().toISOString();
}

function plusMs(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sessionToken(): string {
  return randomBytes(32).toString('base64url');
}

function invitationCode(): string {
  return randomBytes(24).toString('base64url');
}

function shareToken(): string {
  return randomBytes(32).toString('base64url');
}

function usernameForRegistration(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'username is required');
  const username = value.trim();
  if (!USERNAME_PATTERN.test(username)) {
    throw new HttpError(
      400,
      'username must be 2 to 40 letters, digits, dots, underscores, or hyphens, and start with a letter or digit',
    );
  }
  return username;
}

function passwordForRegistration(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, 'password is required');
  if (value.length < 8) throw new HttpError(400, 'password must be at least 8 characters');
  if (value.length > 1024) throw new HttpError(400, 'password must be at most 1024 characters');
  return value;
}

function passwordRecord(password: string): { salt: string; hash: string } {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function passwordMatches(password: string, saltHex: string, hashHex: string): boolean {
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length === 0) return false;
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function roleForWrite(value: unknown): Role {
  if (typeof value !== 'string' || !ROLES.includes(value as Role)) {
    throw new HttpError(400, 'role must be owner, editor, or viewer');
  }
  return value as Role;
}

function shareRoleForWrite(value: unknown): ShareRole {
  if (value !== 'viewer' && value !== 'editor') {
    throw new HttpError(400, 'role must be viewer or editor');
  }
  return value;
}

function shareLinkExpiry(value: unknown): string | null {
  if (value === undefined) return plusMs(SHARE_LINK_DEFAULT_TTL_MS);
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > SHARE_LINK_MAX_DAYS) {
    throw new HttpError(400, `expiresInDays must be a finite number from 0 to ${SHARE_LINK_MAX_DAYS}, or null`);
  }
  if (value === 0) return null;
  return plusMs(value * SHARE_LINK_DAY_MS);
}

export function shareLinkStatus(link: Pick<ShareLinkAccess, 'expiresAt' | 'revokedAt'>): ShareLinkStatus {
  if (link.revokedAt !== null) return 'revoked';
  if (link.expiresAt !== null && Date.parse(link.expiresAt) <= Date.now()) return 'expired';
  return 'active';
}

function isUsernameUniqueError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: users\.username/.test(error.message);
}

export class AccountsStore {
  constructor(private readonly db: DatabaseSync) {}

  register(usernameInput: unknown, passwordInput: unknown): AccountSession {
    const username = usernameForRegistration(usernameInput);
    const password = passwordForRegistration(passwordInput);
    const record = passwordRecord(password);
    const id = randomUUID();
    const createdAt = nowIso();
    return this.transaction(() => {
      try {
        this.db
          .prepare('INSERT INTO users (id, username, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(id, username, record.salt, record.hash, createdAt);
      } catch (error) {
        if (isUsernameUniqueError(error)) throw new HttpError(409, 'That username is already taken');
        throw error;
      }
      return { user: { id, username }, ...this.createSession(id) };
    });
  }

  login(usernameInput: unknown, passwordInput: unknown): AccountSession {
    if (typeof usernameInput !== 'string' || typeof passwordInput !== 'string' || !usernameInput.trim() || !passwordInput) {
      throw new HttpError(400, 'username and password are required');
    }
    const username = usernameInput.trim();
    const row = this.db
      .prepare('SELECT id, username, password_salt AS passwordSalt, password_hash AS passwordHash FROM users WHERE username = ?')
      .get(username) as unknown as UserRow | undefined;
    if (!row || !passwordMatches(passwordInput, row.passwordSalt, row.passwordHash)) {
      throw new HttpError(401, 'Invalid username or password');
    }
    return { user: { id: row.id, username: row.username }, ...this.createSession(row.id) };
  }

  authenticate(token: string): AccountUser | null {
    if (!token) return null;
    const row = this.db
      .prepare(
        `SELECT s.user_id AS userId, s.expires_at AS expiresAt, u.username AS username
         FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(sha256(token)) as unknown as SessionRow | undefined;
    if (!row || Date.parse(row.expiresAt) <= Date.now()) return null;
    return { id: row.userId, username: row.username };
  }

  logout(token: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  membershipsFor(userId: string): Array<{ notebookId: string; role: Role }> {
    return this.db
      .prepare('SELECT notebook_id AS notebookId, role FROM notebook_members WHERE user_id = ? ORDER BY notebook_id')
      .all(userId) as unknown as Array<{ notebookId: string; role: Role }>;
  }

  getMembership(notebookId: string, userId: string): Membership | null {
    const row = this.db
      .prepare(
        `SELECT notebook_id AS notebookId, user_id AS userId, role, created_at AS createdAt
         FROM notebook_members WHERE notebook_id = ? AND user_id = ?`,
      )
      .get(notebookId, userId) as unknown as Membership | undefined;
    return row ?? null;
  }

  claim(notebookId: string, userId: string): ClaimResult {
    return this.transaction(() => {
      const existing = this.getMembership(notebookId, userId);
      if (existing) return { membership: existing, created: false };
      if (this.db.prepare('SELECT 1 AS present FROM notebook_members WHERE notebook_id = ? LIMIT 1').get(notebookId)) {
        throw new HttpError(409, 'This notebook already has members and cannot be claimed');
      }
      if (this.db.prepare('SELECT 1 AS present FROM snapshots WHERE notebook_id = ? LIMIT 1').get(notebookId)) {
        throw new HttpError(409, 'This notebook already has stored snapshots and cannot be claimed');
      }
      const createdAt = nowIso();
      this.db
        .prepare('INSERT INTO notebook_members (notebook_id, user_id, role, created_at) VALUES (?, ?, ?, ?)')
        .run(notebookId, userId, 'owner', createdAt);
      return {
        membership: { notebookId, userId, role: 'owner', createdAt },
        created: true,
      };
    });
  }

  listMembers(notebookId: string, actorId: string): { members: MemberView[]; invitations: PendingInvitation[] } {
    this.memberOrThrow(notebookId, actorId);
    const members = this.db
      .prepare(
        `SELECT m.notebook_id AS notebookId, m.user_id AS userId, u.username AS username,
                m.role AS role, m.created_at AS createdAt
         FROM notebook_members m JOIN users u ON u.id = m.user_id
         WHERE m.notebook_id = ?
         ORDER BY m.created_at, m.user_id`,
      )
      .all(notebookId) as unknown as MemberView[];
    const invitations = this.db
      .prepare(
        `SELECT i.id AS id, i.role AS role, i.created_by AS createdBy,
                COALESCE(u.username, '') AS createdByUsername,
                i.created_at AS createdAt, i.expires_at AS expiresAt
         FROM invitations i LEFT JOIN users u ON u.id = i.created_by
         WHERE i.notebook_id = ? AND i.accepted_at IS NULL AND i.expires_at > ?
         ORDER BY i.created_at, i.id`,
      )
      .all(notebookId, nowIso()) as unknown as PendingInvitation[];
    return { members, invitations };
  }

  createInvitation(notebookId: string, actorId: string, roleInput: unknown): CreatedInvitation {
    return this.transaction(() => {
      this.ownerOrThrow(notebookId, actorId);
      const role = roleForWrite(roleInput);
      const id = randomUUID();
      const code = invitationCode();
      const createdAt = nowIso();
      const expiresAt = plusMs(INVITATION_TTL_MS);
      this.db
        .prepare(
          `INSERT INTO invitations (id, notebook_id, role, token_hash, created_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, notebookId, role, sha256(code), actorId, createdAt, expiresAt);
      return { id, code, role, expiresAt };
    });
  }

  acceptInvitation(code: string, userId: string): Membership {
    if (!code) throw new HttpError(404, 'Invitation not found');
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT id, notebook_id AS notebookId, role, expires_at AS expiresAt, accepted_at AS acceptedAt
           FROM invitations WHERE token_hash = ?`,
        )
        .get(sha256(code)) as unknown as InvitationRow | undefined;
      if (!row) throw new HttpError(404, 'Invitation not found');
      if (row.acceptedAt !== null) throw new HttpError(409, 'Invitation has already been accepted');
      if (Date.parse(row.expiresAt) <= Date.now()) throw new HttpError(410, 'Invitation has expired');
      let membership = this.getMembership(row.notebookId, userId);
      if (!membership) {
        const createdAt = nowIso();
        this.db
          .prepare('INSERT INTO notebook_members (notebook_id, user_id, role, created_at) VALUES (?, ?, ?, ?)')
          .run(row.notebookId, userId, row.role, createdAt);
        membership = { notebookId: row.notebookId, userId, role: row.role, createdAt };
      }
      this.db
        .prepare('UPDATE invitations SET accepted_by = ?, accepted_at = ? WHERE id = ? AND accepted_at IS NULL')
        .run(userId, nowIso(), row.id);
      return membership;
    });
  }

  setMemberRole(notebookId: string, actorId: string, targetId: string, roleInput: unknown): MemberView {
    return this.transaction(() => {
      this.ownerOrThrow(notebookId, actorId);
      const role = roleForWrite(roleInput);
      const target = this.getMembership(notebookId, targetId);
      if (!target) throw new HttpError(404, 'Notebook member not found');
      if (target.role === 'owner' && role !== 'owner') this.guardLastOwner(notebookId);
      if (target.role !== role) {
        this.db
          .prepare('UPDATE notebook_members SET role = ? WHERE notebook_id = ? AND user_id = ?')
          .run(role, notebookId, targetId);
      }
      return this.memberWithUsername(notebookId, targetId);
    });
  }

  removeMember(notebookId: string, actorId: string, targetId: string): void {
    this.transaction(() => {
      this.ownerOrThrow(notebookId, actorId);
      const target = this.getMembership(notebookId, targetId);
      if (!target) throw new HttpError(404, 'Notebook member not found');
      if (target.role === 'owner') this.guardLastOwner(notebookId);
      this.db.prepare('DELETE FROM notebook_members WHERE notebook_id = ? AND user_id = ?').run(notebookId, targetId);
    });
  }

  createShareLink(
    notebookId: string,
    actorId: string,
    roleInput: unknown,
    expiresInDaysInput?: unknown,
  ): CreatedShareLink {
    return this.transaction(() => {
      this.ownerOrThrow(notebookId, actorId, 'manage share links');
      const role = shareRoleForWrite(roleInput);
      const expiresAt = shareLinkExpiry(expiresInDaysInput);
      const id = randomUUID();
      const token = shareToken();
      const createdAt = nowIso();
      this.db
        .prepare(
          `INSERT INTO share_links (id, notebook_id, role, token_hash, created_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, notebookId, role, sha256(token), actorId, createdAt, expiresAt);
      return { id, role, token, url: `/share/${token}`, expiresAt };
    });
  }

  listShareLinks(notebookId: string, actorId: string): { links: ShareLinkSummary[] } {
    this.ownerOrThrow(notebookId, actorId, 'manage share links');
    const rows = this.db
      .prepare(
        `SELECT id, role, created_at AS createdAt, expires_at AS expiresAt, revoked_at AS revokedAt
         FROM share_links WHERE notebook_id = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(notebookId) as unknown as Array<Omit<ShareLinkSummary, 'status'>>;
    return { links: rows.map((row) => ({ ...row, status: shareLinkStatus(row) })) };
  }

  revokeShareLink(notebookId: string, actorId: string, linkId: string): void {
    this.transaction(() => {
      this.ownerOrThrow(notebookId, actorId, 'manage share links');
      const row = this.db
        .prepare('SELECT id, revoked_at AS revokedAt FROM share_links WHERE id = ? AND notebook_id = ?')
        .get(linkId, notebookId) as unknown as { id: string; revokedAt: string | null } | undefined;
      if (!row) throw new HttpError(404, 'Share link not found');
      if (row.revokedAt === null) {
        this.db
          .prepare('UPDATE share_links SET revoked_at = ? WHERE id = ? AND notebook_id = ?')
          .run(nowIso(), linkId, notebookId);
      }
    });
  }

  getShareLinkByToken(token: string): ShareLinkAccess | null {
    if (!token) return null;
    const row = this.db
      .prepare(
        `SELECT notebook_id AS notebookId, role, expires_at AS expiresAt, revoked_at AS revokedAt
         FROM share_links WHERE token_hash = ?`,
      )
      .get(sha256(token)) as unknown as ShareLinkAccess | undefined;
    return row ?? null;
  }

  private createSession(userId: string): { token: string; expiresAt: string } {
    const token = sessionToken();
    const createdAt = nowIso();
    const expiresAt = plusMs(SESSION_TTL_MS);
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha256(token), userId, createdAt, expiresAt);
    return { token, expiresAt };
  }

  private memberOrThrow(notebookId: string, userId: string): Membership {
    const membership = this.getMembership(notebookId, userId);
    if (!membership) throw new HttpError(403, 'You are not a member of this notebook');
    return membership;
  }

  private ownerOrThrow(notebookId: string, userId: string, action = 'manage members'): Membership {
    const membership = this.memberOrThrow(notebookId, userId);
    if (membership.role !== 'owner') throw new HttpError(403, `Only a notebook owner can ${action}`);
    return membership;
  }

  private guardLastOwner(notebookId: string): void {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM notebook_members WHERE notebook_id = ? AND role = 'owner'")
      .get(notebookId) as unknown as { count: number };
    if (Number(row.count) <= 1) throw new HttpError(409, 'A notebook must keep at least one owner');
  }

  private memberWithUsername(notebookId: string, userId: string): MemberView {
    const row = this.db
      .prepare(
        `SELECT m.notebook_id AS notebookId, m.user_id AS userId, u.username AS username,
                m.role AS role, m.created_at AS createdAt
         FROM notebook_members m JOIN users u ON u.id = m.user_id
         WHERE m.notebook_id = ? AND m.user_id = ?`,
      )
      .get(notebookId, userId) as unknown as MemberView | undefined;
    if (!row) throw new HttpError(404, 'Notebook member not found');
    return row;
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // The original error is more useful than a rollback failure.
      }
      throw error;
    }
  }
}
