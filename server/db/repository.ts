import type { DatabaseAdapter, SqlParam } from './adapter.ts';
import { classifyFolder, normalizeFolderPath } from './folder-classifier.ts';
import {
  constantTimeEqualHex,
  generateId,
  generateSecretToken,
  sha256Hex,
} from '../security.ts';
import type {
  AgentRecord,
  AgentStatus,
  Company,
  DashboardData,
  DataOrigin,
  EmailEvent,
  EventType,
  MailFolder,
  Mailbox,
  MessageMovement,
  ReconciliationMethod,
  SyncRunRecord,
  SystemSettings,
  TrackedMessage,
  UserRole,
  UserSummary,
} from '../../src/types.ts';

function envMinutes(key: string, fallback: number): number {
  const raw = Number(process.env[key]);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : fallback;
}

export interface DiscoveryFolderInput {
  externalFolderId?: string | null;
  fullPath: string;
  name?: string;
  currentMessageCount?: number;
}

export interface SyncMessageInput {
  internetMessageId?: string | null;
  entryId?: string | null;
  fingerprint?: string | null;
  folderPath: string;
  receivedAt?: string | null;
  senderEmail?: string | null;
  subject?: string | null;
}

export interface SyncExplicitMoveInput {
  internetMessageId?: string | null;
  entryId?: string | null;
  fingerprint?: string | null;
  fromFolderPath: string;
  toFolderPath: string;
  movedAt?: string | null;
  receivedAt?: string | null;
  senderEmail?: string | null;
  subject?: string | null;
}

export interface SyncPayloadInput {
  idempotencyKey?: string;
  mailboxEmail: string;
  syncedAt?: string;
  folders?: Array<{
    fullPath: string;
    externalFolderId?: string | null;
    name?: string;
    messageCount: number;
  }>;
  newMessages?: SyncMessageInput[];
  movedMessages?: SyncExplicitMoveInput[];
  presentMessages?: SyncMessageInput[];
  missingMessages?: Array<Pick<SyncMessageInput, 'internetMessageId' | 'entryId' | 'fingerprint' | 'receivedAt'>>;
}

export interface DashboardFilter {
  origin: DataOrigin;
  companyId?: string;
  mailboxId?: string;
  folderId?: string;
  eventType?: EventType;
  periodDays?: number;
  dayStart?: string;
}

export interface EventFilter {
  origin: DataOrigin;
  companyId?: string;
  mailboxId?: string;
  folderPath?: string;
  eventType?: EventType;
  periodDays?: number;
  dayStart?: string;
  search?: string;
  limit?: number;
}

export class TrackingRepository {
  private db: DatabaseAdapter;
  private databasePath: string;

  constructor(db: DatabaseAdapter, databasePath = './data/tlmail-tracking.sqlite') {
    this.db = db;
    this.databasePath = databasePath;
  }

  getAgentStaleMinutes(): number {
    return envMinutes('AGENT_STALE_MINUTES', 60);
  }

  getDataStaleMinutes(): number {
    return envMinutes('DATA_STALE_MINUTES', 120);
  }

  private computeAgentState(status: string, lastSeenAt: string | null): { computedStatus: AgentStatus; isStale: boolean } {
    if (status === 'revoked') {
      return { computedStatus: 'revoked', isStale: true };
    }
    if (!lastSeenAt) {
      return { computedStatus: 'disconnected', isStale: true };
    }
    const ageMs = Date.now() - Date.parse(lastSeenAt);
    const staleMs = this.getAgentStaleMinutes() * 60_000;
    if (ageMs > staleMs * 2) {
      return { computedStatus: 'disconnected', isStale: true };
    }
    if (ageMs > staleMs) {
      return { computedStatus: 'idle', isStale: true };
    }
    return { computedStatus: 'online', isStale: false };
  }

  private isTimestampStale(iso: string | null): boolean {
    if (!iso) return true;
    const ageMs = Date.now() - Date.parse(iso);
    return ageMs > this.getDataStaleMinutes() * 60_000;
  }

  // ---------------------------------------------------------------------------
  // Utilisateurs & Sessions
  // ---------------------------------------------------------------------------
  async countUsers(): Promise<number> {
    const row = await this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
    return Number(row?.cnt ?? 0);
  }

  async listAdminUsers(): Promise<UserSummary[]> {
    const rows = await this.db.all<{
      id: string; email: string; display_name: string; role: UserRole;
      created_at: string; last_login_at: string | null;
    }>(
      "SELECT id, email, display_name, role, created_at, last_login_at FROM users WHERE role = 'admin' ORDER BY created_at ASC",
    );
    return rows.map((row) => ({
      id: row.id, email: row.email, displayName: row.display_name, role: row.role,
      createdAt: row.created_at, lastLoginAt: row.last_login_at,
    }));
  }

  async deleteAdminUser(userId: string): Promise<boolean> {
    const result = await this.db.run(
      "DELETE FROM users WHERE id = ? AND role = 'admin' AND (SELECT COUNT(*) FROM users WHERE role = 'admin') > 1",
      [userId],
    );
    return result.changes === 1;
  }

  async findUserByEmail(email: string): Promise<(UserSummary & { passwordHash: string }) | null> {
    const row = await this.db.get<{
      id: string;
      email: string;
      display_name: string;
      password_hash: string;
      role: UserRole;
      created_at: string;
      last_login_at: string | null;
    }>('SELECT id, email, display_name, password_hash, role, created_at, last_login_at FROM users WHERE LOWER(email) = LOWER(?)', [
      email.trim(),
    ]);
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      passwordHash: row.password_hash,
      role: row.role,
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at,
    };
  }

  async setupInitialAdmin(input: {
    email: string;
    displayName: string;
    passwordHash: string;
  }): Promise<{ user: UserSummary; session: { token: string; expiresAt: string } } | null> {
    if (this.db.batch) {
      // D1 has no interactive transaction API. A guarded INSERT ... SELECT
      // followed by session creation in one D1 batch makes first-admin setup atomic.
      const userId = generateId('usr');
      const sessionId = generateId('ses');
      const token = generateSecretToken('tlm_ses');
      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + 1000 * 60 * 60 * 24 * 7).toISOString();
      const email = input.email.trim().toLowerCase();
      const displayName = input.displayName.trim();
      const results = await this.db.batch([
        {
          sql: `INSERT INTO users (id, email, display_name, password_hash, role, created_at, last_login_at)
                SELECT ?, ?, ?, ?, 'admin', ?, NULL
                WHERE NOT EXISTS (SELECT 1 FROM users)`,
          params: [userId, email, displayName, input.passwordHash, nowIso],
        },
        {
          sql: `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
                SELECT ?, ?, ?, ?, ?
                WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)`,
          params: [sessionId, userId, sha256Hex(token), expiresAt, nowIso, userId],
        },
        {
          sql: 'UPDATE users SET last_login_at = ? WHERE id = ?',
          params: [nowIso, userId],
        },
      ]);
      if (results[0]?.changes !== 1) return null;
      if (results[1]?.changes !== 1) {
        throw new Error('La session administrateur initiale n’a pas pu être créée.');
      }
      return {
        user: {
          id: userId,
          email,
          displayName,
          role: 'admin',
          createdAt: nowIso,
          lastLoginAt: nowIso,
        },
        session: { token, expiresAt },
      };
    }

    return this.db.transaction(async () => {
      const row = await this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
      if (Number(row?.cnt ?? 0) > 0) return null;
      const user = await this.createUser({
        email: input.email,
        displayName: input.displayName,
        passwordHash: input.passwordHash,
        role: 'admin',
      });
      const session = await this.createSession(user.id);
      return { user, session };
    });
  }

  async createUser(input: {
    email: string;
    displayName: string;
    passwordHash: string;
    role?: UserRole;
  }): Promise<UserSummary> {
    const id = generateId('usr');
    const now = new Date().toISOString();
    const role: UserRole = input.role ?? 'admin';
    await this.db.run(
      `INSERT INTO users (id, email, display_name, password_hash, role, created_at, last_login_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      [id, input.email.trim().toLowerCase(), input.displayName.trim(), input.passwordHash, role, now],
    );
    return {
      id,
      email: input.email.trim().toLowerCase(),
      displayName: input.displayName.trim(),
      role,
      createdAt: now,
      lastLoginAt: null,
    };
  }

  async createSession(userId: string): Promise<{ token: string; expiresAt: string }> {
    const id = generateId('ses');
    const token = generateSecretToken('tlm_ses');
    const tokenHash = sha256Hex(token);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 1000 * 60 * 60 * 24 * 7).toISOString();

    await this.db.run(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
      [id, userId, tokenHash, expiresAt, now.toISOString()],
    );
    await this.db.run(`UPDATE users SET last_login_at = ? WHERE id = ?`, [now.toISOString(), userId]);
    return { token, expiresAt };
  }

  async getUserBySessionToken(token: string): Promise<UserSummary | null> {
    const tokenHash = sha256Hex(token);
    const row = await this.db.get<{
      id: string;
      email: string;
      display_name: string;
      role: UserRole;
      created_at: string;
      last_login_at: string | null;
      expires_at: string;
    }>(
      `SELECT u.id, u.email, u.display_name, u.role, u.created_at, u.last_login_at, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
      [tokenHash],
    );
    if (!row) return null;
    if (Date.parse(row.expires_at) < Date.now()) {
      await this.db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
      return null;
    }
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at,
    };
  }

  async revokeSession(token: string): Promise<void> {
    await this.db.run('DELETE FROM sessions WHERE token_hash = ?', [sha256Hex(token)]);
  }

  // ---------------------------------------------------------------------------
  // Entreprises
  // ---------------------------------------------------------------------------
  async listCompanies(origin: DataOrigin, periodDays = 30): Promise<Company[]> {
    const cutoff = new Date(Date.now() - periodDays * 86_400_000).toISOString();
    const rows = await this.db.all<{
      id: string;
      name: string;
      siret: string | null;
      contact_name: string | null;
      contact_email: string | null;
      notes: string | null;
      is_active: number;
      data_origin: DataOrigin;
      created_at: string;
      updated_at: string;
      mailbox_count: number;
      monitored_mailbox_count: number;
      folder_count: number;
      monitored_folder_count: number;
      total_messages: number;
      last_sync_at: string | null;
      new_messages_period: number;
      moved_messages_period: number;
    }>(
      `SELECT
        c.*,
        (SELECT COUNT(*) FROM mailboxes m WHERE m.company_id = c.id) AS mailbox_count,
        (SELECT COUNT(*) FROM mailboxes m WHERE m.company_id = c.id AND m.monitoring_enabled = 1) AS monitored_mailbox_count,
        (SELECT COUNT(*) FROM folders f JOIN mailboxes m ON m.id = f.mailbox_id WHERE m.company_id = c.id) AS folder_count,
        (SELECT COUNT(*) FROM folders f JOIN mailboxes m ON m.id = f.mailbox_id WHERE m.company_id = c.id AND f.is_monitored = 1) AS monitored_folder_count,
        COALESCE((SELECT SUM(f.current_message_count) FROM folders f JOIN mailboxes m ON m.id = f.mailbox_id WHERE m.company_id = c.id AND f.is_monitored = 1 AND m.monitoring_enabled = 1), 0) AS total_messages,
        (SELECT MAX(m.last_sync_at) FROM mailboxes m WHERE m.company_id = c.id) AS last_sync_at,
        (SELECT COUNT(*) FROM events e WHERE e.company_id = c.id AND e.event_type = 'new_message' AND e.occurred_at >= ?) AS new_messages_period,
        (SELECT COUNT(*) FROM events e WHERE e.company_id = c.id AND e.event_type = 'message_moved' AND e.occurred_at >= ?) AS moved_messages_period
      FROM companies c
      WHERE c.data_origin = ?
      ORDER BY c.is_active DESC, c.name ASC`,
      [cutoff, cutoff, origin],
    );

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      siret: r.siret,
      contactName: r.contact_name,
      contactEmail: r.contact_email,
      notes: r.notes,
      isActive: Boolean(r.is_active),
      dataOrigin: r.data_origin,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      mailboxCount: Number(r.mailbox_count),
      monitoredMailboxCount: Number(r.monitored_mailbox_count),
      folderCount: Number(r.folder_count),
      monitoredFolderCount: Number(r.monitored_folder_count),
      totalMessages: Number(r.total_messages),
      newMessagesPeriod: Number(r.new_messages_period),
      movedMessagesPeriod: Number(r.moved_messages_period),
      lastSyncAt: r.last_sync_at,
    }));
  }

  async createCompany(
    origin: DataOrigin,
    input: { name: string; siret?: string | null; contactName?: string | null; contactEmail?: string | null; notes?: string | null },
  ): Promise<Company> {
    const id = generateId('co');
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO companies (id, name, siret, contact_name, contact_email, notes, is_active, data_origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [
        id,
        input.name.trim(),
        input.siret?.trim() || null,
        input.contactName?.trim() || null,
        input.contactEmail?.trim() || null,
        input.notes?.trim() || null,
        origin,
        now,
        now,
      ],
    );
    const list = await this.listCompanies(origin);
    const found = list.find((c) => c.id === id);
    if (!found) throw new Error('Entreprise introuvable après création');
    return found;
  }

  async updateCompany(
    id: string,
    input: {
      name?: string;
      siret?: string | null;
      contactName?: string | null;
      contactEmail?: string | null;
      notes?: string | null;
      isActive?: boolean;
    },
  ): Promise<Company | null> {
    const existing = await this.db.get<{ id: string; data_origin: DataOrigin; name: string; siret: string | null; contact_name: string | null; contact_email: string | null; notes: string | null; is_active: number }>(
      'SELECT * FROM companies WHERE id = ?',
      [id],
    );
    if (!existing) return null;

    const now = new Date().toISOString();
    await this.db.run(
      `UPDATE companies
       SET name = ?, siret = ?, contact_name = ?, contact_email = ?, notes = ?, is_active = ?, updated_at = ?
       WHERE id = ?`,
      [
        input.name !== undefined ? input.name.trim() : existing.name,
        input.siret !== undefined ? input.siret?.trim() || null : existing.siret,
        input.contactName !== undefined ? input.contactName?.trim() || null : existing.contact_name,
        input.contactEmail !== undefined ? input.contactEmail?.trim() || null : existing.contact_email,
        input.notes !== undefined ? input.notes?.trim() || null : existing.notes,
        input.isActive !== undefined ? (input.isActive ? 1 : 0) : existing.is_active,
        now,
        id,
      ],
    );

    const list = await this.listCompanies(existing.data_origin);
    return list.find((c) => c.id === id) ?? null;
  }

  // ---------------------------------------------------------------------------
  // Boîtes mail
  // ---------------------------------------------------------------------------
  async listMailboxes(origin: DataOrigin, companyId?: string): Promise<Mailbox[]> {
    const params: SqlParam[] = [origin];
    let where = 'WHERE m.data_origin = ?';
    if (companyId) {
      where += ' AND m.company_id = ?';
      params.push(companyId);
    }

    const rows = await this.db.all<{
      id: string;
      company_id: string;
      company_name: string;
      email: string;
      display_name: string | null;
      detection_status: 'pending' | 'detected' | 'missing';
      monitoring_enabled: number;
      last_sync_at: string | null;
      last_agent_id: string | null;
      last_agent_name: string | null;
      data_origin: DataOrigin;
      created_at: string;
      updated_at: string;
      total_messages: number;
      detected_folder_count: number;
      monitored_folder_count: number;
    }>(
      `SELECT
        m.*,
        c.name AS company_name,
        a.display_name AS last_agent_name,
        COALESCE((SELECT SUM(f.current_message_count) FROM folders f WHERE f.mailbox_id = m.id AND f.is_monitored = 1), 0) AS total_messages,
        (SELECT COUNT(*) FROM folders f WHERE f.mailbox_id = m.id) AS detected_folder_count,
        (SELECT COUNT(*) FROM folders f WHERE f.mailbox_id = m.id AND f.is_monitored = 1) AS monitored_folder_count
      FROM mailboxes m
      JOIN companies c ON c.id = m.company_id
      LEFT JOIN agents a ON a.id = m.last_agent_id
      ${where}
      ORDER BY c.name ASC, m.email ASC`,
      params,
    );

    return rows.map((r) => ({
      id: r.id,
      companyId: r.company_id,
      companyName: r.company_name,
      email: r.email,
      displayName: r.display_name,
      detectionStatus: r.detection_status,
      monitoringEnabled: Boolean(r.monitoring_enabled),
      lastSyncAt: r.last_sync_at,
      lastAgentId: r.last_agent_id,
      lastAgentName: r.last_agent_name,
      totalMessages: Number(r.total_messages),
      detectedFolderCount: Number(r.detected_folder_count),
      monitoredFolderCount: Number(r.monitored_folder_count),
      isStale: Boolean(r.monitoring_enabled) && this.isTimestampStale(r.last_sync_at),
      dataOrigin: r.data_origin,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  async createMailbox(
    origin: DataOrigin,
    input: { companyId: string; email: string; displayName?: string | null; monitoringEnabled?: boolean },
  ): Promise<Mailbox> {
    const company = await this.db.get<{ id: string; data_origin: DataOrigin }>(
      'SELECT id, data_origin FROM companies WHERE id = ?',
      [input.companyId],
    );
    if (!company) {
      throw new Error('Entreprise introuvable');
    }
    const email = input.email.trim().toLowerCase();
    const existing = await this.db.get<{ id: string }>(
      'SELECT id FROM mailboxes WHERE LOWER(email) = LOWER(?) AND data_origin = ?',
      [email, company.data_origin],
    );
    if (existing) {
      throw new Error('Cette adresse e-mail est déjà associée à une entreprise.');
    }

    const id = generateId('mb');
    const now = new Date().toISOString();
    await this.db.run(
      `INSERT INTO mailboxes (
        id, company_id, email, display_name, detection_status, monitoring_enabled,
        last_sync_at, last_agent_id, data_origin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?, ?)`,
      [
        id,
        company.id,
        email,
        input.displayName?.trim() || null,
        input.monitoringEnabled === false ? 0 : 1,
        company.data_origin,
        now,
        now,
      ],
    );
    const list = await this.listMailboxes(company.data_origin);
    const created = list.find((m) => m.id === id);
    if (!created) throw new Error('Boîte introuvable après création');
    return created;
  }

  async updateMailbox(
    id: string,
    input: { companyId?: string; displayName?: string | null; monitoringEnabled?: boolean },
  ): Promise<Mailbox | null> {
    const existing = await this.db.get<{
      id: string;
      company_id: string;
      display_name: string | null;
      monitoring_enabled: number;
      data_origin: DataOrigin;
    }>('SELECT id, company_id, display_name, monitoring_enabled, data_origin FROM mailboxes WHERE id = ?', [id]);
    if (!existing) return null;

    if (input.companyId && input.companyId !== existing.company_id) {
      const targetCompany = await this.db.get<{ id: string; data_origin: DataOrigin }>(
        'SELECT id, data_origin FROM companies WHERE id = ?',
        [input.companyId],
      );
      if (!targetCompany) throw new Error('Entreprise cible introuvable');
      if (targetCompany.data_origin !== existing.data_origin) {
        throw new Error('Impossible d’associer une boîte mail à une entreprise d’une autre origine (réel / démo).');
      }
    }

    const now = new Date().toISOString();
    await this.db.run(
      `UPDATE mailboxes SET company_id = ?, display_name = ?, monitoring_enabled = ?, updated_at = ? WHERE id = ?`,
      [
        input.companyId ?? existing.company_id,
        input.displayName !== undefined ? input.displayName?.trim() || null : existing.display_name,
        input.monitoringEnabled !== undefined ? (input.monitoringEnabled ? 1 : 0) : existing.monitoring_enabled,
        now,
        id,
      ],
    );

    const list = await this.listMailboxes(existing.data_origin);
    return list.find((m) => m.id === id) ?? null;
  }

  async deleteMailbox(id: string): Promise<boolean> {
    const res = await this.db.run('DELETE FROM mailboxes WHERE id = ?', [id]);
    return res.changes > 0;
  }

  // ---------------------------------------------------------------------------
  // Dossiers surveillés
  // ---------------------------------------------------------------------------
  async listFolders(origin: DataOrigin, mailboxId?: string): Promise<MailFolder[]> {
    const params: SqlParam[] = [origin];
    let where = 'WHERE f.data_origin = ?';
    if (mailboxId) {
      where += ' AND f.mailbox_id = ?';
      params.push(mailboxId);
    }

    const rows = await this.db.all<{
      id: string;
      mailbox_id: string;
      mailbox_email: string;
      company_id: string;
      company_name: string;
      parent_folder_id: string | null;
      external_folder_id: string | null;
      name: string;
      full_path: string;
      depth: number;
      is_technical: number;
      is_archive: number;
      is_monitored: number;
      current_message_count: number;
      last_counted_at: string | null;
      data_origin: DataOrigin;
    }>(
      `SELECT
        f.*,
        m.email AS mailbox_email,
        m.company_id AS company_id,
        c.name AS company_name
      FROM folders f
      JOIN mailboxes m ON m.id = f.mailbox_id
      JOIN companies c ON c.id = m.company_id
      ${where}
      ORDER BY m.email ASC, f.full_path ASC`,
      params,
    );

    return rows.map((r) => ({
      id: r.id,
      mailboxId: r.mailbox_id,
      mailboxEmail: r.mailbox_email,
      companyId: r.company_id,
      companyName: r.company_name,
      parentFolderId: r.parent_folder_id,
      externalFolderId: r.external_folder_id,
      name: r.name,
      fullPath: r.full_path,
      depth: Number(r.depth),
      isTechnical: Boolean(r.is_technical),
      isArchive: Boolean(r.is_archive),
      isMonitored: Boolean(r.is_monitored),
      currentMessageCount: Number(r.current_message_count),
      lastCountedAt: r.last_counted_at,
      dataOrigin: r.data_origin,
    }));
  }

  async setFolderMonitored(folderId: string, isMonitored: boolean): Promise<MailFolder | null> {
    const existing = await this.db.get<{ id: string; data_origin: DataOrigin }>(
      'SELECT id, data_origin FROM folders WHERE id = ?',
      [folderId],
    );
    if (!existing) return null;
    await this.db.run(`UPDATE folders SET is_monitored = ?, updated_at = ? WHERE id = ?`, [
      isMonitored ? 1 : 0,
      new Date().toISOString(),
      folderId,
    ]);
    const list = await this.listFolders(existing.data_origin);
    return list.find((f) => f.id === folderId) ?? null;
  }

  async bulkSetFoldersMonitored(folderIds: string[], isMonitored: boolean): Promise<number> {
    if (folderIds.length === 0) return 0;
    const now = new Date().toISOString();
    let updated = 0;
    const statements = folderIds.map((id) => ({
      sql: 'UPDATE folders SET is_monitored = ?, updated_at = ? WHERE id = ?',
      params: [isMonitored ? 1 : 0, now, id] as const,
    }));
    if (this.db.batch) {
      const results = await this.db.batch(statements);
      return results.reduce((sum, result) => sum + result.changes, 0);
    }
    await this.db.transaction(async () => {
      for (const statement of statements) {
        const result = await this.db.run(statement.sql, statement.params);
        updated += result.changes;
      }
    });
    return updated;
  }

  // ---------------------------------------------------------------------------
  // Agents Windows
  // ---------------------------------------------------------------------------
  async requestManualSync(agentId: string): Promise<{ id: string; status: string; requestedAt: string }> {
    const agent = await this.db.get<{ id: string; status: string; last_seen_at: string | null; data_origin: DataOrigin }>(
      'SELECT id, status, last_seen_at, data_origin FROM agents WHERE id = ?',
      [agentId],
    );
    if (!agent || agent.data_origin !== 'real') throw new Error('Agent réel introuvable.');
    const state = this.computeAgentState(agent.status, agent.last_seen_at);
    if (state.computedStatus !== 'online') throw new Error('Le poste TLMT est hors ligne. La synchronisation ne peut pas être déclenchée.');
    const active = await this.db.get<{ id: string; status: string; requested_at: string }>(
      "SELECT id, status, requested_at FROM agent_commands WHERE agent_id = ? AND command_type = 'manual_sync' AND status IN ('pending', 'running') ORDER BY requested_at DESC LIMIT 1",
      [agentId],
    );
    if (active) return { id: active.id, status: active.status, requestedAt: active.requested_at };
    const id = generateId('cmd');
    const requestedAt = new Date().toISOString();
    await this.db.run(
      "INSERT INTO agent_commands (id, agent_id, command_type, status, requested_at, updated_at) VALUES (?, ?, 'manual_sync', 'pending', ?, ?)",
      [id, agentId, requestedAt, requestedAt],
    );
    return { id, status: 'pending', requestedAt };
  }

  async getManualSyncStatus(agentId: string): Promise<{
    id: string;
    status: string;
    requestedAt: string;
    startedAt: string | null;
    completedAt: string | null;
    message: string | null;
  } | null> {
    return this.db.get(
      "SELECT id, status, requested_at AS requestedAt, started_at AS startedAt, completed_at AS completedAt, result_message AS message FROM agent_commands WHERE agent_id = ? AND command_type = 'manual_sync' ORDER BY requested_at DESC LIMIT 1",
      [agentId],
    );
  }

  async claimManualSync(agentId: string): Promise<{ id: string } | null> {
    const pending = await this.db.get<{ id: string }>(
      "SELECT id FROM agent_commands WHERE agent_id = ? AND command_type = 'manual_sync' AND status = 'pending' ORDER BY requested_at ASC LIMIT 1",
      [agentId],
    );
    if (!pending) return null;
    const now = new Date().toISOString();
    const result = await this.db.run(
      "UPDATE agent_commands SET status = 'running', started_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
      [now, now, pending.id],
    );
    return result.changes === 1 ? pending : null;
  }

  async completeManualSync(agentId: string, commandId: string, success: boolean, message: string): Promise<boolean> {
    const now = new Date().toISOString();
    const result = await this.db.run(
      "UPDATE agent_commands SET status = ?, completed_at = ?, updated_at = ?, result_message = ? WHERE id = ? AND agent_id = ? AND status = 'running'",
      [success ? 'completed' : 'failed', now, now, message.slice(0, 500), commandId, agentId],
    );
    return result.changes === 1;
  }

  async listAgents(origin: DataOrigin): Promise<AgentRecord[]> {
    const rows = await this.db.all<{
      id: string;
      installation_id: string;
      hostname: string;
      display_name: string;
      windows_user: string | null;
      outlook_version: string | null;
      agent_version: string | null;
      status: AgentStatus;
      last_seen_at: string | null;
      last_sync_at: string | null;
      detected_mailbox_count: number;
      total_sync_count: number;
      data_origin: DataOrigin;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT
        id, installation_id, hostname, display_name, windows_user, outlook_version, agent_version,
        status, last_seen_at, last_sync_at, detected_mailbox_count, total_sync_count,
        data_origin, created_at, updated_at
      FROM agents
      WHERE data_origin = ?
      ORDER BY created_at DESC`,
      [origin],
    );

    return rows.map((r) => {
      const state = this.computeAgentState(r.status, r.last_seen_at);
      return {
        id: r.id,
        installationId: r.installation_id,
        hostname: r.hostname,
        displayName: r.display_name,
        windowsUser: r.windows_user,
        outlookVersion: r.outlook_version,
        agentVersion: r.agent_version,
        status: r.status,
        computedStatus: state.computedStatus,
        isStale: state.isStale,
        lastSeenAt: r.last_seen_at,
        lastSyncAt: r.last_sync_at,
        detectedMailboxCount: Number(r.detected_mailbox_count),
        totalSyncCount: Number(r.total_sync_count),
        dataOrigin: r.data_origin,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      };
    });
  }

  async registerAgent(
    input: {
      installationId?: string;
      hostname: string;
      displayName?: string;
      windowsUser?: string | null;
      outlookVersion?: string | null;
      agentVersion?: string | null;
    },
    options: { allowOverwrite?: boolean } = {},
  ): Promise<{ agent: AgentRecord; token: string }> {
    const installationId = input.installationId?.trim() || generateId('inst');
    const existing = await this.db.get<{ id: string; status: AgentStatus }>(
      'SELECT id, status FROM agents WHERE installation_id = ?',
      [installationId],
    );
    if (existing && !options.allowOverwrite) {
      const err = new Error(
        'Cet identifiant d’installation est déjà enregistré. Régénérez le jeton depuis l’interface administrateur ou fournissez la clé d’enrôlement.',
      ) as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }

    const token = generateSecretToken('tlm_ag');
    const tokenHash = sha256Hex(token);
    const now = new Date().toISOString();
    const hostname = input.hostname.trim();
    const displayName = input.displayName?.trim() || hostname;

    let agentId: string;
    if (existing) {
      agentId = existing.id;
      await this.db.run(
        `UPDATE agents
         SET hostname = ?, display_name = ?, windows_user = ?, outlook_version = ?, agent_version = ?,
             token_hash = ?, status = 'online', last_seen_at = ?, updated_at = ?
         WHERE id = ?`,
        [
          hostname,
          displayName,
          input.windowsUser?.trim() || null,
          input.outlookVersion?.trim() || null,
          input.agentVersion?.trim() || null,
          tokenHash,
          now,
          now,
          agentId,
        ],
      );
    } else {
      agentId = generateId('ag');
      await this.db.run(
        `INSERT INTO agents (
          id, installation_id, hostname, display_name, windows_user, outlook_version, agent_version,
          token_hash, status, last_seen_at, last_sync_at, detected_mailbox_count, total_sync_count,
          data_origin, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, NULL, 0, 0, 'real', ?, ?)`,
        [
          agentId,
          installationId,
          hostname,
          displayName,
          input.windowsUser?.trim() || null,
          input.outlookVersion?.trim() || null,
          input.agentVersion?.trim() || null,
          tokenHash,
          now,
          now,
          now,
        ],
      );
    }

    const agents = await this.listAgents('real');
    const found = agents.find((a) => a.id === agentId);
    if (!found) throw new Error('Agent introuvable après enregistrement');
    return { agent: found, token };
  }

  async rotateAgentToken(agentId: string): Promise<{ token: string } | null> {
    const existing = await this.db.get<{ id: string }>('SELECT id FROM agents WHERE id = ?', [agentId]);
    if (!existing) return null;
    const token = generateSecretToken('tlm_ag');
    await this.db.run(
      `UPDATE agents SET token_hash = ?, status = 'online', updated_at = ? WHERE id = ?`,
      [sha256Hex(token), new Date().toISOString(), agentId],
    );
    return { token };
  }

  async revokeAgent(agentId: string): Promise<boolean> {
    const res = await this.db.run(
      `UPDATE agents SET status = 'revoked', updated_at = ? WHERE id = ?`,
      [new Date().toISOString(), agentId],
    );
    return res.changes > 0;
  }

  async authenticateAgent(token: string, installationIdHeader?: string | null): Promise<{
    id: string;
    installationId: string;
    displayName: string;
    dataOrigin: DataOrigin;
  } | null> {
    const tokenHash = sha256Hex(token);
    const row = await this.db.get<{
      id: string;
      installation_id: string;
      display_name: string;
      token_hash: string;
      status: string;
      data_origin: DataOrigin;
    }>(
      `SELECT id, installation_id, display_name, token_hash, status, data_origin
       FROM agents WHERE token_hash = ?`,
      [tokenHash],
    );
    if (!row || row.status === 'revoked') return null;
    if (!constantTimeEqualHex(row.token_hash, tokenHash)) return null;
    if (installationIdHeader && installationIdHeader.trim() !== row.installation_id) {
      return null;
    }

    await this.db.run(
      `UPDATE agents SET last_seen_at = ?, status = 'online', updated_at = ? WHERE id = ?`,
      [new Date().toISOString(), new Date().toISOString(), row.id],
    );
    return {
      id: row.id,
      installationId: row.installation_id,
      displayName: row.display_name,
      dataOrigin: row.data_origin,
    };
  }

  async getAgentConfig(origin: DataOrigin): Promise<{
    serverTime: string;
    mailboxes: Array<{
      email: string;
      companyName: string;
      monitoringEnabled: boolean;
      monitoredFolders: string[];
      excludedFolders: string[];
    }>;
  }> {
    const mailboxes = await this.listMailboxes(origin);
    const folders = await this.listFolders(origin);

    return {
      serverTime: new Date().toISOString(),
      mailboxes: mailboxes.map((mb) => {
        const mbFolders = folders.filter((f) => f.mailboxId === mb.id);
        return {
          email: mb.email,
          companyName: mb.companyName,
          monitoringEnabled: mb.monitoringEnabled,
          monitoredFolders: mbFolders.filter((f) => f.isMonitored).map((f) => f.fullPath),
          excludedFolders: mbFolders.filter((f) => !f.isMonitored).map((f) => f.fullPath),
        };
      }),
    };
  }

  private async upsertFolderTree(
    mailboxId: string,
    origin: DataOrigin,
    folders: DiscoveryFolderInput[],
    timestamp: string,
  ): Promise<Map<string, { id: string; fullPath: string; isMonitored: boolean }>> {
    const sorted = [...folders]
      .map((f) => ({
        ...f,
        normalizedPath: normalizeFolderPath(f.fullPath),
      }))
      .filter((f) => f.normalizedPath.length > 0)
      .sort((a, b) => a.normalizedPath.split('/').length - b.normalizedPath.split('/').length);

    const existingRows = await this.db.all<{
      id: string;
      full_path: string;
      is_monitored: number;
    }>('SELECT id, full_path, is_monitored FROM folders WHERE mailbox_id = ?', [mailboxId]);

    const cache = new Map<string, { id: string; fullPath: string; isMonitored: boolean }>();
    for (const row of existingRows) {
      cache.set(row.full_path, {
        id: row.id,
        fullPath: row.full_path,
        isMonitored: Boolean(row.is_monitored),
      });
    }

    for (const item of sorted) {
      const segments = item.normalizedPath.split('/');
      // Garantir que les dossiers parents existent aussi
      for (let i = 1; i <= segments.length; i += 1) {
        const partialPath = segments.slice(0, i).join('/');
        const segName = segments[i - 1];
        const parentPath = i > 1 ? segments.slice(0, i - 1).join('/') : null;
        const parentEntry = parentPath ? cache.get(parentPath) : undefined;
        const isLeaf = i === segments.length;

        const existing = cache.get(partialPath);
        if (existing) {
          if (isLeaf && item.currentMessageCount !== undefined) {
            await this.db.run(
              `UPDATE folders
               SET current_message_count = ?, last_counted_at = ?, external_folder_id = COALESCE(?, external_folder_id), updated_at = ?
               WHERE id = ?`,
              [
                Math.max(0, Math.round(item.currentMessageCount)),
                timestamp,
                item.externalFolderId ?? null,
                timestamp,
                existing.id,
              ],
            );
          }
          continue;
        }

        const cls = classifyFolder(partialPath, segName);
        const id = generateId('fld');
        await this.db.run(
          `INSERT INTO folders (
            id, mailbox_id, parent_folder_id, external_folder_id, name, full_path, depth,
            is_technical, is_archive, is_monitored, current_message_count, last_counted_at,
            data_origin, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            mailboxId,
            parentEntry?.id ?? null,
            isLeaf ? item.externalFolderId ?? null : null,
            isLeaf && item.name ? item.name.trim() : segName,
            partialPath,
            i - 1,
            cls.isTechnical ? 1 : 0,
            cls.isArchive ? 1 : 0,
            cls.defaultMonitored ? 1 : 0,
            isLeaf && item.currentMessageCount !== undefined
              ? Math.max(0, Math.round(item.currentMessageCount))
              : 0,
            isLeaf && item.currentMessageCount !== undefined ? timestamp : null,
            origin,
            timestamp,
            timestamp,
          ],
        );
        cache.set(partialPath, {
          id,
          fullPath: partialPath,
          isMonitored: cls.defaultMonitored,
        });
      }
    }

    return cache;
  }

  async processDiscovery(
    agent: { id: string; displayName: string; dataOrigin: DataOrigin },
    mailboxesInput: Array<{
      email: string;
      folders: DiscoveryFolderInput[];
    }>,
  ): Promise<{
    detectedMailboxes: string[];
    unmatchedMailboxes: string[];
    foldersProcessed: number;
  }> {
    const now = new Date().toISOString();
    const detectedMailboxes: string[] = [];
    const unmatchedMailboxes: string[] = [];
    let foldersProcessed = 0;

    await this.db.transaction(async () => {
      for (const item of mailboxesInput) {
        const email = item.email.trim().toLowerCase();
        const mb = await this.db.get<{ id: string; company_id: string }>(
          'SELECT id, company_id FROM mailboxes WHERE LOWER(email) = LOWER(?) AND data_origin = ?',
          [email, agent.dataOrigin],
        );
        if (!mb) {
          unmatchedMailboxes.push(email);
          continue;
        }
        detectedMailboxes.push(email);
        await this.db.run(
          `UPDATE mailboxes SET detection_status = 'detected', last_agent_id = ?, updated_at = ? WHERE id = ?`,
          [agent.id, now, mb.id],
        );
        await this.upsertFolderTree(mb.id, agent.dataOrigin, item.folders, now);
        foldersProcessed += item.folders.length;
      }

      await this.db.run(
        `UPDATE agents SET detected_mailbox_count = ?, last_seen_at = ?, updated_at = ? WHERE id = ?`,
        [mailboxesInput.length, now, now, agent.id],
      );
    });

    return { detectedMailboxes, unmatchedMailboxes, foldersProcessed };
  }

  async processSync(
    agent: { id: string; displayName: string; dataOrigin: DataOrigin },
    payload: SyncPayloadInput,
  ): Promise<{
    duplicate: boolean;
    matched: boolean;
    mailboxEmail: string;
    newMessagesCount: number;
    movedMessagesCount: number;
    foldersUpdatedCount: number;
    syncRunId: string | null;
  }> {
    const email = payload.mailboxEmail.trim().toLowerCase();
    const syncedAt = payload.syncedAt && !Number.isNaN(Date.parse(payload.syncedAt))
      ? new Date(payload.syncedAt).toISOString()
      : new Date().toISOString();

    const idempotencyKey =
      payload.idempotencyKey?.trim() ||
      sha256Hex(`${email}|${syncedAt}|${payload.folders?.length ?? 0}|${payload.newMessages?.length ?? 0}|${payload.movedMessages?.length ?? 0}`).slice(0, 32);

    // Vérification d'idempotence (tolérance aux renvois réseau)
    const existingRun = await this.db.get<{
      id: string;
      new_messages_count: number;
      moved_messages_count: number;
      folders_updated_count: number;
    }>('SELECT id, new_messages_count, moved_messages_count, folders_updated_count FROM sync_runs WHERE agent_id = ? AND idempotency_key = ?', [
      agent.id,
      idempotencyKey,
    ]);

    if (existingRun) {
      return {
        duplicate: true,
        matched: true,
        mailboxEmail: email,
        newMessagesCount: Number(existingRun.new_messages_count),
        movedMessagesCount: Number(existingRun.moved_messages_count),
        foldersUpdatedCount: Number(existingRun.folders_updated_count),
        syncRunId: existingRun.id,
      };
    }

    const mailbox = await this.db.get<{ id: string; company_id: string; email: string }>(
      'SELECT id, company_id, email FROM mailboxes WHERE LOWER(email) = LOWER(?) AND data_origin = ?',
      [email, agent.dataOrigin],
    );

    if (!mailbox) {
      return {
        duplicate: false,
        matched: false,
        mailboxEmail: email,
        newMessagesCount: 0,
        movedMessagesCount: 0,
        foldersUpdatedCount: 0,
        syncRunId: null,
      };
    }

    let newMessagesCount = 0;
    let movedMessagesCount = 0;
    let foldersUpdatedCount = 0;
    const syncRunId = generateId('run');

    await this.db.transaction(async () => {
      // 1. Mise à jour de l'arborescence et des compteurs de dossiers
      const folderCache = await this.upsertFolderTree(
        mailbox.id,
        agent.dataOrigin,
        (payload.folders ?? []).map((f) => ({
          fullPath: f.fullPath,
          externalFolderId: f.externalFolderId,
          name: f.name,
          currentMessageCount: f.messageCount,
        })),
        syncedAt,
      );
      foldersUpdatedCount = payload.folders?.length ?? 0;

      // Snapshot des stocks Outlook à chaque synchronisation. Le premier snapshot
      // de la journée sert de point de départ stable pour les indicateurs par dossier.
      const snapshotFolders = await this.db.all<{
        id: string;
        current_message_count: number;
      }>(
        'SELECT id, current_message_count FROM folders WHERE mailbox_id = ? AND is_monitored = 1',
        [mailbox.id],
      );
      for (const folder of snapshotFolders) {
        await this.db.run(
          `INSERT INTO folder_count_snapshots (id, mailbox_id, folder_id, message_count, captured_at, data_origin)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [generateId('fcs'), mailbox.id, folder.id, Number(folder.current_message_count ?? 0), syncedAt, agent.dataOrigin],
        );
      }
      // Les relevés plus anciens ne servent plus au calcul quotidien ; conserver une semaine.
      const snapshotRetentionCutoff = new Date(Date.parse(syncedAt) - 7 * 86_400_000).toISOString();
      await this.db.run(
        'DELETE FROM folder_count_snapshots WHERE mailbox_id = ? AND captured_at < ?',
        [mailbox.id, snapshotRetentionCutoff],
      );

      const ensureFolder = async (rawPath: string) => {
        const normalized = normalizeFolderPath(rawPath);
        const existing = folderCache.get(normalized);
        if (existing) return existing;
        const refreshed = await this.upsertFolderTree(
          mailbox.id,
          agent.dataOrigin,
          [{ fullPath: normalized }],
          syncedAt,
        );
        for (const [k, v] of refreshed) folderCache.set(k, v);
        return folderCache.get(normalized) ?? null;
      };

      const findMessageMatch = async (msg: {
        internetMessageId?: string | null;
        entryId?: string | null;
        fingerprint?: string | null;
        receivedAt?: string | null;
        senderEmail?: string | null;
        subject?: string | null;
      }): Promise<{ id: string; currentFolderId: string; isPresent: boolean; method: ReconciliationMethod } | null> => {
        if (msg.internetMessageId?.trim()) {
          const byInet = await this.db.get<{ id: string; current_folder_id: string; is_present: number }>(
            `SELECT id, current_folder_id, is_present FROM tracked_messages
             WHERE mailbox_id = ? AND internet_message_id = ? LIMIT 1`,
            [mailbox.id, msg.internetMessageId.trim()],
          );
          if (byInet) {
            return { id: byInet.id, currentFolderId: byInet.current_folder_id, isPresent: byInet.is_present === 1, method: 'internet_message_id' };
          }
        }
        if (msg.entryId?.trim()) {
          const byEntry = await this.db.get<{ id: string; current_folder_id: string; is_present: number }>(
            `SELECT id, current_folder_id, is_present FROM tracked_messages
             WHERE mailbox_id = ? AND entry_id = ? LIMIT 1`,
            [mailbox.id, msg.entryId.trim()],
          );
          if (byEntry) {
            return { id: byEntry.id, currentFolderId: byEntry.current_folder_id, isPresent: byEntry.is_present === 1, method: 'entry_id' };
          }
        }
        // Rapprochement prudent par empreinte uniquement si correspondance unique et date valide identique
        if (msg.fingerprint?.trim() && msg.receivedAt?.trim()) {
          const parsedReceived = Date.parse(msg.receivedAt);
          if (!Number.isNaN(parsedReceived)) {
            const candidates = await this.db.all<{ id: string; current_folder_id: string; is_present: number }>(
              `SELECT id, current_folder_id, is_present FROM tracked_messages
               WHERE mailbox_id = ? AND fingerprint = ? AND received_at = ?`,
              [mailbox.id, msg.fingerprint.trim(), new Date(parsedReceived).toISOString()],
            );
            if (candidates.length === 1) {
              return {
                id: candidates[0].id,
                currentFolderId: candidates[0].current_folder_id,
                isPresent: candidates[0].is_present === 1,
                method: 'fingerprint',
              };
            }
          }
        }
        return null;
      };

      const recordMove = async (
        messageId: string,
        fromFolderId: string | null,
        fromFolderPath: string | null,
        toFolder: { id: string; fullPath: string; isMonitored: boolean },
        movedAt: string,
        method: ReconciliationMethod,
        inetId: string | null,
        entryId: string | null,
        senderEmail: string | null,
        subject: string | null,
      ) => {
        if (fromFolderId && fromFolderId === toFolder.id) return false;

        // Protection anti-doublon stricte même en cas de renvoi avec une nouvelle clé d'idempotence
        const duplicateStep = await this.db.get<{ id: string }>(
          `SELECT id FROM message_movements
           WHERE message_id = ? AND to_folder_id = ? AND moved_at = ? LIMIT 1`,
          [messageId, toFolder.id, movedAt],
        );
        if (duplicateStep) return false;

        const currentRow = await this.db.get<{ current_folder_id: string }>(
          'SELECT current_folder_id FROM tracked_messages WHERE id = ?',
          [messageId],
        );
        const alreadyInTarget = currentRow?.current_folder_id === toFolder.id;

        if (!alreadyInTarget) {
          await this.db.run(
            `UPDATE tracked_messages
             SET current_folder_id = ?, last_moved_at = ?, last_seen_at = ?, entry_id = COALESCE(?, entry_id),
                 sender_email = COALESCE(?, sender_email), subject = COALESCE(?, subject), is_present = 1
             WHERE id = ?`,
            [toFolder.id, movedAt, syncedAt, entryId, senderEmail, subject, messageId],
          );
        } else {
          await this.db.run(
            `UPDATE tracked_messages SET sender_email = COALESCE(?, sender_email), subject = COALESCE(?, subject), is_present = 1 WHERE id = ?`,
            [senderEmail, subject, messageId],
          );
          // Si le message a été créé directement dans le dossier cible juste avant (cas d'un explicit_move initial),
          // on autorise l'enregistrement du mouvement initial uniquement s'il n'a encore aucun mouvement enregistré.
          const anyMove = await this.db.get<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM message_movements WHERE message_id = ?',
            [messageId],
          );
          if (Number(anyMove?.cnt ?? 0) > 0) {
            return false;
          }
        }

        await this.db.run(
          `INSERT INTO message_movements (
            id, message_id, from_folder_id, from_folder_path, to_folder_id, to_folder_path,
            moved_at, reconciliation_method, data_origin
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            generateId('mov'),
            messageId,
            fromFolderId,
            fromFolderPath,
            toFolder.id,
            toFolder.fullPath,
            movedAt,
            method,
            agent.dataOrigin,
          ],
        );
        if (toFolder.isMonitored) {
          await this.db.run(
            `INSERT INTO events (
              id, event_type, company_id, mailbox_id, agent_id, message_id, internet_message_id,
              from_folder_path, to_folder_path, reconciliation_method, summary, occurred_at, data_origin
            ) VALUES (?, 'message_moved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              generateId('evt'),
              mailbox.company_id,
              mailbox.id,
              agent.id,
              messageId,
              inetId,
              fromFolderPath,
              toFolder.fullPath,
              method,
              fromFolderPath
                ? `Déplacé de « ${fromFolderPath} » vers « ${toFolder.fullPath} »`
                : `Déplacé vers « ${toFolder.fullPath} »`,
              movedAt,
              agent.dataOrigin,
            ],
          );
          movedMessagesCount += 1;
        }
        return true;
      };

      // 2. Déplacements explicites transmis par l'agent Windows
      for (const mv of payload.movedMessages ?? []) {
        const fromFolder = await ensureFolder(mv.fromFolderPath);
        const toFolder = await ensureFolder(mv.toFolderPath);
        if (!toFolder || !fromFolder || fromFolder.id === toFolder.id) continue;

        const movedAt = mv.movedAt && !Number.isNaN(Date.parse(mv.movedAt))
          ? new Date(mv.movedAt).toISOString()
          : syncedAt;
        const match = await findMessageMatch(mv);

        if (match) {
          await recordMove(
            match.id,
            fromFolder.id,
            fromFolder.fullPath,
            toFolder,
            movedAt,
            'explicit_move',
            mv.internetMessageId?.trim() || null,
            mv.entryId?.trim() || null,
            mv.senderEmail?.trim() || null,
            mv.subject?.trim() || null,
          );
        } else {
          // Crée le message et enregistre le déplacement explicitement confirmé par Outlook
          const msgId = generateId('msg');
          const receivedIso = mv.receivedAt && !Number.isNaN(Date.parse(mv.receivedAt))
            ? new Date(mv.receivedAt).toISOString()
            : null;
          await this.db.run(
            `INSERT INTO tracked_messages (
              id, mailbox_id, internet_message_id, entry_id, fingerprint, current_folder_id,
              received_at, sender_email, subject, first_seen_at, last_moved_at, last_seen_at, is_present, data_origin
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            [
              msgId,
              mailbox.id,
              mv.internetMessageId?.trim() || null,
              mv.entryId?.trim() || null,
              mv.fingerprint?.trim() || null,
              toFolder.id,
              receivedIso,
              mv.senderEmail?.trim() || null,
              mv.subject?.trim() || null,
              movedAt,
              movedAt,
              syncedAt,
              agent.dataOrigin,
            ],
          );
          await recordMove(
            msgId,
            fromFolder.id,
            fromFolder.fullPath,
            toFolder,
            movedAt,
            'explicit_move',
            mv.internetMessageId?.trim() || null,
            mv.entryId?.trim() || null,
            mv.senderEmail?.trim() || null,
            mv.subject?.trim() || null,
          );
        }
      }

      // 3. Nouveaux messages / messages présents (avec rapprochement conservateur pour éviter les doublons)
      const incoming = [
        ...(payload.newMessages ?? []).map((msg) => ({ msg, isPresentOnly: false })),
        ...(payload.presentMessages ?? []).map((msg) => ({ msg, isPresentOnly: true })),
      ];
      for (const { msg, isPresentOnly } of incoming) {
        const targetFolder = await ensureFolder(msg.folderPath);
        if (!targetFolder) continue;

        const match = await findMessageMatch(msg);
        if (match) {
          // Après une absence confirmée, l'ancien dossier n'est plus une source
          // fiable. On restaure uniquement la position observée, sans mouvement
          // fictif depuis le dernier dossier connu.
          if (!match.isPresent) {
            await this.db.run(
              `UPDATE tracked_messages
               SET current_folder_id = ?, last_seen_at = ?, entry_id = COALESCE(?, entry_id),
                   received_at = COALESCE(?, received_at), sender_email = COALESCE(?, sender_email),
                   subject = COALESCE(?, subject), is_present = 1
               WHERE id = ?`,
              [
                targetFolder.id,
                syncedAt,
                msg.entryId?.trim() || null,
                msg.receivedAt && !Number.isNaN(Date.parse(msg.receivedAt)) ? new Date(msg.receivedAt).toISOString() : null,
                msg.senderEmail?.trim() || null,
                msg.subject?.trim() || null,
                match.id,
              ],
            );
            continue;
          }
          if (match.currentFolderId !== targetFolder.id) {
            const oldFolder = await this.db.get<{ full_path: string }>('SELECT full_path FROM folders WHERE id = ?', [
              match.currentFolderId,
            ]);
            await recordMove(
              match.id,
              match.currentFolderId,
              oldFolder?.full_path ?? null,
              targetFolder,
              syncedAt,
              match.method,
              msg.internetMessageId?.trim() || null,
              msg.entryId?.trim() || null,
              msg.senderEmail?.trim() || null,
              msg.subject?.trim() || null,
            );
          } else {
            await this.db.run(`UPDATE tracked_messages SET last_seen_at = ?, entry_id = COALESCE(?, entry_id), received_at = COALESCE(?, received_at), sender_email = COALESCE(?, sender_email), subject = COALESCE(?, subject), is_present = 1 WHERE id = ?`, [
              syncedAt,
              msg.entryId?.trim() || null,
              msg.receivedAt && !Number.isNaN(Date.parse(msg.receivedAt)) ? new Date(msg.receivedAt).toISOString() : null,
              msg.senderEmail?.trim() || null,
              msg.subject?.trim() || null,
              match.id,
            ]);
          }
          continue;
        }

        // Aucun rapprochement certain -> nouveau message (on n'invente jamais de déplacement)
        const msgId = generateId('msg');
        const receivedIso = msg.receivedAt && !Number.isNaN(Date.parse(msg.receivedAt))
          ? new Date(msg.receivedAt).toISOString()
          : null;
        await this.db.run(
          `INSERT INTO tracked_messages (
            id, mailbox_id, internet_message_id, entry_id, fingerprint, current_folder_id,
            received_at, sender_email, subject, first_seen_at, last_moved_at, last_seen_at, is_present, data_origin
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1, ?)`,
          [
            msgId,
            mailbox.id,
            msg.internetMessageId?.trim() || null,
            msg.entryId?.trim() || null,
            msg.fingerprint?.trim() || null,
            targetFolder.id,
            receivedIso,
            msg.senderEmail?.trim() || null,
            msg.subject?.trim() || null,
            syncedAt,
            syncedAt,
            agent.dataOrigin,
          ],
        );

        if (targetFolder.isMonitored) {
          const eventType: EventType = isPresentOnly ? 'message_detected' : 'new_message';
          const summary = isPresentOnly
            ? `Message déjà présent recensé dans « ${targetFolder.fullPath} » (${mailbox.email})`
            : `Nouveau message détecté dans « ${targetFolder.fullPath} » (${mailbox.email})`;
          await this.db.run(
            `INSERT INTO events (
              id, event_type, company_id, mailbox_id, agent_id, message_id, internet_message_id,
              from_folder_path, to_folder_path, reconciliation_method, summary, occurred_at, data_origin
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
            [
              generateId('evt'),
              eventType,
              mailbox.company_id,
              mailbox.id,
              agent.id,
              msgId,
              msg.internetMessageId?.trim() || null,
              targetFolder.fullPath,
              msg.internetMessageId ? 'internet_message_id' : msg.entryId ? 'entry_id' : null,
              summary,
              syncedAt,
              agent.dataOrigin,
            ],
          );
          if (!isPresentOnly) {
            newMessagesCount += 1;
          }
        }
      }

      // 4. Messages absents de tous les dossiers surveillés : position inconnue,
      // sans fabriquer de déplacement ni supprimer le parcours historique.
      for (const missing of payload.missingMessages ?? []) {
        const match = await findMessageMatch(missing);
        if (!match) continue;
        await this.db.run('UPDATE tracked_messages SET is_present = 0 WHERE id = ?', [match.id]);
      }

      // 5. Mise à jour des statuts boîte, agent, sync_run et journal
      await this.db.run(
        `UPDATE mailboxes
         SET detection_status = 'detected', last_sync_at = ?, last_agent_id = ?, updated_at = ?
         WHERE id = ?`,
        [syncedAt, agent.id, syncedAt, mailbox.id],
      );

      await this.db.run(
        `UPDATE agents
         SET last_sync_at = ?, last_seen_at = ?, status = 'online',
             total_sync_count = total_sync_count + 1, updated_at = ?
         WHERE id = ?`,
        [syncedAt, syncedAt, syncedAt, agent.id],
      );

      await this.db.run(
        `INSERT INTO sync_runs (
          id, agent_id, mailbox_id, mailbox_email, idempotency_key, synced_at,
          new_messages_count, moved_messages_count, folders_updated_count, status, data_origin
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?)`,
        [
          syncRunId,
          agent.id,
          mailbox.id,
          mailbox.email,
          idempotencyKey,
          syncedAt,
          newMessagesCount,
          movedMessagesCount,
          foldersUpdatedCount,
          agent.dataOrigin,
        ],
      );

      await this.db.run(
        `INSERT INTO events (
          id, event_type, company_id, mailbox_id, agent_id, message_id, internet_message_id,
          from_folder_path, to_folder_path, reconciliation_method, summary, occurred_at, data_origin
        ) VALUES (?, 'sync_completed', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)`,
        [
          generateId('evt'),
          mailbox.company_id,
          mailbox.id,
          agent.id,
          `Synchronisation effectuée pour ${mailbox.email} (${foldersUpdatedCount} dossiers, ${newMessagesCount} nouveaux, ${movedMessagesCount} déplacés)`,
          syncedAt,
          agent.dataOrigin,
        ],
      );
    });

    return {
      duplicate: false,
      matched: true,
      mailboxEmail: mailbox.email,
      newMessagesCount,
      movedMessagesCount,
      foldersUpdatedCount,
      syncRunId,
    };
  }

  async listSyncRuns(origin: DataOrigin, limit = 25): Promise<SyncRunRecord[]> {
    const rows = await this.db.all<{
      id: string;
      agent_id: string;
      agent_name: string;
      mailbox_email: string;
      idempotency_key: string;
      synced_at: string;
      new_messages_count: number;
      moved_messages_count: number;
      folders_updated_count: number;
      status: string;
      data_origin: DataOrigin;
    }>(
      `SELECT r.*, a.display_name AS agent_name
       FROM sync_runs r
       JOIN agents a ON a.id = r.agent_id
       WHERE r.data_origin = ?
       ORDER BY r.synced_at DESC
       LIMIT ?`,
      [origin, Math.min(Math.max(limit, 1), 200)],
    );
    return rows.map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      agentName: r.agent_name,
      mailboxEmail: r.mailbox_email,
      idempotencyKey: r.idempotency_key,
      syncedAt: r.synced_at,
      newMessagesCount: Number(r.new_messages_count),
      movedMessagesCount: Number(r.moved_messages_count),
      foldersUpdatedCount: Number(r.folders_updated_count),
      status: r.status,
      dataOrigin: r.data_origin,
    }));
  }

  // ---------------------------------------------------------------------------
  // Messages & Parcours
  // ---------------------------------------------------------------------------
  async listMessagesWithJourneys(
    origin: DataOrigin,
    filters: { companyId?: string; mailboxId?: string; folderId?: string; search?: string; periodDays?: number; dayStart?: string; limit?: number } = {},
  ): Promise<TrackedMessage[]> {
    const params: SqlParam[] = [origin];
    let where = 'WHERE tm.data_origin = ?';
    if (filters.companyId) {
      where += ' AND m.company_id = ?';
      params.push(filters.companyId);
    }
    if (filters.mailboxId) {
      where += ' AND tm.mailbox_id = ?';
      params.push(filters.mailboxId);
    }
    if (filters.folderId) {
      where += ' AND tm.current_folder_id = ?';
      params.push(filters.folderId);
    }
    if (filters.dayStart && Number.isFinite(Date.parse(filters.dayStart))) {
      const start = new Date(filters.dayStart).toISOString();
      const endDate = new Date(start);
      endDate.setDate(endDate.getDate() + 1);
      where += ' AND COALESCE(tm.received_at, tm.first_seen_at) >= ? AND COALESCE(tm.received_at, tm.first_seen_at) < ?';
      params.push(start, endDate.toISOString());
    } else if (filters.periodDays && filters.periodDays > 0) {
      const cutoff = new Date(Date.now() - filters.periodDays * 86_400_000).toISOString();
      where += ' AND COALESCE(tm.received_at, tm.first_seen_at) >= ?';
      params.push(cutoff);
    }
    if (filters.search?.trim()) {
      const pattern = `%${filters.search.trim().toLowerCase()}%`;
      where += ` AND (
        LOWER(COALESCE(tm.sender_email, '')) LIKE ? OR
        LOWER(COALESCE(tm.subject, '')) LIKE ? OR
        LOWER(COALESCE(tm.internet_message_id, '')) LIKE ? OR
        LOWER(COALESCE(tm.entry_id, '')) LIKE ? OR
        LOWER(COALESCE(f.full_path, '')) LIKE ? OR
        EXISTS (
          SELECT 1 FROM message_movements mm
          WHERE mm.message_id = tm.id
            AND (LOWER(COALESCE(mm.from_folder_path, '')) LIKE ? OR LOWER(mm.to_folder_path) LIKE ?)
        )
      )`;
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }
    params.push(Math.min(Math.max(filters.limit ?? 30, 1), 200));

    const rows = await this.db.all<{
      id: string;
      mailbox_id: string;
      mailbox_email: string;
      company_id: string;
      company_name: string;
      internet_message_id: string | null;
      entry_id: string | null;
      fingerprint: string | null;
      current_folder_id: string;
      current_folder_path: string | null;
      current_folder_is_monitored: number | null;
      is_present: number;
      received_at: string | null;
      sender_email: string | null;
      subject: string | null;
      first_seen_at: string;
      last_moved_at: string | null;
      last_seen_at: string;
      data_origin: DataOrigin;
    }>(
      `SELECT
        tm.*,
        m.email AS mailbox_email,
        m.company_id AS company_id,
        c.name AS company_name,
        f.full_path AS current_folder_path,
        f.is_monitored AS current_folder_is_monitored
      FROM tracked_messages tm
      JOIN mailboxes m ON m.id = tm.mailbox_id
      JOIN companies c ON c.id = m.company_id
      LEFT JOIN folders f ON f.id = tm.current_folder_id
      ${where}
      ORDER BY COALESCE(tm.last_moved_at, tm.first_seen_at) DESC
      LIMIT ?`,
      params,
    );

    const messageIds = rows.map((r) => r.id);
    const movementsByMsg = new Map<string, MessageMovement[]>();
    if (messageIds.length > 0) {
      // Keep each D1 IN query comfortably below SQLite/D1's bound-parameter
      // ceiling. The API can return up to 200 messages, so one query per page
      // may exceed that limit even though the primary message query succeeds.
      const movementBatchSize = 80;
      for (let offset = 0; offset < messageIds.length; offset += movementBatchSize) {
        const batchIds = messageIds.slice(offset, offset + movementBatchSize);
        const placeholders = batchIds.map(() => '?').join(', ');
        const movRows = await this.db.all<{
          id: string;
          message_id: string;
          from_folder_id: string | null;
          from_folder_path: string | null;
          to_folder_id: string;
          to_folder_path: string;
          moved_at: string;
          reconciliation_method: ReconciliationMethod;
        }>(
          `SELECT id, message_id, from_folder_id, from_folder_path, to_folder_id, to_folder_path, moved_at, reconciliation_method
           FROM message_movements
           WHERE message_id IN (${placeholders})
           ORDER BY moved_at ASC`,
          batchIds,
        );
        for (const mv of movRows) {
        const list = movementsByMsg.get(mv.message_id) ?? [];
        list.push({
          id: mv.id,
          messageId: mv.message_id,
          fromFolderId: mv.from_folder_id,
          fromFolderPath: mv.from_folder_path,
          toFolderId: mv.to_folder_id,
          toFolderPath: mv.to_folder_path,
          movedAt: mv.moved_at,
          reconciliationMethod: mv.reconciliation_method,
        });
        movementsByMsg.set(mv.message_id, list);
        }
      }
    }

    return rows.map((r) => {
      const movements = movementsByMsg.get(r.id) ?? [];
      return {
        id: r.id,
        mailboxId: r.mailbox_id,
        mailboxEmail: r.mailbox_email,
        companyId: r.company_id,
        companyName: r.company_name,
        internetMessageId: r.internet_message_id,
        entryId: r.entry_id,
        fingerprint: r.fingerprint,
        currentFolderId: r.current_folder_id,
        currentFolderPath: r.current_folder_path,
        currentFolderIsMonitored: r.current_folder_is_monitored === 1,
        isPresent: r.is_present === 1,
        receivedAt: r.received_at,
        senderEmail: r.sender_email,
        subject: r.subject,
        firstSeenAt: r.first_seen_at,
        lastMovedAt: r.last_moved_at,
        lastSeenAt: r.last_seen_at,
        moveCount: movements.length,
        dataOrigin: r.data_origin,
        movements,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Historique des événements
  // ---------------------------------------------------------------------------
  async listEvents(filter: EventFilter): Promise<EmailEvent[]> {
    const params: SqlParam[] = [filter.origin];
    let where = 'WHERE e.data_origin = ?';

    if (filter.companyId) {
      where += ' AND e.company_id = ?';
      params.push(filter.companyId);
    }
    if (filter.mailboxId) {
      where += ' AND e.mailbox_id = ?';
      params.push(filter.mailboxId);
    }
    if (filter.eventType) {
      where += ' AND e.event_type = ?';
      params.push(filter.eventType);
    }
    if (filter.folderPath) {
      where += ' AND (e.to_folder_path = ? OR e.from_folder_path = ?)';
      params.push(filter.folderPath, filter.folderPath);
    }
    if (filter.dayStart && Number.isFinite(Date.parse(filter.dayStart))) {
      const start = new Date(filter.dayStart).toISOString();
      const endDate = new Date(start);
      endDate.setDate(endDate.getDate() + 1);
      where += ' AND e.occurred_at >= ? AND e.occurred_at < ?';
      params.push(start, endDate.toISOString());
    } else if (filter.periodDays && filter.periodDays > 0) {
      const cutoff = new Date(Date.now() - filter.periodDays * 86_400_000).toISOString();
      where += ' AND e.occurred_at >= ?';
      params.push(cutoff);
    }
    if (filter.search?.trim()) {
      const pattern = `%${filter.search.trim().toLowerCase()}%`;
      where += ' AND (LOWER(e.summary) LIKE ? OR LOWER(COALESCE(e.internet_message_id, \'\')) LIKE ? OR LOWER(COALESCE(e.to_folder_path, \'\')) LIKE ? OR LOWER(COALESCE(tm.sender_email, \'\')) LIKE ? OR LOWER(COALESCE(tm.subject, \'\')) LIKE ?)';
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
    params.push(limit);

    const rows = await this.db.all<{
      id: string;
      event_type: EventType;
      company_id: string | null;
      company_name: string | null;
      mailbox_id: string | null;
      mailbox_email: string | null;
      agent_id: string | null;
      agent_name: string | null;
      message_id: string | null;
      internet_message_id: string | null;
      received_at: string | null;
      sender_email: string | null;
      subject: string | null;
      from_folder_path: string | null;
      to_folder_path: string | null;
      reconciliation_method: ReconciliationMethod | null;
      summary: string;
      occurred_at: string;
      data_origin: DataOrigin;
    }>(
      `SELECT
        e.*,
        c.name AS company_name,
        m.email AS mailbox_email,
        a.display_name AS agent_name,
        COALESCE(tm.received_at, (
          SELECT fallback.received_at FROM tracked_messages fallback
          WHERE fallback.mailbox_id = e.mailbox_id
            AND e.internet_message_id IS NOT NULL
            AND fallback.internet_message_id = e.internet_message_id
          ORDER BY fallback.first_seen_at DESC LIMIT 1
        )) AS received_at,
        COALESCE(NULLIF(tm.sender_email, ''), (
          SELECT fallback.sender_email FROM tracked_messages fallback
          WHERE fallback.mailbox_id = e.mailbox_id
            AND e.internet_message_id IS NOT NULL
            AND fallback.internet_message_id = e.internet_message_id
            AND fallback.sender_email IS NOT NULL AND fallback.sender_email != ''
          ORDER BY fallback.first_seen_at DESC LIMIT 1
        )) AS sender_email,
        COALESCE(NULLIF(tm.subject, ''), (
          SELECT fallback.subject FROM tracked_messages fallback
          WHERE fallback.mailbox_id = e.mailbox_id
            AND e.internet_message_id IS NOT NULL
            AND fallback.internet_message_id = e.internet_message_id
            AND fallback.subject IS NOT NULL AND fallback.subject != ''
          ORDER BY fallback.first_seen_at DESC LIMIT 1
        )) AS subject
      FROM events e
      LEFT JOIN companies c ON c.id = e.company_id
      LEFT JOIN mailboxes m ON m.id = e.mailbox_id
      LEFT JOIN agents a ON a.id = e.agent_id
      LEFT JOIN tracked_messages tm ON tm.id = e.message_id
      ${where}
      ORDER BY e.occurred_at DESC
      LIMIT ?`,
      params,
    );

    return rows.map((r) => ({
      id: r.id,
      eventType: r.event_type,
      companyId: r.company_id,
      companyName: r.company_name,
      mailboxId: r.mailbox_id,
      mailboxEmail: r.mailbox_email,
      agentId: r.agent_id,
      agentName: r.agent_name,
      messageId: r.message_id,
      internetMessageId: r.internet_message_id,
      receivedAt: r.received_at,
      senderEmail: r.sender_email,
      subject: r.subject,
      fromFolderPath: r.from_folder_path,
      toFolderPath: r.to_folder_path,
      reconciliationMethod: r.reconciliation_method,
      summary: r.summary,
      occurred_at: r.occurred_at,
      occurredAt: r.occurred_at,
      dataOrigin: r.data_origin,
    })).map(({ occurred_at: _omit, ...rest }) => rest);
  }

  // ---------------------------------------------------------------------------
  // Tableau de bord (agrégations SQL exactes, sans troncature de limite)
  // ---------------------------------------------------------------------------
  async getDashboardData(filter: DashboardFilter): Promise<DashboardData> {
    const periodDays = filter.periodDays && filter.periodDays > 0 ? Math.min(Math.round(filter.periodDays), 365) : 7;
    const cutoff = new Date(Date.now() - periodDays * 86_400_000).toISOString();

    const [companies, mailboxes, folders, agents, journeys] = await Promise.all([
      this.listCompanies(filter.origin, periodDays),
      this.listMailboxes(filter.origin, filter.companyId),
      this.listFolders(filter.origin, filter.mailboxId),
      this.listAgents(filter.origin),
      this.listMessagesWithJourneys(filter.origin, {
        companyId: filter.companyId,
        mailboxId: filter.mailboxId,
        folderId: filter.folderId,
        limit: 8,
      }),
    ]);

    const filteredCompanies = filter.companyId
      ? companies.filter((c) => c.id === filter.companyId)
      : companies;

    const filteredMailboxes = filter.mailboxId
      ? mailboxes.filter((m) => m.id === filter.mailboxId)
      : mailboxes;

    const activeCompanyIds = new Set(
      filteredCompanies.filter((c) => c.isActive || filter.companyId === c.id).map((c) => c.id),
    );
    const enabledMailboxIds = new Set(
      filteredMailboxes
        .filter((m) => m.monitoringEnabled && activeCompanyIds.has(m.companyId))
        .map((m) => m.id),
    );

    const targetFolder = filter.folderId ? folders.find((f) => f.id === filter.folderId) ?? null : null;

    const monitoredFolders = folders.filter((f) => {
      if (!f.isMonitored) return false;
      if (!enabledMailboxIds.has(f.mailboxId)) return false;
      if (filter.folderId && f.id !== filter.folderId) return false;
      return true;
    });

    // Requête SQL agrégée exacte sur events (aucune troncature à 500 lignes)
    const eventWhereParts: string[] = ['e.data_origin = ?', 'e.occurred_at >= ?'];
    const eventParams: SqlParam[] = [filter.origin, cutoff];
    if (filter.companyId) {
      eventWhereParts.push('e.company_id = ?');
      eventParams.push(filter.companyId);
    }
    if (filter.mailboxId) {
      eventWhereParts.push('e.mailbox_id = ?');
      eventParams.push(filter.mailboxId);
    }
    if (filter.eventType) {
      eventWhereParts.push('e.event_type = ?');
      eventParams.push(filter.eventType);
    }
    if (filter.folderId) {
      if (targetFolder) {
        eventWhereParts.push('e.mailbox_id = ? AND (e.to_folder_path = ? OR e.from_folder_path = ?)');
        eventParams.push(targetFolder.mailboxId, targetFolder.fullPath, targetFolder.fullPath);
      } else {
        eventWhereParts.push('1 = 0');
      }
    }
    const eventWhere = `WHERE ${eventWhereParts.join(' AND ')}`;

    // KPI opérationnels du jour : les entrées sont comptées à partir des événements réellement enregistrés.
    // Le jour de référence vient du fuseau du navigateur.
    const dayStart = filter.dayStart && Number.isFinite(Date.parse(filter.dayStart))
      ? new Date(filter.dayStart).toISOString()
      : new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString();
    const dayEndDate = new Date(dayStart);
    dayEndDate.setDate(dayEndDate.getDate() + 1);
    const dayEnd = dayEndDate.toISOString();
    const dailyFolderRows = await this.db.all<{
      folder_id: string;
      folder_name: string;
      full_path: string;
      mailbox_id: string;
      mailbox_email: string;
      company_name: string;
      start_count: number;
      incoming_today: number;
      current_count: number;
      baseline_at: string;
    }>(
      `SELECT
         f.id AS folder_id,
         f.name AS folder_name,
         f.full_path,
         m.id AS mailbox_id,
         m.email AS mailbox_email,
         c.name AS company_name,
         baseline.message_count AS start_count,
         baseline.captured_at AS baseline_at,
         COALESCE((
           SELECT COUNT(DISTINCT e.message_id)
           FROM events e
           WHERE e.mailbox_id = f.mailbox_id
             AND e.to_folder_path = f.full_path
             AND e.data_origin = ?
             AND e.occurred_at > baseline.captured_at
             AND e.occurred_at < ?
             AND e.message_id IS NOT NULL
             AND e.event_type IN ('new_message', 'message_moved')
         ), 0) AS incoming_today,
         COALESCE((
           SELECT s.message_count
           FROM folder_count_snapshots s
           WHERE s.folder_id = f.id
             AND s.mailbox_id = f.mailbox_id
             AND s.data_origin = ?
             AND s.captured_at >= ?
             AND s.captured_at < ?
           ORDER BY s.captured_at DESC
           LIMIT 1
         ), f.current_message_count) AS current_count
       FROM folders f
       JOIN mailboxes m ON m.id = f.mailbox_id
       JOIN companies c ON c.id = m.company_id
       JOIN folder_count_snapshots baseline
         ON baseline.id = (
           SELECT s.id
           FROM folder_count_snapshots s
           WHERE s.folder_id = f.id
             AND s.mailbox_id = f.mailbox_id
             AND s.data_origin = ?
             AND s.captured_at >= ?
             AND s.captured_at < ?
           ORDER BY s.captured_at ASC
           LIMIT 1
         )
       WHERE f.is_monitored = 1
         AND m.monitoring_enabled = 1
         AND f.data_origin = ?
         AND (? IS NULL OR m.company_id = ?)
         AND (? IS NULL OR m.id = ?)
         AND (? IS NULL OR f.id = ?)
       ORDER BY f.current_message_count DESC, f.full_path ASC`,
      [
        filter.origin, dayEnd, filter.origin, dayStart, dayEnd, filter.origin, dayStart, dayEnd, filter.origin,
        filter.companyId ?? null, filter.companyId ?? null,
        filter.mailboxId ?? null, filter.mailboxId ?? null,
        filter.folderId ?? null, filter.folderId ?? null,
      ],
    );
    // Historique des stocks à l'intervalle réel de détection (un dossier sélectionné uniquement).
    // L'agent conserve les scans de 5 min localement et les transmet au serveur par lots.
    const folderCountHistoryRows = targetFolder
      ? await this.db.all<{ captured_at: string; message_count: number }>(
          `SELECT captured_at, message_count
           FROM folder_count_snapshots
           WHERE folder_id = ? AND mailbox_id = ? AND data_origin = ?
             AND captured_at >= ? AND captured_at < ?
           ORDER BY captured_at ASC`,
          [targetFolder.id, targetFolder.mailboxId, filter.origin, dayStart, dayEnd],
        )
      : [];

    const [eventSummaryRows, timelineRows, recentEvents, trackedCountRow] = await Promise.all([
      this.db.all<{ event_type: EventType; cnt: number }>(
        `SELECT e.event_type, COUNT(*) AS cnt FROM events e ${eventWhere} GROUP BY e.event_type`,
        eventParams,
      ),
      this.db.all<{ day: string; event_type: EventType; cnt: number }>(
        `SELECT substr(e.occurred_at, 1, 10) AS day, e.event_type, COUNT(*) AS cnt
         FROM events e ${eventWhere}
         GROUP BY day, e.event_type`,
        eventParams,
      ),
      this.listEvents({
        origin: filter.origin,
        companyId: filter.companyId,
        mailboxId: filter.mailboxId,
        folderPath: targetFolder?.fullPath,
        eventType: filter.eventType,
        periodDays,
        limit: 12,
      }),
      (() => {
        const msgParts = ['tm.data_origin = ?', 'f.is_monitored = 1', 'm.monitoring_enabled = 1'];
        const msgParams: SqlParam[] = [filter.origin];
        if (filter.companyId) {
          msgParts.push('m.company_id = ?');
          msgParams.push(filter.companyId);
        }
        if (filter.mailboxId) {
          msgParts.push('tm.mailbox_id = ?');
          msgParams.push(filter.mailboxId);
        }
        if (filter.folderId) {
          msgParts.push('tm.current_folder_id = ?');
          msgParams.push(filter.folderId);
        }
        return this.db.get<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt
           FROM tracked_messages tm
           JOIN folders f ON f.id = tm.current_folder_id
           JOIN mailboxes m ON m.id = tm.mailbox_id
           WHERE ${msgParts.join(' AND ')}`,
          msgParams,
        );
      })(),
    ]);

    const filteredRecentEvents = targetFolder
      ? recentEvents.filter((e) => e.mailboxId === targetFolder.mailboxId)
      : recentEvents;

    let newMessagesInPeriod = 0;
    let movedMessagesInPeriod = 0;
    let totalEventsInPeriod = 0;
    for (const row of eventSummaryRows) {
      const c = Number(row.cnt);
      totalEventsInPeriod += c;
      if (row.event_type === 'new_message') newMessagesInPeriod += c;
      if (row.event_type === 'message_moved') movedMessagesInPeriod += c;
    }

    const totalMessagesCurrent = monitoredFolders.reduce((acc, f) => acc + f.currentMessageCount, 0);
    const lastSyncAt = filteredMailboxes.reduce<string | null>((latest, mb) => {
      if (!mb.lastSyncAt) return latest;
      if (!latest || mb.lastSyncAt > latest) return mb.lastSyncAt;
      return latest;
    }, null);

    // Agrégation par entreprise (volumes actuels dans les dossiers surveillés de boîtes actives)
    const companyCounts = new Map<string, { companyId: string; companyName: string; count: number; mailboxCount: number }>();
    for (const c of filteredCompanies) {
      companyCounts.set(c.id, {
        companyId: c.id,
        companyName: c.name,
        count: 0,
        mailboxCount: filteredMailboxes.filter((m) => m.companyId === c.id).length,
      });
    }
    for (const f of monitoredFolders) {
      const entry = companyCounts.get(f.companyId);
      if (entry) entry.count += f.currentMessageCount;
    }

    // Agrégation par boîte
    const mailboxMap = new Map<string, number>();
    for (const f of monitoredFolders) {
      mailboxMap.set(f.mailboxId, (mailboxMap.get(f.mailboxId) ?? 0) + f.currentMessageCount);
    }

    // Courbe chronologique exacte des événements (distinction stricte avec les volumes actuels)
    const dayBuckets = new Map<string, { date: string; newMessages: number; movedMessages: number; syncs: number }>();
    const daysToBuild = Math.min(periodDays, 30);
    for (let i = daysToBuild - 1; i >= 0; i -= 1) {
      const d = new Date(Date.now() - i * 86_400_000);
      const isoDay = d.toISOString().slice(0, 10);
      dayBuckets.set(isoDay, { date: isoDay, newMessages: 0, movedMessages: 0, syncs: 0 });
    }
    for (const row of timelineRows) {
      const bucket = dayBuckets.get(row.day);
      if (!bucket) continue;
      const count = Number(row.cnt);
      if (row.event_type === 'new_message') bucket.newMessages += count;
      if (row.event_type === 'message_moved') bucket.movedMessages += count;
      if (row.event_type === 'sync_completed') bucket.syncs += count;
    }

    const alerts: DashboardData['alerts'] = [];
    const inactiveAgents = agents.filter((a) => a.computedStatus === 'idle' || a.computedStatus === 'disconnected');
    if (inactiveAgents.length > 0) {
      alerts.push({
        severity: inactiveAgents.some((a) => a.computedStatus === 'disconnected') ? 'error' : 'warning',
        title: `${inactiveAgents.length} agent${inactiveAgents.length > 1 ? 's' : ''} sans activité récente`,
        detail: `Seuil configuré : ${this.getAgentStaleMinutes()} min (${inactiveAgents.map((a) => a.displayName).slice(0, 2).join(', ')}).`,
        targetView: 'agents',
      });
    }
    const staleMailboxes = filteredMailboxes.filter((m) => m.monitoringEnabled && m.isStale && m.detectionStatus === 'detected');
    if (staleMailboxes.length > 0) {
      alerts.push({
        severity: 'warning',
        title: `${staleMailboxes.length} boîte${staleMailboxes.length > 1 ? 's' : ''} avec données anciennes`,
        detail: `Aucune synchronisation depuis plus de ${this.getDataStaleMinutes()} min.`,
        targetView: 'mailboxes',
      });
    }

    return {
      origin: filter.origin,
      generatedAt: new Date().toISOString(),
      dailyKpis: {
        dayStart,
        byFolder: dailyFolderRows.map((row) => {
          const startCount = Number(row.start_count ?? 0);
          const incomingToday = Number(row.incoming_today ?? 0);
          const currentCount = Number(row.current_count ?? 0);
          return {
            folderId: row.folder_id,
            folderName: row.folder_name,
            folderPath: row.full_path,
            mailboxId: row.mailbox_id,
            mailboxEmail: row.mailbox_email,
            companyName: row.company_name,
            startCount,
            incomingToday,
            currentCount,
            exitedToday: Math.max(0, startCount + incomingToday - currentCount),
            baselineAt: row.baseline_at,
          };
        }),
        countHistory: folderCountHistoryRows.map((row) => ({
          capturedAt: row.captured_at,
          messageCount: Number(row.message_count ?? 0),
        })),
      },
      kpis: {
        activeCompanies: filteredCompanies.filter((c) => c.isActive).length,
        totalCompanies: filteredCompanies.length,
        monitoredMailboxes: filteredMailboxes.filter((m) => m.monitoringEnabled).length,
        totalMailboxes: filteredMailboxes.length,
        monitoredFolders: monitoredFolders.length,
        totalMessagesCurrent,
        totalTrackedMessages: Number(trackedCountRow?.cnt ?? 0),
        newMessagesInPeriod,
        movedMessagesInPeriod,
        totalEventsInPeriod,
        lastSyncAt,
        connectedAgents: agents.filter((a) => a.computedStatus === 'online').length,
        idleAgents: agents.filter((a) => a.computedStatus === 'idle').length,
        disconnectedAgents: agents.filter((a) => a.computedStatus === 'disconnected').length,
        staleMailboxes: staleMailboxes.length,
      },
      messagesByCompany: [...companyCounts.values()].sort((a, b) => b.count - a.count),
      messagesByMailbox: filteredMailboxes
        .map((m) => ({
          mailboxId: m.id,
          email: m.email,
          companyName: m.companyName,
          count: mailboxMap.get(m.id) ?? 0,
          monitoredFolderCount: m.monitoredFolderCount,
          lastSyncAt: m.lastSyncAt,
          isStale: m.isStale,
        }))
        .sort((a, b) => b.count - a.count),
      messagesByFolder: [...monitoredFolders]
        .sort((a, b) => b.currentMessageCount - a.currentMessageCount)
        .slice(0, 12)
        .map((f) => ({
          folderId: f.id,
          name: f.name,
          fullPath: f.fullPath,
          mailboxEmail: f.mailboxEmail,
          companyName: f.companyName,
          count: f.currentMessageCount,
        })),
      eventsTimeline: [...dayBuckets.values()],
      recentEvents: filteredRecentEvents,
      recentJourneys: journeys,
      alerts,
    };
  }

  async getSystemSettings(): Promise<SystemSettings> {
    const countOrigin = async (
      kind: 'companies' | 'mailboxes' | 'tracked_messages' | 'events' | 'agents',
      origin: DataOrigin,
    ): Promise<number> => {
      let sql: string;
      switch (kind) {
        case 'companies':
          sql = 'SELECT COUNT(*) AS cnt FROM companies WHERE data_origin = ?';
          break;
        case 'mailboxes':
          sql = 'SELECT COUNT(*) AS cnt FROM mailboxes WHERE data_origin = ?';
          break;
        case 'tracked_messages':
          sql = 'SELECT COUNT(*) AS cnt FROM tracked_messages WHERE data_origin = ?';
          break;
        case 'events':
          sql = 'SELECT COUNT(*) AS cnt FROM events WHERE data_origin = ?';
          break;
        case 'agents':
          sql = 'SELECT COUNT(*) AS cnt FROM agents WHERE data_origin = ?';
          break;
      }
      const r = await this.db.get<{ cnt: number }>(sql, [origin]);
      return Number(r?.cnt ?? 0);
    };

    const [realCompanies, realMailboxes, realMessages, realEvents, realAgents] = await Promise.all([
      countOrigin('companies', 'real'),
      countOrigin('mailboxes', 'real'),
      countOrigin('tracked_messages', 'real'),
      countOrigin('events', 'real'),
      countOrigin('agents', 'real'),
    ]);

    const [demoCompanies, demoMailboxes, demoMessages, demoEvents, demoAgents] = await Promise.all([
      countOrigin('companies', 'demo'),
      countOrigin('mailboxes', 'demo'),
      countOrigin('tracked_messages', 'demo'),
      countOrigin('events', 'demo'),
      countOrigin('agents', 'demo'),
    ]);

    return {
      agentStaleMinutes: this.getAgentStaleMinutes(),
      dataStaleMinutes: this.getDataStaleMinutes(),
      enrollmentKeyRequired: Boolean(process.env.AGENT_ENROLLMENT_KEY?.trim()),
      databaseDriver: this.db.driver,
      databasePath: this.databasePath,
      realCounts: {
        companies: realCompanies,
        mailboxes: realMailboxes,
        messages: realMessages,
        events: realEvents,
        agents: realAgents,
      },
      demoCounts: {
        companies: demoCompanies,
        mailboxes: demoMailboxes,
        messages: demoMessages,
        events: demoEvents,
        agents: demoAgents,
      },
    };
  }
}
