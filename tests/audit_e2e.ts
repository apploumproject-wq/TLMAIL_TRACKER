import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SqliteAdapter } from '../server/db/sqlite-adapter.ts';
import { runMigrations } from '../server/db/migrator.ts';
import { TrackingRepository } from '../server/db/repository.ts';
import { clearDemoData, seedDemoData } from '../server/db/demo-seed.ts';
import { escapeCsvCell, hashPassword, sha256Hex, verifyPassword } from '../server/security.ts';

const TMP_DB = './data/audit-e2e.sqlite';

function cleanup() {
  for (const ext of ['', '-wal', '-shm']) {
    const file = TMP_DB + ext;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
}

async function run() {
  cleanup();

  let db = new SqliteAdapter(TMP_DB);
  const firstMigrations = await runMigrations(db);
  assert.ok(firstMigrations.includes('0001_initial.sql'), '0001_initial.sql doit être appliqué');
  assert.ok(firstMigrations.includes('0002_integrity_hardening.sql'), '0002_integrity_hardening.sql doit être appliqué');
  assert.ok(firstMigrations.includes('0004_folder_count_snapshots.sql'), '0004_folder_count_snapshots.sql doit être appliqué');
  const secondMigrations = await runMigrations(db);
  assert.equal(secondMigrations.length, 0, 'Les migrations doivent être idempotentes');

  // 1. Vérifier l'absence de colonnes de corps/pièces jointes dans toute la base
  const tables = await db.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  const forbiddenCols = new Set(['body', 'html_body', 'text_body', 'attachment', 'attachments', 'raw_mime', 'eml']);
  for (const t of tables) {
    const cols = await db.all<{ name: string }>(`PRAGMA table_info("${t.name}")`);
    for (const c of cols) {
      assert.ok(!forbiddenCols.has(c.name.toLowerCase()), `Colonne interdite ${t.name}.${c.name}`);
    }
  }
  const fkState = await db.get<{ foreign_keys: number }>('PRAGMA foreign_keys');
  assert.equal(Number(fkState?.foreign_keys), 1, 'Les clés étrangères doivent être actives');
  console.log('[OK] 1. Schéma, migrations idempotentes, FK actives, 0 colonne corps/PJ');

  let repo = new TrackingRepository(db, TMP_DB);

  // 2. Authentification administrateur atomique & hachage scrypt
  const pwHash = await hashPassword('MotDePasseAudit!2026');
  assert.ok(!pwHash.includes('MotDePasseAudit'), 'Le mot de passe ne doit jamais être stocké en clair');
  assert.equal(await verifyPassword('MotDePasseAudit!2026', pwHash), true);
  assert.equal(await verifyPassword('MauvaisMotDePasse', pwHash), false);

  const setup1 = await repo.setupInitialAdmin({
    email: 'admin@tlmail-test.fr',
    displayName: 'Admin Audit',
    passwordHash: pwHash,
  });
  assert.ok(setup1, 'Premier setup doit réussir');
  const setup2 = await repo.setupInitialAdmin({
    email: 'pirate@evil.test',
    displayName: 'Intruder',
    passwordHash: pwHash,
  });
  assert.equal(setup2, null, 'Second setup doit être refusé');
  const sessionUser = await repo.getUserBySessionToken(setup1.session.token);
  assert.equal(sessionUser?.email, 'admin@tlmail-test.fr');
  console.log('[OK] 2. Setup admin atomique, scrypt et session vérifiée');

  // 3. Étapes 1-2 du scénario : Entreprise & plusieurs boîtes mail
  const company = await repo.createCompany('real', {
    name: 'AVR PLOMBERIE',
    siret: '824 510 392 00018',
    contactName: 'Sophie Martin',
  });
  const mbMain = await repo.createMailbox('real', {
    companyId: company.id,
    email: 'avrplomberie@avrplomberie.fr',
    displayName: 'Direction AVR',
  });
  const mbContact = await repo.createMailbox('real', {
    companyId: company.id,
    email: 'contact@avrplomberie.fr',
    displayName: 'Contact AVR',
  });
  await assert.rejects(
    () => repo.createMailbox('real', { companyId: company.id, email: 'AVRPLOMBERIE@avrplomberie.fr' }),
    /déjà associée/,
    'Unicité email insensible à la casse',
  );
  console.log('[OK] 3. Entreprise et multi-boîtes avec unicité stricte');

  // 4. Étape 3 : Enregistrement agent, protection takeover & hachage token
  const { agent, token } = await repo.registerAgent({
    installationId: 'pc-avr-audit-01',
    hostname: 'PC-ACCUEIL-AVR',
    outlookVersion: 'Outlook Classic 365',
  });
  const rawAgentRow = await db.get<{ token_hash: string }>('SELECT token_hash FROM agents WHERE id = ?', [agent.id]);
  assert.equal(rawAgentRow?.token_hash, sha256Hex(token), 'Le jeton agent doit être stocké haché SHA-256');
  assert.notEqual(rawAgentRow?.token_hash, token);

  await assert.rejects(
    () => repo.registerAgent({ installationId: 'pc-avr-audit-01', hostname: 'HIJACKER' }, { allowOverwrite: false }),
    /déjà enregistré/,
    'Re-enregistrement public sur installationId existant doit être bloqué',
  );

  const authWrongInst = await repo.authenticateAgent(token, 'autre-poste');
  assert.equal(authWrongInst, null, 'Discordance X-Installation-Id doit échouer');
  const authAgent = await repo.authenticateAgent(token, agent.installationId);
  assert.ok(authAgent, 'Authentification agent valide');
  console.log('[OK] 4. Agent enregistré, token haché, anti-takeover et X-Installation-Id vérifiés');

  // 5. Étapes 4-5 : Découverte dossiers imbriqués + sélection/exclusion + config transmise
  const disc = await repo.processDiscovery(authAgent, [
    {
      email: 'avrplomberie@avrplomberie.fr',
      folders: [
        { externalFolderId: 'f-inbox', fullPath: 'Boîte de réception', currentMessageCount: 2 },
        { externalFolderId: 'f-01', fullPath: 'Boîte de réception/01 - Demandes à saisir', currentMessageCount: 0 },
        { externalFolderId: 'f-03', fullPath: 'Boîte de réception/03 - Demandes traitées', currentMessageCount: 0 },
        {
          externalFolderId: 'f-04c',
          fullPath: 'Boîte de réception/04 - Documents associés/04c - Factures',
          currentMessageCount: 1,
        },
        { externalFolderId: 'f-sync', fullPath: 'Problèmes de synchronisation', currentMessageCount: 42 },
        { externalFolderId: 'f-arch', fullPath: 'Archive en ligne', currentMessageCount: 500 },
        { externalFolderId: 'f-draft', fullPath: 'Brouillons', currentMessageCount: 3 },
      ],
    },
    {
      email: 'contact@avrplomberie.fr',
      folders: [{ externalFolderId: 'c-inbox', fullPath: 'Boîte de réception', currentMessageCount: 7 }],
    },
    {
      email: 'inconnue@autre.fr',
      folders: [{ fullPath: 'Boîte de réception', currentMessageCount: 99 }],
    },
  ]);
  assert.deepEqual(disc.detectedMailboxes.sort(), ['avrplomberie@avrplomberie.fr', 'contact@avrplomberie.fr']);
  assert.deepEqual(disc.unmatchedMailboxes, ['inconnue@autre.fr']);

  const allFolders = await repo.listFolders('real', mbMain.id);
  const archFolder = allFolders.find((f) => f.fullPath === 'Archive en ligne')!;
  const syncErrFolder = allFolders.find((f) => f.fullPath === 'Problèmes de synchronisation')!;
  const draftFolder = allFolders.find((f) => f.fullPath === 'Brouillons')!;
  const inboxMain = allFolders.find((f) => f.fullPath === 'Boîte de réception')!;
  const facturesFolder = allFolders.find((f) => f.fullPath.endsWith('04c - Factures'))!;
  assert.equal(archFolder.isMonitored, false, 'Archive en ligne exclue par défaut');
  assert.equal(syncErrFolder.isMonitored, false, 'Dossier technique exclu par défaut');
  assert.equal(facturesFolder.depth, 2, 'Profondeur arborescente correcte');

  // Désactiver Brouillons et vérifier la config retournée à l'agent
  await repo.setFolderMonitored(draftFolder.id, false);
  const cfg = await repo.getAgentConfig('real');
  const mainCfg = cfg.mailboxes.find((m) => m.email === 'avrplomberie@avrplomberie.fr')!;
  assert.ok(mainCfg.excludedFolders.includes('Brouillons'));
  assert.ok(mainCfg.excludedFolders.includes('Archive en ligne'));
  assert.ok(mainCfg.monitoredFolders.includes('Boîte de réception/04 - Documents associés/04c - Factures'));
  console.log('[OK] 5. Découverte imbriquée, exclusions par défaut et GET /api/agent/config actualisé');

  // 6. Étapes 6-9 : Synchronisation initiale, doublons, nouveaux messages, déplacements et re-sync
  const t1 = new Date(Date.now() - 120_000).toISOString();
  const t2 = new Date(Date.now() - 60_000).toISOString();
  const t3 = new Date(Date.now() - 30_000).toISOString();
  const t4 = new Date().toISOString();

  const s1 = await repo.processSync(authAgent, {
    idempotencyKey: 'batch-1',
    mailboxEmail: 'avrplomberie@avrplomberie.fr',
    syncedAt: t1,
    folders: [
      { fullPath: 'Boîte de réception', messageCount: 2 },
      { fullPath: 'Boîte de réception/01 - Demandes à saisir', messageCount: 0 },
      { fullPath: 'Boîte de réception/03 - Demandes traitées', messageCount: 0 },
    ],
    newMessages: [
      {
        internetMessageId: '<msg-001@client.fr>',
        entryId: 'ENTRY-1A',
        fingerprint: 'fp-001',
        folderPath: 'Boîte de réception',
        receivedAt: t1,
        senderEmail: 'client@exemple.fr',
        subject: 'Demande de devis - test metadata',
      },
      {
        internetMessageId: '<msg-002@client.fr>',
        entryId: 'ENTRY-2A',
        fingerprint: 'fp-002',
        folderPath: 'Boîte de réception',
        receivedAt: 'DATE-INVALIDE-NE-DOIT-PAS-CRASHER',
      },
    ],
  });
  assert.equal(s1.duplicate, false);
  assert.equal(s1.newMessagesCount, 2);

  // Rejeu exact du lot 1 (même idempotencyKey)
  const s1Retry = await repo.processSync(authAgent, {
    idempotencyKey: 'batch-1',
    mailboxEmail: 'avrplomberie@avrplomberie.fr',
    syncedAt: t1,
    folders: [{ fullPath: 'Boîte de réception', messageCount: 2 }],
    newMessages: [{ internetMessageId: '<msg-001@client.fr>', entryId: 'ENTRY-1A', folderPath: 'Boîte de réception' }],
  });
  assert.equal(s1Retry.duplicate, true, 'Le rejeu identique doit être ignoré');

  // Rejeu d'un message déjà connu avec une NOUVELLE idempotencyKey -> 0 nouveau message
  const s2 = await repo.processSync(authAgent, {
    idempotencyKey: 'batch-2',
    mailboxEmail: 'avrplomberie@avrplomberie.fr',
    syncedAt: t2,
    folders: [
      { fullPath: 'Boîte de réception', messageCount: 2 },
      { fullPath: 'Boîte de réception/01 - Demandes à saisir', messageCount: 1 },
    ],
    newMessages: [
      // Déjà connu dans le même dossier -> ne doit PAS être recompté
      { internetMessageId: '<msg-002@client.fr>', entryId: 'ENTRY-2A', folderPath: 'Boîte de réception' },
      // Vraiment nouveau
      { internetMessageId: '<msg-003@client.fr>', entryId: 'ENTRY-3A', folderPath: 'Boîte de réception' },
    ],
    movedMessages: [
      // Déplacement explicite (Outlook change l'EntryID)
      {
        internetMessageId: '<msg-001@client.fr>',
        entryId: 'ENTRY-1B',
        fromFolderPath: 'Boîte de réception',
        toFolderPath: 'Boîte de réception/01 - Demandes à saisir',
        movedAt: t2,
      },
    ],
  });
  assert.equal(s2.newMessagesCount, 1, 'Seul msg-003 doit être compté nouveau');
  assert.equal(s2.movedMessagesCount, 1, 'msg-001 déplacé vers 01');

  // Renvoi du MÊME déplacement explicite avec une NOUVELLE idempotencyKey et un movedAt différent -> 0 doublon !
  const s2ReplayMove = await repo.processSync(authAgent, {
    idempotencyKey: 'batch-2-replay-diff-key',
    mailboxEmail: 'avrplomberie@avrplomberie.fr',
    syncedAt: t3,
    movedMessages: [
      {
        internetMessageId: '<msg-001@client.fr>',
        entryId: 'ENTRY-1B',
        fromFolderPath: 'Boîte de réception',
        toFolderPath: 'Boîte de réception/01 - Demandes à saisir',
        movedAt: t3,
      },
    ],
  });
  assert.equal(s2ReplayMove.movedMessagesCount, 0, 'Un déplacement déjà effectif dans le dossier cible ne doit pas être dupliqué');

  // 2ème étape du parcours : 01 -> 03 (rapprochement via internet_message_id avec nouvel EntryID)
  const s3 = await repo.processSync(authAgent, {
    idempotencyKey: 'batch-3',
    mailboxEmail: 'avrplomberie@avrplomberie.fr',
    syncedAt: t4,
    folders: [
      { fullPath: 'Boîte de réception', messageCount: 1 },
      { fullPath: 'Boîte de réception/01 - Demandes à saisir', messageCount: 0 },
      { fullPath: 'Boîte de réception/03 - Demandes traitées', messageCount: 1 },
    ],
    newMessages: [
      {
        internetMessageId: '<msg-001@client.fr>',
        entryId: 'ENTRY-1C',
        folderPath: 'Boîte de réception/03 - Demandes traitées',
      },
    ],
  });
  assert.equal(s3.newMessagesCount, 0, 'Un message déplacé ne doit jamais être compté nouveau');
  assert.equal(s3.movedMessagesCount, 1);

  // Vérification du parcours complet de msg-001
  const journeys = await repo.listMessagesWithJourneys('real', { mailboxId: mbMain.id });
  const msg1 = journeys.find((j) => j.internetMessageId === '<msg-001@client.fr>')!;
  assert.equal(msg1.moveCount, 2);
  assert.equal(msg1.senderEmail, 'client@exemple.fr', 'L’adresse expéditeur doit être persistée pour un nouveau message');
  assert.equal(msg1.subject, 'Demande de devis - test metadata', 'L’objet doit être persisté pour un nouveau message');
  assert.equal(msg1.movements[0].toFolderPath, 'Boîte de réception/01 - Demandes à saisir');
  assert.equal(msg1.movements[1].toFolderPath, 'Boîte de réception/03 - Demandes traitées');
  console.log('[OK] 6. Sync idempotente, anti-doublon mouvements et parcours complet vérifiés');

  // 7. Étape 10 : Cohérence tableau de bord, filtres par dossier/boîte et exclusion boîtes en pause
  const dashAll = await repo.getDashboardData({ origin: 'real', periodDays: 7 });
  assert.equal(dashAll.kpis.totalCompanies, 1);

  // Indicateurs journaliers : premier snapshot comme baseline, entrées uniques,
  // stock actuel et sorties calculées sans interprétation métier.
  const dailyByPath = new Map(dashAll.dailyKpis.byFolder.map((row) => [row.folderPath, row]));
  const dailyInbox = dailyByPath.get('Boîte de réception')!;
  const daily01 = dailyByPath.get('Boîte de réception/01 - Demandes à saisir')!;
  const daily03 = dailyByPath.get('Boîte de réception/03 - Demandes traitées')!;
  assert.ok(dailyInbox, 'La boîte de réception doit avoir un KPI journalier');
  assert.equal(dailyInbox.startCount, 2);
  assert.equal(dailyInbox.incomingToday, 1);
  assert.equal(dailyInbox.currentCount, 1);
  assert.equal(dailyInbox.exitedToday, 2);
  assert.equal(daily01.startCount, 0);
  assert.equal(daily01.incomingToday, 1);
  assert.equal(daily01.currentCount, 0);
  assert.equal(daily01.exitedToday, 1);
  assert.equal(daily03.startCount, 0);
  assert.equal(daily03.incomingToday, 1);
  assert.equal(daily03.currentCount, 1);
  assert.equal(daily03.exitedToday, 0);
  assert.equal(dashAll.kpis.monitoredMailboxes, 2);
  // main: inbox(1) + 01(0) + 03(1) + 04c(1) = 3 | contact: inbox(7) => total 10 (hors Archives 500, tech 42, brouillons 3!)
  assert.equal(dashAll.kpis.totalMessagesCurrent, 10);
  assert.equal(dashAll.kpis.totalTrackedMessages, 3);
  assert.equal(dashAll.kpis.newMessagesInPeriod, 3);
  assert.equal(dashAll.kpis.movedMessagesInPeriod, 2);
  assert.equal(dashAll.kpis.totalEventsInPeriod, 9); // 3 new + 2 moved + 4 sync_completed (s1, s2, s2Replay, s3)

  // Cycle A -> B -> A : un même message ne doit compter qu'une seule entrée unique par dossier,
  // même s'il revient dans le dossier après en être ressorti. La baseline reste celle de s1.
  const t5 = new Date(Date.parse(t4) + 1_000).toISOString();
  const t6 = new Date(Date.parse(t4) + 2_000).toISOString();
  await repo.processSync(authAgent, {
    idempotencyKey: 'batch-4-return-inbox',
    mailboxEmail: 'avrplomberie@avrplomberie.fr',
    syncedAt: t5,
    folders: [
      { fullPath: 'Boîte de réception', messageCount: 2 },
      { fullPath: 'Boîte de réception/01 - Demandes à saisir', messageCount: 0 },
      { fullPath: 'Boîte de réception/03 - Demandes traitées', messageCount: 0 },
    ],
    movedMessages: [{
      internetMessageId: '<msg-001@client.fr>',
      entryId: 'ENTRY-1D',
      fromFolderPath: 'Boîte de réception/03 - Demandes traitées',
      toFolderPath: 'Boîte de réception',
      movedAt: t5,
    }],
  });
  await repo.processSync(authAgent, {
    idempotencyKey: 'batch-5-return-folder03',
    mailboxEmail: 'avrplomberie@avrplomberie.fr',
    syncedAt: t6,
    folders: [
      { fullPath: 'Boîte de réception', messageCount: 1 },
      { fullPath: 'Boîte de réception/01 - Demandes à saisir', messageCount: 0 },
      { fullPath: 'Boîte de réception/03 - Demandes traitées', messageCount: 1 },
    ],
    movedMessages: [{
      internetMessageId: '<msg-001@client.fr>',
      entryId: 'ENTRY-1E',
      fromFolderPath: 'Boîte de réception',
      toFolderPath: 'Boîte de réception/03 - Demandes traitées',
      movedAt: t6,
    }],
  });
  const dashAfterReturn = await repo.getDashboardData({ origin: 'real', periodDays: 7 });
  const returnByPath = new Map(dashAfterReturn.dailyKpis.byFolder.map((row) => [row.folderPath, row]));
  assert.equal(returnByPath.get('Boîte de réception')?.startCount, 2, 'La baseline Inbox ne doit pas être remplacée par les syncs suivantes');
  assert.equal(returnByPath.get('Boîte de réception')?.incomingToday, 2, 'Inbox compte deux messages uniques entrés, pas trois passages');
  assert.equal(returnByPath.get('Boîte de réception/03 - Demandes traitées')?.startCount, 0);
  assert.equal(returnByPath.get('Boîte de réception/03 - Demandes traitées')?.incomingToday, 1, 'Le retour du même message ne doit pas être recompté dans 03');
  assert.equal(returnByPath.get('Boîte de réception/03 - Demandes traitées')?.currentCount, 1);
  console.log('[OK] 7. Cycle A -> B -> A : entrées uniques par dossier et baseline stable');

  // Filtrer par Boîte de réception de mbMain ne doit PAS inclure les compteurs/événements de mbContact
  const dashInboxMain = await repo.getDashboardData({ origin: 'real', folderId: inboxMain.id, periodDays: 7 });
  assert.equal(dashInboxMain.dailyKpis.byFolder.length, 1, 'Le KPI journalier doit respecter le filtre dossier');
  assert.equal(dashInboxMain.dailyKpis.byFolder[0].folderId, inboxMain.id);
  assert.equal(dashInboxMain.kpis.totalMessagesCurrent, 1);
  assert.equal(dashInboxMain.kpis.newMessagesInPeriod, 3);

  // Mettre mbContact en pause -> doit disparaître du totalMessagesCurrent
  await repo.updateMailbox(mbContact.id, { monitoringEnabled: false });
  const dashAfterPause = await repo.getDashboardData({ origin: 'real', periodDays: 7 });
  assert.equal(dashAfterPause.kpis.monitoredMailboxes, 1);
  assert.equal(dashAfterPause.kpis.totalMessagesCurrent, 3);
  console.log('[OK] 7. Dashboard exact : distinction présents / reçus / mouvements / événements + filtre dossier + pause boîte');

  // 8. Isolation démo / réel et blocage association inter-origine
  await seedDemoData(db);
  const demoCompanies = await repo.listCompanies('demo');
  assert.equal(demoCompanies.length, 2);
  await assert.rejects(
    () => repo.updateMailbox(mbMain.id, { companyId: demoCompanies[0].id }),
    /autre origine/,
    'Interdiction de lier une boîte réelle à une entreprise démo',
  );
  const realDashWithDemo = await repo.getDashboardData({ origin: 'real', periodDays: 30 });
  assert.equal(realDashWithDemo.kpis.totalCompanies, 1, 'Aucune donnée démo ne fuit dans le mode réel');

  // 9. Test non-troncature > 500 événements sur le tableau de bord
  await db.transaction(async () => {
    const now = new Date().toISOString();
    for (let i = 0; i < 560; i += 1) {
      await db.run(
        `INSERT INTO events (id, event_type, company_id, mailbox_id, agent_id, summary, occurred_at, data_origin)
         VALUES (?, 'new_message', ?, ?, ?, ?, ?, 'real')`,
        [`bulk_evt_${i}`, company.id, mbMain.id, agent.id, `Test volume ${i}`, now],
      );
    }
  });
  const dashLarge = await repo.getDashboardData({ origin: 'real', periodDays: 7 });
  assert.equal(dashLarge.kpis.newMessagesInPeriod, 563, 'Les agrégats SQL ne doivent pas tronquer à 500 événements');
  await db.run(`DELETE FROM events WHERE id LIKE 'bulk_evt_%'`);

  // 10. Test injection SQL dans search & neutralisation formule CSV
  const sqli = await repo.listEvents({ origin: 'real', search: `' OR 1=1 --` });
  assert.equal(sqli.length, 0, 'Injection SQL neutralisée par requête paramétrée');
  assert.equal(escapeCsvCell('=CMD|"/C calc"!A0'), `"'=CMD|""/C calc""!A0"`);
  assert.equal(escapeCsvCell('+1+2'), `"'+1+2"`);

  // 11. Nettoyage démo et persistance après fermeture/réouverture SQLite
  await clearDemoData(db);
  await db.close();

  db = new SqliteAdapter(TMP_DB);
  await runMigrations(db);
  repo = new TrackingRepository(db, TMP_DB);
  const afterRestartDash = await repo.getDashboardData({ origin: 'real', periodDays: 7 });
  assert.equal(afterRestartDash.kpis.totalCompanies, 1);
  assert.equal(afterRestartDash.kpis.totalMessagesCurrent, 3);
  assert.equal(afterRestartDash.kpis.newMessagesInPeriod, 3);
  assert.equal(afterRestartDash.kpis.movedMessagesInPeriod, 4);
  const afterRestartDemo = await repo.getDashboardData({ origin: 'demo', periodDays: 7 });
  assert.equal(afterRestartDemo.kpis.totalCompanies, 0);
  await db.close();

  cleanup();
  console.log('[OK] 8-11. Isolation démo, non-troncature >500 événements, anti-SQLi, CSV safe, persistance redémarrage');
  console.log('\nTOUS LES TESTS D’AUDIT ONT RÉUSSI.');
}

run().catch((err) => {
  console.error('ÉCHEC TEST AUDIT:', err);
  cleanup();
  process.exit(1);
});
