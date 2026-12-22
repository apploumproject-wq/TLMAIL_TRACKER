/**
 * Tests d'intégration HTTP complets contre une instance serveur Express isolée
 * (base SQLite temporaire `./data/http-audit.sqlite` supprimée en fin de test).
 *
 * Vérifie les 5 endpoints de l'Agent Windows, l'authentification, les erreurs,
 * la protection des contenus (refus corps/PJ), l'idempotence, la révocation,
 * l'export CSV sécurisé et l'exactitude du tableau de bord.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PORT = 3099;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TEST_DB_PATH = path.resolve(process.cwd(), 'data', 'http-audit.sqlite');

function cleanupDb(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${dbPath}${suffix}`;
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }
}

async function waitForHealth(timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // Serveur en cours de démarrage
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Délai dépassé : le serveur de test HTTP ne répond pas sur /api/health.');
}

async function stopServer(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function startServer(extraEnv: Record<string, string | undefined>): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(PORT),
    DB_PATH: TEST_DB_PATH,
    ...extraEnv,
  };
  if (extraEnv.AGENT_ENROLLMENT_KEY === undefined) {
    delete env.AGENT_ENROLLMENT_KEY;
  }
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return child;
}

async function apiJson<T = Record<string, unknown>>(
  route: string,
  options: RequestInit = {},
): Promise<{ status: number; body: T; text: string; headers: Headers }> {
  const res = await fetch(`${BASE_URL}${route}`, options);
  const text = await res.text();
  let body = {} as T;
  try {
    body = text ? (JSON.parse(text) as T) : ({} as T);
  } catch {
    body = {} as T;
  }
  return { status: res.status, body, text, headers: res.headers };
}

async function run(): Promise<void> {
  cleanupDb(TEST_DB_PATH);
  let child: ChildProcess | null = null;
  let passed = 0;

  const check = (label: string) => {
    passed += 1;
    console.log(`[OK] ${label}`);
  };

  try {
    // -------------------------------------------------------------------------
    // Phase 1 : serveur sans AGENT_ENROLLMENT_KEY (vérifie anti-takeover public)
    // -------------------------------------------------------------------------
    child = startServer({ AGENT_ENROLLMENT_KEY: undefined });
    await waitForHealth();

    // 1. Health + routes privées refusées sans auth
    const health = await apiJson<{ status: string; database: string }>('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.status, 'ok');
    assert.equal(health.body.database, 'sqlite');

    for (const privRoute of ['/api/dashboard', '/api/companies', '/api/agent/config', '/api/agent/status']) {
      const r = await apiJson(privRoute);
      assert.equal(r.status, 401, `${privRoute} doit renvoyer 401 sans jeton`);
    }
    check('1. /api/health (200) et routes privées protégées (401 sans jeton)');

    // 2. Setup admin initial + rejet rejeu (409) + login erroné (401) + login valide (200)
    const setupRes = await apiJson<{ token: string; user: { email: string; role: string } }>('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@tlmail-http.test',
        displayName: 'Admin HTTP',
        password: 'AuditPassword!2026',
      }),
    });
    assert.equal(setupRes.status, 201);
    assert.ok(setupRes.body.token);

    const setupReplay = await apiJson('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'attacker@tlmail-http.test',
        displayName: 'Attacker',
        password: 'AttackerPassword!99',
      }),
    });
    assert.equal(setupReplay.status, 409);

    const badLogin = await apiJson('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@tlmail-http.test', password: 'WrongPassword' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await apiJson<{ token: string }>('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@tlmail-http.test', password: 'AuditPassword!2026' }),
    });
    assert.equal(goodLogin.status, 200);
    const adminToken = goodLogin.body.token;
    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    };
    check('2. Setup admin (201), rejeu bloqué (409), login invalide (401) et valide (200)');

    // 3. Entreprise + boîtes mail (et unicité 409)
    const companyRes = await apiJson<{ company: { id: string; name: string } }>('/api/companies', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: '=HYPERLINK("http://evil.test","AVR HTTP")',
        siret: '12345678901234',
        contactEmail: 'dir@avr-http.test',
      }),
    });
    assert.equal(companyRes.status, 201);
    const companyId = companyRes.body.company.id;

    const mbRes = await apiJson<{ mailbox: { id: string; email: string } }>('/api/mailboxes', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        companyId,
        email: 'contact@avr-http.test',
        displayName: 'Contact AVR',
      }),
    });
    assert.equal(mbRes.status, 201);
    const mailboxId = mbRes.body.mailbox.id;

    const mbDup = await apiJson('/api/mailboxes', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        companyId,
        email: 'CONTACT@AVR-HTTP.TEST',
      }),
    });
    assert.equal(mbDup.status, 409);
    check('3. Création entreprise (201), boîte mail (201) et rejet doublon (409)');

    // 4. POST /api/agent/register + anti-takeover public (409)
    const regRes = await apiJson<{
      installationId: string;
      token: string;
      agent: { id: string };
    }>('/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: 'win-http-audit-01',
        hostname: 'PC-COMPTA-HTTP',
        displayName: 'Poste Compta HTTP',
        windowsUser: 'compta',
        outlookVersion: 'Outlook 2021',
        agentVersion: '1.0.0',
      }),
    });
    assert.equal(regRes.status, 201);
    const agentToken = regRes.body.token;
    const agentId = regRes.body.agent.id;
    const agentHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${agentToken}`,
      'X-Installation-Id': 'win-http-audit-01',
    };

    const takeoverRes = await apiJson('/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: 'win-http-audit-01',
        hostname: 'PC-PIRATE',
      }),
    });
    assert.equal(takeoverRes.status, 409);
    check('4. POST /api/agent/register (201) et blocage prise de contrôle publique (409)');

    // 5. GET /api/agent/config (401 mauvais jeton, 401 mauvais X-Installation-Id, 200 valide)
    const badAgentToken = await apiJson('/api/agent/config', {
      headers: { Authorization: 'Bearer mauvais-jeton', 'X-Installation-Id': 'win-http-audit-01' },
    });
    assert.equal(badAgentToken.status, 401);

    const badInstallId = await apiJson('/api/agent/config', {
      headers: { Authorization: `Bearer ${agentToken}`, 'X-Installation-Id': 'autre-machine' },
    });
    assert.equal(badInstallId.status, 401);

    const cfgBefore = await apiJson<{
      mailboxes: Array<{ email: string; monitoredFolders: string[]; excludedFolders: string[] }>;
    }>('/api/agent/config', { headers: agentHeaders });
    assert.equal(cfgBefore.status, 200);
    assert.equal(cfgBefore.body.mailboxes.length, 1);
    assert.equal(cfgBefore.body.mailboxes[0].email, 'contact@avr-http.test');
    check('5. GET /api/agent/config (401 jeton/ID invalides, 200 valide)');

    // 6. POST /api/agent/discovery (400 avec champs interdits body/attachments, 200 valide)
    const badDisc = await apiJson('/api/agent/discovery', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({
        mailboxes: [
          {
            email: 'contact@avr-http.test',
            folders: [{ fullPath: 'Boîte de réception', bodyPreview: 'confidentiel' }],
          },
        ],
      }),
    });
    assert.equal(badDisc.status, 400);

    const discRes = await apiJson<{ ok: boolean; foldersProcessed: number }>('/api/agent/discovery', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({
        mailboxes: [
          {
            email: 'contact@avr-http.test',
            folders: [
              { fullPath: 'Boîte de réception', currentMessageCount: 2 },
              { fullPath: 'Boîte de réception/01 - Demandes à saisir', currentMessageCount: 1 },
              { fullPath: 'Boîte de réception/03 - Demandes traitées', currentMessageCount: 0 },
              { fullPath: 'Courrier indésirable', currentMessageCount: 5 },
            ],
          },
        ],
      }),
    });
    assert.equal(discRes.status, 200);
    assert.equal(discRes.body.foldersProcessed, 4);

    // Modifier surveillance dossier via PATCH /api/folders/:id et vérifier /api/agent/config
    const foldersRes = await apiJson<{ folders: Array<{ id: string; fullPath: string; isMonitored: boolean }> }>(
      `/api/folders?mailboxId=${encodeURIComponent(mailboxId)}`,
      { headers: adminHeaders },
    );
    assert.equal(foldersRes.status, 200);
    const spamFolder = foldersRes.body.folders.find((f) => f.fullPath === 'Courrier indésirable');
    assert.ok(spamFolder);
    assert.equal(spamFolder.isMonitored, false);

    const inboxFolder = foldersRes.body.folders.find((f) => f.fullPath === 'Boîte de réception');
    assert.ok(inboxFolder);
    const patchInbox = await apiJson(`/api/folders/${inboxFolder.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ isMonitored: false }),
    });
    assert.equal(patchInbox.status, 200);

    const cfgAfter = await apiJson<{
      mailboxes: Array<{ email: string; monitoredFolders: string[]; excludedFolders: string[] }>;
    }>('/api/agent/config', { headers: agentHeaders });
    assert.equal(cfgAfter.status, 200);
    assert.ok(cfgAfter.body.mailboxes[0].excludedFolders.includes('Boîte de réception'));
    assert.ok(cfgAfter.body.mailboxes[0].excludedFolders.includes('Courrier indésirable'));
    assert.ok(cfgAfter.body.mailboxes[0].monitoredFolders.includes('Boîte de réception/01 - Demandes à saisir'));

    // Réactiver Boîte de réception pour le scénario sync
    await apiJson(`/api/folders/${inboxFolder.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ isMonitored: true }),
    });
    check('6. POST /api/agent/discovery (400 champ interdit, 200 valide) et propagation config');

    // 7. POST /api/agent/sync : JSON malformé (400), body/attachments (400), non associée (202), nominal (200), rejeu idempotent (200), déplacement + rejeu
    const malformedJson = await apiJson('/api/agent/sync', {
      method: 'POST',
      headers: agentHeaders,
      body: '{invalid json',
    });
    assert.equal(malformedJson.status, 400);

    const forbiddenBody = await apiJson('/api/agent/sync', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({
        mailboxEmail: 'contact@avr-http.test',
        newMessages: [{ folderPath: 'Boîte de réception', body: 'SECRET' }],
      }),
    });
    assert.equal(forbiddenBody.status, 400);

    const forbiddenAttachment = await apiJson('/api/agent/sync', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({
        mailboxEmail: 'contact@avr-http.test',
        newMessages: [{ folderPath: 'Boîte de réception', attachments: [{ name: 'facture.pdf' }] }],
      }),
    });
    assert.equal(forbiddenAttachment.status, 400);

    const unmatched = await apiJson<{ ok: boolean; matched: boolean }>('/api/agent/sync', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({
        idempotencyKey: 'http-unmatched-1',
        mailboxEmail: 'inconnue@autre-client.test',
        folders: [{ fullPath: 'Boîte de réception', messageCount: 1 }],
      }),
    });
    assert.equal(unmatched.status, 202);
    assert.equal(unmatched.body.matched, false);

    const syncPayload = {
      idempotencyKey: 'http-sync-batch-001',
      mailboxEmail: 'contact@avr-http.test',
      folders: [
        { fullPath: 'Boîte de réception', messageCount: 2 },
        { fullPath: 'Boîte de réception/01 - Demandes à saisir', messageCount: 1 },
        { fullPath: 'Boîte de réception/03 - Demandes traitées', messageCount: 0 },
      ],
      newMessages: [
        {
          internetMessageId: '<http-msg-1@avr-http.test>',
          folderPath: 'Boîte de réception',
          receivedAt: new Date().toISOString(),
        },
        {
          internetMessageId: '<http-msg-2@avr-http.test>',
          folderPath: 'Boîte de réception/01 - Demandes à saisir',
          receivedAt: new Date().toISOString(),
        },
      ],
    };
    const sync1 = await apiJson<{ duplicate: boolean; newMessagesCount: number; syncRunId: string }>('/api/agent/sync', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify(syncPayload),
    });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.body.duplicate, false);
    assert.equal(sync1.body.newMessagesCount, 2);

    const syncReplay = await apiJson<{ duplicate: boolean; newMessagesCount: number; syncRunId: string }>('/api/agent/sync', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify(syncPayload),
    });
    assert.equal(syncReplay.status, 200);
    assert.equal(syncReplay.body.duplicate, true);
    assert.equal(syncReplay.body.syncRunId, sync1.body.syncRunId);
    assert.equal(syncReplay.body.newMessagesCount, 2);

    // Déplacement + rejeu avec nouvelle clé d'idempotence (ne doit pas créer de doublon)
    const movedAt = new Date().toISOString();
    const movePayload = {
      idempotencyKey: 'http-move-batch-001',
      mailboxEmail: 'contact@avr-http.test',
      folders: [
        { fullPath: 'Boîte de réception', messageCount: 2 },
        { fullPath: 'Boîte de réception/01 - Demandes à saisir', messageCount: 0 },
        { fullPath: 'Boîte de réception/03 - Demandes traitées', messageCount: 1 },
      ],
      movedMessages: [
        {
          internetMessageId: '<http-msg-2@avr-http.test>',
          fromFolderPath: 'Boîte de réception/01 - Demandes à saisir',
          toFolderPath: 'Boîte de réception/03 - Demandes traitées',
          movedAt,
        },
      ],
    };
    const move1 = await apiJson<{ movedMessagesCount: number }>('/api/agent/sync', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify(movePayload),
    });
    assert.equal(move1.status, 200);
    assert.equal(move1.body.movedMessagesCount, 1);

    const moveReplayNewKey = await apiJson<{ movedMessagesCount: number; duplicate: boolean }>('/api/agent/sync', {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({ ...movePayload, idempotencyKey: 'http-move-batch-002' }),
    });
    assert.equal(moveReplayNewKey.status, 200);
    assert.equal(moveReplayNewKey.body.duplicate, false);
    assert.equal(moveReplayNewKey.body.movedMessagesCount, 0);
    check('7. POST /api/agent/sync (400 JSON/body/PJ, 202 non associée, 200 idempotent, 0 doublon move)');

    // 8. GET /api/agent/status + GET /api/dashboard + GET /api/events/export (CSV safe)
    const statusRes = await apiJson<{ ok: boolean; agent: { installationId: string; computedStatus: string } }>(
      '/api/agent/status',
      { headers: agentHeaders },
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.agent.installationId, 'win-http-audit-01');
    assert.equal(statusRes.body.agent.computedStatus, 'online');

    const dashRes = await apiJson<{
      kpis: {
        activeCompanies: number;
        monitoredMailboxes: number;
        totalMessagesCurrent: number;
        totalTrackedMessages: number;
        newMessagesInPeriod: number;
        movedMessagesInPeriod: number;
        totalEventsInPeriod: number;
        connectedAgents: number;
      };
    }>('/api/dashboard?origin=real&periodDays=7', { headers: adminHeaders });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.kpis.activeCompanies, 1);
    assert.equal(dashRes.body.kpis.monitoredMailboxes, 1);
    assert.equal(dashRes.body.kpis.totalMessagesCurrent, 3);
    assert.equal(dashRes.body.kpis.totalTrackedMessages, 2);
    assert.equal(dashRes.body.kpis.newMessagesInPeriod, 2);
    assert.equal(dashRes.body.kpis.movedMessagesInPeriod, 1);
    assert.equal(dashRes.body.kpis.connectedAgents, 1);

    const csvRawRes = await fetch(`${BASE_URL}/api/events/export?origin=real`, { headers: adminHeaders });
    assert.equal(csvRawRes.status, 200);
    const csvBytes = new Uint8Array(await csvRawRes.arrayBuffer());
    assert.ok(
      csvBytes.length >= 3 && csvBytes[0] === 0xef && csvBytes[1] === 0xbb && csvBytes[2] === 0xbf,
      'BOM UTF-8 requis (EF BB BF)',
    );
    const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
    assert.ok(csvText.includes("'=HYPERLINK("), 'Formule CSV neutralisée avec apostrophe');
    check('8. GET /api/agent/status (200), KPIs /api/dashboard exacts, export CSV neutralisé');

    // 9. Révocation agent : /api/agent/status -> 401 et re-register public -> 403
    const revokeRes = await apiJson(`/api/agents/${agentId}/revoke`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(revokeRes.status, 200);

    const statusRevoked = await apiJson('/api/agent/status', { headers: agentHeaders });
    assert.equal(statusRevoked.status, 401);

    const reregRevoked = await apiJson('/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        installationId: 'win-http-audit-01',
        hostname: 'PC-COMPTA-HTTP',
      }),
    });
    assert.equal(reregRevoked.status, 409);
    check('9. Révocation agent : /api/agent/status (401) et ré-enregistrement public bloqué (409)');

    // 10. Arrêt et redémarrage du serveur AVEC AGENT_ENROLLMENT_KEY pour vérifier persistance & contrôle clé
    await stopServer(child);
    child = startServer({ AGENT_ENROLLMENT_KEY: 'cle-enrolement-test-2026' });
    await waitForHealth();

    const persistedLogin = await apiJson<{ token: string }>('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@tlmail-http.test', password: 'AuditPassword!2026' }),
    });
    assert.equal(persistedLogin.status, 200);

    const dashAfterRestart = await apiJson<{ kpis: { totalMessagesCurrent: number; newMessagesInPeriod: number; movedMessagesInPeriod: number } }>(
      '/api/dashboard?origin=real&periodDays=7',
      { headers: { Authorization: `Bearer ${persistedLogin.body.token}` } },
    );
    assert.equal(dashAfterRestart.status, 200);
    assert.equal(dashAfterRestart.body.kpis.totalMessagesCurrent, 3);
    assert.equal(dashAfterRestart.body.kpis.newMessagesInPeriod, 2);
    assert.equal(dashAfterRestart.body.kpis.movedMessagesInPeriod, 1);

    const missingKeyReg = await apiJson('/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ installationId: 'win-http-audit-02', hostname: 'PC-NEW' }),
    });
    assert.equal(missingKeyReg.status, 401);

    const validKeyReg = await apiJson<{ token: string }>('/api/agent/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Enrollment-Key': 'cle-enrolement-test-2026',
      },
      body: JSON.stringify({ installationId: 'win-http-audit-02', hostname: 'PC-NEW' }),
    });
    assert.equal(validKeyReg.status, 201);
    assert.ok(validKeyReg.body.token);
    check('10. Persistance après redémarrage serveur et protection X-Enrollment-Key (401/201)');

    console.log(`\nTOUS LES ${passed} TESTS HTTP DE BOUT EN BOUT ONT RÉUSSI.`);
  } finally {
    await stopServer(child);
    cleanupDb(TEST_DB_PATH);
  }
}

run().catch((err) => {
  console.error('[ECHEC HTTP AUDIT]', err);
  process.exit(1);
});
