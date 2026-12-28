import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import type { DatabaseAdapter } from './db/adapter.ts';
import { TrackingRepository } from './db/repository.ts';
import { createXlsxWorkbook } from './xlsx.ts';
import { buildRequestGroupingSuggestions } from './request-grouping.ts';
import { clearDemoData, seedDemoData } from './db/demo-seed.ts';
import {
  constantTimeEqualHex,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from './security.ts';
import type { DataOrigin, EventType, UserSummary } from '../src/types.ts';

interface AuthedRequest extends Request {
  currentUser?: UserSummary;
  sessionToken?: string;
  currentAgent?: {
    id: string;
    installationId: string;
    displayName: string;
    dataOrigin: DataOrigin;
  };
}

export async function createApp(db: DatabaseAdapter, options: { serveFrontend?: boolean; databasePath?: string; requireEnrollmentKey?: boolean; requireInitialSetupKey?: boolean; enableDemoTools?: boolean } = {}): Promise<express.Express> {
const repo = new TrackingRepository(db, options.databasePath ?? (db.driver === 'd1' ? 'Cloudflare D1' : './data/tlmail-tracking.sqlite'));
const app = express();
app.set('trust proxy', true);

// Parse JSON without Express body-parser: its iconv-lite/stream dependency
// is incompatible with the current Workers Node.js runtime bundle.
app.use((req, res, next) => {
  const contentType = req.headers['content-type'] ?? '';
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) || !contentType.toLowerCase().includes('application/json')) {
    req.body = {};
    next();
    return;
  }

  const declaredLength = Number(req.headers['content-length'] ?? 0);
  if (declaredLength > 5 * 1024 * 1024) {
    res.status(413).json({ error: 'Corps JSON trop volumineux (limite 5 Mo).' });
    req.resume();
    return;
  }

  let rawBody = '';
  let tooLarge = false;
  req.setEncoding('utf8');
  req.on('data', (chunk: string) => {
    rawBody += chunk;
    if (Buffer.byteLength(rawBody, 'utf8') > 5 * 1024 * 1024) tooLarge = true;
  });
  req.on('end', () => {
    if (tooLarge) {
      res.status(413).json({ error: 'Corps JSON trop volumineux (limite 5 Mo).' });
      return;
    }
    if (!rawBody.trim()) {
      req.body = {};
      next();
      return;
    }
    try {
      req.body = JSON.parse(rawBody);
      next();
    } catch {
      res.status(400).json({ error: 'Corps JSON invalide ou malformé.' });
    }
  });
  req.on('error', next);
});

// En-têtes de sécurité de base (compatibles iframe AI Studio)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// -----------------------------------------------------------------------------
// Utilitaires de validation & d'authentification
// -----------------------------------------------------------------------------
function parseOrigin(value: unknown): DataOrigin {
  return value === 'demo' ? 'demo' : 'real';
}

function parseEventType(value: unknown): EventType | undefined {
  const allowed: EventType[] = [
    'new_message',
    'message_moved',
    'message_detected',
    'sync_completed',
    'agent_disconnected',
  ];
  return typeof value === 'string' && allowed.includes(value as EventType)
    ? (value as EventType)
    : undefined;
}

const SESSION_COOKIE_NAME = 'tlmt_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    if (token) return token;
  }

  // The HttpOnly cookie keeps browser sessions alive across F5/reloads.
  // Bearer authentication remains supported for the Windows agent and API clients.
  const cookieHeader = req.headers.cookie ?? '';
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== SESSION_COOKIE_NAME) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value) || null;
    } catch {
      return null;
    }
  }
  return null;
}

function setSessionCookie(req: Request, res: Response, token: string | null): void {
  const secure = req.secure ? '; Secure' : '';
  const value = token
    ? `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${secure}`
    : `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
  res.setHeader('Set-Cookie', value);
}

async function requireUser(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Authentification requise.' });
      return;
    }
    const user = await repo.getUserBySessionToken(token);
    if (!user) {
      res.status(401).json({ error: 'Session invalide ou expirée.' });
      return;
    }
    req.currentUser = user;
    req.sessionToken = token;
    next();
  } catch {
    res.status(500).json({ error: 'Erreur lors de la vérification de session.' });
  }
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction): void {
  if (req.currentUser?.role !== 'admin') {
    res.status(403).json({ error: 'Accès réservé aux administrateurs.' });
    return;
  }
  next();
}

// Limiteur de débit simple en mémoire (protège login / setup / register)
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(bucketKey: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const current = rateBuckets.get(bucketKey);
  if (!current || current.resetAt <= now) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (current.count >= maxRequests) {
    return false;
  }
  current.count += 1;
  return true;
}

const FORBIDDEN_CONTENT_KEYS = new Set([
  'body',
  'htmlbody',
  'textbody',
  'bodypreview',
  'attachments',
  'attachmentdata',
  'rawmime',
  'eml',
]);

function containsForbiddenContentField(value: unknown, depth = 0): string | null {
  if (depth > 5 || !value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = containsForbiddenContentField(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CONTENT_KEYS.has(key.toLowerCase())) {
      return key;
    }
    const nested = containsForbiddenContentField(val, depth + 1);
    if (nested) return nested;
  }
  return null;
}

async function requireAgent(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Jeton d’agent manquant (en-tête Authorization: Bearer).' });
      return;
    }
    const installationId =
      typeof req.headers['x-installation-id'] === 'string'
        ? req.headers['x-installation-id']
        : null;
    const agent = await repo.authenticateAgent(token, installationId);
    if (!agent) {
      res.status(401).json({ error: 'Jeton d’agent invalide, révoqué ou identifiant d’installation discordant.' });
      return;
    }
    req.currentAgent = agent;
    next();
  } catch {
    res.status(500).json({ error: 'Erreur lors de l’authentification de l’agent.' });
  }
}

const setupSchema = z.object({
  email: z.string().email('Adresse e-mail invalide.').max(200),
  displayName: z.string().min(2, 'Nom trop court.').max(120),
  password: z.string().min(8, 'Le mot de passe doit contenir au moins 8 caractères.').max(200),
});

const loginSchema = z.object({
  email: z.string().email('Adresse e-mail invalide.'),
  password: z.string().min(1, 'Mot de passe requis.'),
});

const companyCreateSchema = z.object({
  origin: z.enum(['real', 'demo']).optional(),
  name: z.string().min(2, 'Raison sociale requise.').max(150),
  siret: z.string().max(40).optional().nullable(),
  contactName: z.string().max(120).optional().nullable(),
  contactEmail: z.string().email('E-mail contact invalide.').optional().nullable().or(z.literal('')),
  notes: z.string().max(1000).optional().nullable(),
});

const companyUpdateSchema = z.object({
  name: z.string().min(2).max(150).optional(),
  siret: z.string().max(40).optional().nullable(),
  contactName: z.string().max(120).optional().nullable(),
  contactEmail: z.string().email('E-mail contact invalide.').optional().nullable().or(z.literal('')),
  notes: z.string().max(1000).optional().nullable(),
  isActive: z.boolean().optional(),
});

const mailboxCreateSchema = z.object({
  origin: z.enum(['real', 'demo']).optional(),
  companyId: z.string().min(1),
  email: z.string().email('Adresse e-mail professionnelle invalide.').max(200),
  displayName: z.string().max(120).optional().nullable(),
  monitoringEnabled: z.boolean().optional(),
});

const mailboxUpdateSchema = z.object({
  companyId: z.string().min(1).optional(),
  displayName: z.string().max(120).optional().nullable(),
  monitoringEnabled: z.boolean().optional(),
});

const agentRegisterSchema = z.object({
  installationId: z.string().min(3).max(120).optional(),
  hostname: z.string().min(1, 'Nom du poste requis.').max(150),
  displayName: z.string().max(150).optional(),
  windowsUser: z.string().max(120).optional().nullable(),
  outlookVersion: z.string().max(120).optional().nullable(),
  agentVersion: z.string().max(40).optional().nullable(),
});

const agentDiscoverySchema = z.object({
  mailboxes: z
    .array(
      z.object({
        email: z.string().email().max(200),
        folders: z
          .array(
            z.object({
              externalFolderId: z.string().max(300).optional().nullable(),
              fullPath: z.string().min(1).max(600),
              name: z.string().max(200).optional(),
              currentMessageCount: z.number().int().min(0).optional(),
            }),
          )
          .max(2000),
      }),
    )
    .max(200),
});

const agentSyncSchema = z.object({
  idempotencyKey: z.string().min(3).max(160).optional(),
  mailboxEmail: z.string().email().max(200),
  syncedAt: z.string().max(80).optional(),
  folders: z
    .array(
      z.object({
        fullPath: z.string().min(1).max(600),
        externalFolderId: z.string().max(300).optional().nullable(),
        name: z.string().max(200).optional(),
        messageCount: z.number().int().min(0),
      }),
    )
    .max(2000)
    .optional(),
  newMessages: z
    .array(
      z.object({
        internetMessageId: z.string().max(400).optional().nullable(),
        entryId: z.string().max(400).optional().nullable(),
        fingerprint: z.string().max(128).optional().nullable(),
        folderPath: z.string().min(1).max(600),
        receivedAt: z.string().max(80).optional().nullable(),
        senderEmail: z.string().max(320).optional().nullable(),
        subject: z.string().max(998).optional().nullable(),
      }),
    )
    .max(5000)
    .optional(),
  movedMessages: z
    .array(
      z.object({
        internetMessageId: z.string().max(400).optional().nullable(),
        entryId: z.string().max(400).optional().nullable(),
        fingerprint: z.string().max(128).optional().nullable(),
        fromFolderPath: z.string().min(1).max(600),
        toFolderPath: z.string().min(1).max(600),
        movedAt: z.string().max(80).optional().nullable(),
        receivedAt: z.string().max(80).optional().nullable(),
        senderEmail: z.string().max(320).optional().nullable(),
        subject: z.string().max(998).optional().nullable(),
      }),
    )
    .max(5000)
    .optional(),
  missingMessages: z
    .array(
      z.object({
        internetMessageId: z.string().max(400).optional().nullable(),
        entryId: z.string().max(400).optional().nullable(),
        fingerprint: z.string().max(128).optional().nullable(),
        receivedAt: z.string().max(80).optional().nullable(),
      }),
    )
    .max(5000)
    .optional(),
  presentMessages: z
    .array(
      z.object({
        internetMessageId: z.string().max(400).optional().nullable(),
        entryId: z.string().max(400).optional().nullable(),
        fingerprint: z.string().max(128).optional().nullable(),
        folderPath: z.string().min(1).max(600),
        receivedAt: z.string().max(80).optional().nullable(),
        senderEmail: z.string().max(320).optional().nullable(),
        subject: z.string().max(998).optional().nullable(),
      }),
    )
    .max(5000)
    .optional(),
});

// -----------------------------------------------------------------------------
// Routes Santé & Authentification Utilisateur
// -----------------------------------------------------------------------------
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'TLMail Tracking',
    database: db.driver,
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/auth/status', async (req, res) => {
  const userCount = await repo.countUsers();
  const token = extractBearerToken(req);
  const user = token ? await repo.getUserBySessionToken(token) : null;
  res.json({
    needsSetup: userCount === 0,
    authenticated: Boolean(user),
    user,
  });
});

app.post('/api/auth/setup', async (req, res) => {
  if (options.requireInitialSetupKey) {
    const expectedKey = process.env.INITIAL_ADMIN_SETUP_KEY?.trim();
    if (!expectedKey) {
      res.status(503).json({ error: 'Initialisation désactivée : le secret INITIAL_ADMIN_SETUP_KEY doit être configuré.' });
      return;
    }
    const providedKey = typeof req.headers['x-initial-setup-key'] === 'string'
      ? req.headers['x-initial-setup-key'].trim()
      : '';
    if (!providedKey || !constantTimeEqualHex(sha256Hex(providedKey), sha256Hex(expectedKey))) {
      res.status(401).json({ error: 'Clé d’initialisation incorrecte ou manquante.' });
      return;
    }
  }
  const clientIp = req.ip || 'unknown';
  if (!checkRateLimit(`setup:${clientIp}`, 10, 60_000)) {
    res.status(429).json({ error: 'Trop de tentatives. Réessayez dans une minute.' });
    return;
  }
  const parsed = setupSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données invalides.' });
    return;
  }
  const passwordHash = await hashPassword(parsed.data.password);
  const created = await repo.setupInitialAdmin({
    email: parsed.data.email,
    displayName: parsed.data.displayName,
    passwordHash,
  });
  if (!created) {
    res.status(409).json({ error: 'Le compte administrateur initial est déjà configuré.' });
    return;
  }
  setSessionCookie(req, res, created.session.token);
  res.status(201).json({
    token: created.session.token,
    expiresAt: created.session.expiresAt,
    user: created.user,
  });
});

app.post('/api/auth/login', async (req, res) => {
  const clientIp = req.ip || 'unknown';
  if (!checkRateLimit(`login:${clientIp}`, 20, 60_000)) {
    res.status(429).json({ error: 'Trop de tentatives de connexion. Réessayez dans une minute.' });
    return;
  }
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Identifiants invalides.' });
    return;
  }
  const existing = await repo.findUserByEmail(parsed.data.email);
  if (!existing) {
    res.status(401).json({ error: 'Adresse e-mail ou mot de passe incorrect.' });
    return;
  }
  const ok = await verifyPassword(parsed.data.password, existing.passwordHash);
  if (!ok) {
    res.status(401).json({ error: 'Adresse e-mail ou mot de passe incorrect.' });
    return;
  }
  const session = await repo.createSession(existing.id);
  setSessionCookie(req, res, session.token);
  res.json({
    token: session.token,
    expiresAt: session.expiresAt,
    user: {
      id: existing.id,
      email: existing.email,
      displayName: existing.displayName,
      role: existing.role,
      createdAt: existing.createdAt,
      lastLoginAt: new Date().toISOString(),
    },
  });
});

app.post('/api/auth/logout', requireUser, async (req: AuthedRequest, res) => {
  if (req.sessionToken) {
    await repo.revokeSession(req.sessionToken);
  }
  setSessionCookie(req, res, null);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireUser, (req: AuthedRequest, res) => {
  res.json({ user: req.currentUser });
});

const adminCreateSchema = z.object({
  email: z.string().email('Adresse e-mail invalide.').max(200),
  displayName: z.string().min(2, 'Nom trop court.').max(120),
  password: z.string().min(8, 'Le mot de passe doit contenir au moins 8 caractères.').max(200),
});

app.get('/api/admins', requireUser, requireAdmin, async (_req, res) => {
  const admins = await repo.listAdminUsers();
  res.json({ admins });
});

app.post('/api/admins', requireUser, requireAdmin, async (req, res) => {
  const parsed = adminCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données invalides.' });
    return;
  }
  if (await repo.findUserByEmail(parsed.data.email)) {
    res.status(409).json({ error: 'Cette adresse e-mail possède déjà un compte.' });
    return;
  }
  try {
    const passwordHash = await hashPassword(parsed.data.password);
    const admin = await repo.createUser({
      email: parsed.data.email,
      displayName: parsed.data.displayName,
      passwordHash,
      role: 'admin',
    });
    res.status(201).json({ admin });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.toLowerCase().includes('unique')) {
      res.status(409).json({ error: 'Cette adresse e-mail possède déjà un compte.' });
      return;
    }
    throw error;
  }
});

app.delete('/api/admins/:id', requireUser, requireAdmin, async (req: AuthedRequest, res) => {
  if (req.currentUser?.id === req.params.id) {
    res.status(400).json({ error: 'Vous ne pouvez pas supprimer votre propre compte pendant votre session.' });
    return;
  }
  const deleted = await repo.deleteAdminUser(req.params.id);
  if (!deleted) {
    res.status(409).json({ error: 'Impossible de supprimer ce compte : il doit rester au moins un administrateur.' });
    return;
  }
  res.json({ ok: true });
});

// -----------------------------------------------------------------------------
// API REST dédiée à l'Agent Windows
// -----------------------------------------------------------------------------
app.post('/api/agent/register', async (req, res) => {
  const clientIp = req.ip || 'unknown';
  if (!checkRateLimit(`register:${clientIp}`, 20, 60_000)) {
    res.status(429).json({ error: 'Trop de requêtes d’enregistrement. Réessayez plus tard.' });
    return;
  }
  const requiredKey = process.env.AGENT_ENROLLMENT_KEY?.trim();
  let hasValidEnrollmentKey = false;
  if (options.requireEnrollmentKey && !requiredKey) {
    res.status(503).json({ error: 'Enrôlement désactivé : la clé serveur AGENT_ENROLLMENT_KEY doit être configurée.' });
    return;
  }
  if (requiredKey) {
    const provided =
      typeof req.headers['x-enrollment-key'] === 'string'
        ? req.headers['x-enrollment-key'].trim()
        : '';
    if (!provided || !constantTimeEqualHex(sha256Hex(provided), sha256Hex(requiredKey))) {
      res.status(401).json({ error: 'Clé d’enrôlement agent invalide ou manquante.' });
      return;
    }
    hasValidEnrollmentKey = true;
  }
  const parsed = agentRegisterSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Requête d’enregistrement invalide.' });
    return;
  }
  try {
    const result = await repo.registerAgent(parsed.data, {
      allowOverwrite: hasValidEnrollmentKey,
    });
    res.status(201).json({
      installationId: result.agent.installationId,
      token: result.token,
      agent: result.agent,
      notice: 'Conservez ce jeton de manière sécurisée sur le poste Windows : il ne sera plus affiché.',
    });
  } catch (err) {
    const statusCode =
      err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number'
        ? err.statusCode
        : 400;
    res.status(statusCode).json({
      error: err instanceof Error ? err.message : 'Impossible d’enregistrer l’agent.',
    });
  }
});

app.get('/api/agent/config', requireAgent, async (req: AuthedRequest, res) => {
  const agent = req.currentAgent!;
  const config = await repo.getAgentConfig(agent.dataOrigin);
  res.json(config);
});

app.post('/api/agent/discovery', requireAgent, async (req: AuthedRequest, res) => {
  const forbidden = containsForbiddenContentField(req.body);
  if (forbidden) {
    res.status(400).json({
      error: `Champ interdit détecté (« ${forbidden} »). TLMail Tracking refuse les corps de messages et pièces jointes.`,
    });
    return;
  }
  const parsed = agentDiscoverySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Inventaire de dossiers invalide.' });
    return;
  }
  const agent = req.currentAgent!;
  const summary = await repo.processDiscovery(agent, parsed.data.mailboxes);
  res.json({
    ok: true,
    ...summary,
  });
});

app.post('/api/agent/sync', requireAgent, async (req: AuthedRequest, res) => {
  const forbidden = containsForbiddenContentField(req.body);
  if (forbidden) {
    res.status(400).json({
      error: `Champ interdit détecté (« ${forbidden} »). TLMail Tracking refuse les corps de messages et pièces jointes.`,
    });
    return;
  }
  const parsed = agentSyncSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Payload de synchronisation invalide.' });
    return;
  }
  const agent = req.currentAgent!;
  const result = await repo.processSync(agent, parsed.data);
  if (!result.matched) {
    res.status(202).json({
      ok: true,
      message: `L’adresse ${result.mailboxEmail} n’est pas encore associée à une entreprise dans TLMail Tracking.`,
      ...result,
    });
    return;
  }
  res.json({ ok: true, ...result });
});

app.get('/api/agent/status', requireAgent, async (req: AuthedRequest, res) => {
  const agent = req.currentAgent!;
  const list = await repo.listAgents(agent.dataOrigin);
  const current = list.find((a) => a.id === agent.id);
  res.json({
    ok: true,
    serverTime: new Date().toISOString(),
    agentStaleMinutes: repo.getAgentStaleMinutes(),
    agent: current ?? null,
  });
});

// -----------------------------------------------------------------------------
// API Gestionnaire (authentification Bearer requise)
// -----------------------------------------------------------------------------
app.get('/api/dashboard', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const periodDays = Number(req.query.periodDays) || 7;
  const data = await repo.getDashboardData({
    origin,
    companyId: typeof req.query.companyId === 'string' && req.query.companyId ? req.query.companyId : undefined,
    mailboxId: typeof req.query.mailboxId === 'string' && req.query.mailboxId ? req.query.mailboxId : undefined,
    folderId: typeof req.query.folderId === 'string' && req.query.folderId ? req.query.folderId : undefined,
    eventType: parseEventType(req.query.eventType),
    periodDays,
    dayStart: typeof req.query.dayStart === 'string' ? req.query.dayStart : undefined,
  });
  res.json(data);
});

app.get('/api/companies', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const companies = await repo.listCompanies(origin);
  res.json({ companies });
});

app.post('/api/companies', requireUser, async (req, res) => {
  const parsed = companyCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données entreprise invalides.' });
    return;
  }
  const company = await repo.createCompany(parsed.data.origin ?? 'real', {
    name: parsed.data.name,
    siret: parsed.data.siret,
    contactName: parsed.data.contactName,
    contactEmail: parsed.data.contactEmail || null,
    notes: parsed.data.notes,
  });
  res.status(201).json({ company });
});

app.patch('/api/companies/:id', requireUser, async (req, res) => {
  const parsed = companyUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données de mise à jour invalides.' });
    return;
  }
  const updated = await repo.updateCompany(req.params.id, {
    ...parsed.data,
    contactEmail: parsed.data.contactEmail === '' ? null : parsed.data.contactEmail,
  });
  if (!updated) {
    res.status(404).json({ error: 'Entreprise introuvable.' });
    return;
  }
  res.json({ company: updated });
});

app.get('/api/mailboxes', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const companyId = typeof req.query.companyId === 'string' && req.query.companyId ? req.query.companyId : undefined;
  const mailboxes = await repo.listMailboxes(origin, companyId);
  res.json({ mailboxes });
});

app.post('/api/mailboxes', requireUser, async (req, res) => {
  const parsed = mailboxCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données boîte mail invalides.' });
    return;
  }
  try {
    const mailbox = await repo.createMailbox(parsed.data.origin ?? 'real', parsed.data);
    res.status(201).json({ mailbox });
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : 'Impossible de créer cette boîte mail.' });
  }
});

app.patch('/api/mailboxes/:id', requireUser, async (req, res) => {
  const parsed = mailboxUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Mise à jour invalide.' });
    return;
  }
  try {
    const mailbox = await repo.updateMailbox(req.params.id, parsed.data);
    if (!mailbox) {
      res.status(404).json({ error: 'Boîte mail introuvable.' });
      return;
    }
    res.json({ mailbox });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Impossible de modifier la boîte mail.' });
  }
});

app.delete('/api/mailboxes/:id', requireUser, async (req, res) => {
  const ok = await repo.deleteMailbox(req.params.id);
  if (!ok) {
    res.status(404).json({ error: 'Boîte mail introuvable.' });
    return;
  }
  res.json({ ok: true });
});

app.get('/api/folders', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const mailboxId = typeof req.query.mailboxId === 'string' && req.query.mailboxId ? req.query.mailboxId : undefined;
  const folders = await repo.listFolders(origin, mailboxId);
  res.json({ folders });
});

app.patch('/api/folders/:id', requireUser, async (req, res) => {
  const parsed = z.object({ isMonitored: z.boolean() }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Champ isMonitored booléen requis.' });
    return;
  }
  const folder = await repo.setFolderMonitored(req.params.id, parsed.data.isMonitored);
  if (!folder) {
    res.status(404).json({ error: 'Dossier introuvable.' });
    return;
  }
  res.json({ folder });
});

app.post('/api/folders/bulk', requireUser, async (req, res) => {
  const parsed = z
    .object({
      folderIds: z.array(z.string().min(1)).min(1).max(1000),
      isMonitored: z.boolean(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Liste de dossiers invalide.' });
    return;
  }
  const updatedCount = await repo.bulkSetFoldersMonitored(parsed.data.folderIds, parsed.data.isMonitored);
  res.json({ ok: true, updatedCount });
});

app.get('/api/messages', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const messages = await repo.listMessagesWithJourneys(origin, {
    companyId: typeof req.query.companyId === 'string' && req.query.companyId ? req.query.companyId : undefined,
    mailboxId: typeof req.query.mailboxId === 'string' && req.query.mailboxId ? req.query.mailboxId : undefined,
    folderId: typeof req.query.folderId === 'string' && req.query.folderId ? req.query.folderId : undefined,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
    periodDays: Number(req.query.periodDays) || undefined,
    limit: Number(req.query.limit) || 50,
  });
  res.json({ messages });
});

app.get('/api/events', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const events = await repo.listEvents({
    origin,
    companyId: typeof req.query.companyId === 'string' && req.query.companyId ? req.query.companyId : undefined,
    mailboxId: typeof req.query.mailboxId === 'string' && req.query.mailboxId ? req.query.mailboxId : undefined,
    folderPath: typeof req.query.folderPath === 'string' && req.query.folderPath ? req.query.folderPath : undefined,
    eventType: parseEventType(req.query.eventType),
    periodDays: Number(req.query.periodDays) || undefined,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
    limit: Number(req.query.limit) || 150,
  });
  res.json({ events });
});

app.get('/api/events/export', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const companyId = typeof req.query.companyId === 'string' && req.query.companyId ? req.query.companyId : undefined;
  const mailboxId = typeof req.query.mailboxId === 'string' && req.query.mailboxId ? req.query.mailboxId : undefined;
  const events = await repo.listEvents({
    origin,
    companyId,
    mailboxId,
    folderPath: typeof req.query.folderPath === 'string' && req.query.folderPath ? req.query.folderPath : undefined,
    eventType: parseEventType(req.query.eventType),
    periodDays: Number(req.query.periodDays) || undefined,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
    limit: 50000,
  });

  const historyHeaders = [
    'Date (ISO)', 'Origine', 'Type événement', 'Entreprise', 'Boîte mail', 'Agent',
    'Dossier source', 'Dossier destination', 'Méthode de rapprochement',
    'Identifiant message', 'Date de réception Outlook (ISO)', 'Expéditeur', 'Objet', 'Résumé',
  ];
  const historyRows = events.map((ev) => [
    ev.occurredAt,
    ev.dataOrigin === 'demo' ? 'DEMO' : 'REEL',
    ev.eventType,
    ev.companyName ?? '',
    ev.mailboxEmail ?? '',
    ev.agentName ?? '',
    ev.fromFolderPath ?? '',
    ev.toFolderPath ?? '',
    ev.reconciliationMethod ?? '',
    ev.internetMessageId ?? '',
    ev.receivedAt ?? '',
    ev.senderEmail ?? '',
    ev.subject ?? '',
    ev.summary,
  ]);

  // Les comptages sont calculés côté serveur à partir des snapshots quotidiens
  // et des déplacements réels, indépendamment des filtres de recherche du journal.
  const dashboard = await repo.getDashboardData({
    origin,
    companyId,
    mailboxId,
    periodDays: 1,
    dayStart: typeof req.query.dayStart === 'string' ? req.query.dayStart : undefined,
  });
  const movementEvents = await repo.listEvents({
    origin,
    companyId,
    mailboxId,
    periodDays: 1,
    limit: 50000,
  });
  const incomingByFolder = new Map<string, Set<string>>();
  const incomingBeforeBaselineByFolder = new Map<string, Set<string>>();
  const outgoingBeforeBaselineByFolder = new Map<string, Set<string>>();
  const processedByFolder = new Map<string, { saisie: Set<string>; association: Set<string> }>();
  const normalizePath = (value: string | null | undefined) => (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  for (const event of movementEvents) {
    if (event.occurredAt < dashboard.dailyKpis.dayStart) continue;
    const messageKey = event.messageId || event.internetMessageId;
    if (!messageKey) continue;

    if (event.eventType === 'new_message' || event.eventType === 'message_moved') {
      if (event.toFolderPath) {
        const incomingKey = `${event.mailboxId ?? ''}\u0000${event.toFolderPath}`;
        const incoming = incomingByFolder.get(incomingKey) ?? new Set<string>();
        incoming.add(messageKey);
        incomingByFolder.set(incomingKey, incoming);
        // Le premier snapshot peut être postérieur à minuit. On reconstitue
        // le stock de début de journée en neutralisant les entrées déjà
        // intégrées dans ce snapshot.
        const folder = dashboard.dailyKpis.byFolder.find(
          (item) => item.mailboxId === event.mailboxId && item.folderPath === event.toFolderPath,
        );
        if (folder?.baselineAt && event.occurredAt < folder.baselineAt) {
          const beforeBaseline = incomingBeforeBaselineByFolder.get(incomingKey) ?? new Set<string>();
          beforeBaseline.add(messageKey);
          incomingBeforeBaselineByFolder.set(incomingKey, beforeBaseline);
        }
      }
    }
    if (event.eventType !== 'message_moved' || !event.fromFolderPath || !event.toFolderPath) continue;
    const sourceKey = `${event.mailboxId ?? ''}\u0000${event.fromFolderPath}`;
    const sourceFolder = dashboard.dailyKpis.byFolder.find(
      (item) => item.mailboxId === event.mailboxId && item.folderPath === event.fromFolderPath,
    );
    if (sourceFolder?.baselineAt && event.occurredAt < sourceFolder.baselineAt) {
      const beforeBaseline = outgoingBeforeBaselineByFolder.get(sourceKey) ?? new Set<string>();
      beforeBaseline.add(messageKey);
      outgoingBeforeBaselineByFolder.set(sourceKey, beforeBaseline);
    }

    const source = normalizePath(event.fromFolderPath);
    const destination = normalizePath(event.toFolderPath);
    const isSaisieFlow = /a\s+saisir|to\s+process|pending.*(entry|input)/.test(source)
      && /trait|saisi|processed|completed/.test(destination);
    const isAssociationFlow = /a\s+associer|to\s+associate|pending.*associ/.test(source)
      && /associ/.test(destination);
    if (!isSaisieFlow && !isAssociationFlow) continue;
    const key = `${event.mailboxId ?? ''}\u0000${event.toFolderPath}`;
    const counts = processedByFolder.get(key) ?? { saisie: new Set<string>(), association: new Set<string>() };
    if (isSaisieFlow) counts.saisie.add(messageKey);
    if (isAssociationFlow) counts.association.add(messageKey);
    processedByFolder.set(key, counts);
  }

  const countHeaders = [
    'Entreprise', 'Boîte mail', 'Dossier détecté automatiquement',
    'Stock au départ', 'Entrés depuis', 'Mails saisis', 'Mails associés',
    'Total mails traités (uniques)', 'Stock actuel', 'Sortis du dossier',
    'Date du stock de départ (ISO)',
  ];
  const countRows = dashboard.dailyKpis.byFolder.map((folder) => {
    const key = `${folder.mailboxId}\u0000${folder.folderPath}`;
    const counts = processedByFolder.get(key);
    const saisie = counts?.saisie.size ?? 0;
    const association = counts?.association.size ?? 0;
    const uniqueTotal = new Set([...(counts?.saisie ?? []), ...(counts?.association ?? [])]).size;
    const incoming = incomingByFolder.get(key)?.size ?? 0;
    const enteredBeforeBaseline = incomingBeforeBaselineByFolder.get(key)?.size ?? 0;
    const exitedBeforeBaseline = outgoingBeforeBaselineByFolder.get(key)?.size ?? 0;
    const startOfDayCount = Math.max(0, folder.startCount - enteredBeforeBaseline + exitedBeforeBaseline);
    const exited = Math.max(0, startOfDayCount + incoming - folder.currentCount);
    return [
      folder.companyName,
      folder.mailboxEmail,
      folder.folderPath,
      startOfDayCount,
      incoming,
      saisie,
      association,
      uniqueTotal,
      folder.currentCount,
      exited,
      folder.baselineAt,
    ];
  });

  const requestGroups = buildRequestGroupingSuggestions(movementEvents);
  const requestGroupHeaders = [
    'Groupe proposé', 'Entreprise', 'Boîte mail', 'Expéditeur commun',
    'Objet de référence', 'Nombre de messages', 'Première réception (ISO)',
    'Dernière réception (ISO)', 'Niveau de correspondance', 'Critères concordants',
    'Identifiants Outlook', 'Décision humaine',
  ];
  const requestGroupRows = requestGroups.map((group) => [
    group.groupId,
    group.companyName,
    group.mailboxEmail,
    group.senderEmail,
    group.referenceSubject,
    group.messageCount,
    group.firstReceivedAt,
    group.lastReceivedAt,
    group.confidence,
    group.criteria,
    group.messageIds.join(' | '),
    group.manualReview,
  ]);

  const workbook = createXlsxWorkbook([
    { name: 'Historique', rows: [historyHeaders, ...historyRows] },
    { name: 'Comptages', rows: [countHeaders, ...countRows] },
    { name: 'Demandes candidates', rows: [requestGroupHeaders, ...requestGroupRows] },
  ]);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="tlmail-export-${origin}-${new Date().toISOString().slice(0, 10)}.xlsx"`,
  );
  res.end(workbook);
});

app.get('/api/agents', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const agents = await repo.listAgents(origin);
  res.json({ agents, staleMinutes: repo.getAgentStaleMinutes() });
});

app.post('/api/agents', requireUser, async (req, res) => {
  const parsed = agentRegisterSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Données agent invalides.' });
    return;
  }
  const result = await repo.registerAgent(parsed.data, { allowOverwrite: true });
  res.status(201).json({
    agent: result.agent,
    token: result.token,
  });
});

app.post('/api/agents/:id/rotate-token', requireUser, async (req, res) => {
  const result = await repo.rotateAgentToken(req.params.id);
  if (!result) {
    res.status(404).json({ error: 'Agent introuvable.' });
    return;
  }
  res.json({ token: result.token });
});

app.post('/api/agents/:id/revoke', requireUser, async (req, res) => {
  const ok = await repo.revokeAgent(req.params.id);
  if (!ok) {
    res.status(404).json({ error: 'Agent introuvable.' });
    return;
  }
  res.json({ ok: true });
});

app.get('/api/sync-runs', requireUser, async (req, res) => {
  const origin = parseOrigin(req.query.origin);
  const syncRuns = await repo.listSyncRuns(origin, Number(req.query.limit) || 25);
  res.json({ syncRuns });
});

app.get('/api/settings', requireUser, async (_req, res) => {
  const settings = await repo.getSystemSettings();
  res.json({ settings });
});

if (options.enableDemoTools !== false) {
  app.post('/api/demo/seed', requireUser, async (_req, res) => {
    const result = await seedDemoData(db);
    res.json({ ok: true, ...result });
  });
  
  app.delete('/api/demo/clear', requireUser, async (_req, res) => {
    const result = await clearDemoData(db);
    res.json({ ok: true, ...result });
  });
}

// Gestion d'erreurs API JSON (inclut JSON malformé -> 400)
app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (
    err instanceof SyntaxError &&
    'status' in err &&
    (err as { status?: number }).status === 400
  ) {
    res.status(400).json({ error: 'Corps JSON invalide ou malformé.' });
    return;
  }
  const message = err instanceof Error ? err.message : 'Erreur interne du serveur.';
  console.error('[TLMail API]', message);
  res.status(500).json({ error: 'Erreur interne du serveur.' });
});

// -----------------------------------------------------------------------------
// Montage Vite (dev) ou fichiers statiques compilés (production)
// -----------------------------------------------------------------------------
return app;
}

