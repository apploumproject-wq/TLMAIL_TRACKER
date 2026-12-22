import type { DatabaseAdapter } from './adapter.ts';
import { classifyFolder } from './folder-classifier.ts';
import { generateId, sha256Hex } from '../security.ts';

function isoMinutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

export async function clearDemoData(db: DatabaseAdapter): Promise<{ deletedCompanies: number }> {
  const existing = await db.get<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM companies WHERE data_origin = 'demo'`,
  );
  await db.transaction(async () => {
    await db.run(`DELETE FROM events WHERE data_origin = 'demo'`);
    await db.run(`DELETE FROM sync_runs WHERE data_origin = 'demo'`);
    await db.run(`DELETE FROM message_movements WHERE data_origin = 'demo'`);
    await db.run(`DELETE FROM tracked_messages WHERE data_origin = 'demo'`);
    await db.run(`DELETE FROM folders WHERE data_origin = 'demo'`);
    await db.run(`DELETE FROM mailboxes WHERE data_origin = 'demo'`);
    await db.run(`DELETE FROM agents WHERE data_origin = 'demo'`);
    await db.run(`DELETE FROM companies WHERE data_origin = 'demo'`);
  });
  return { deletedCompanies: Number(existing?.cnt ?? 0) };
}

export async function seedDemoData(db: DatabaseAdapter): Promise<{ alreadySeeded: boolean }> {
  const existing = await db.get<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM companies WHERE data_origin = 'demo'`,
  );
  if (Number(existing?.cnt ?? 0) > 0) {
    return { alreadySeeded: true };
  }

  const now = new Date().toISOString();

  await db.transaction(async () => {
    // 1. Agents de démonstration
    const agent1Id = 'demo_ag_avr_01';
    const agent2Id = 'demo_ag_batinord_01';

    await db.run(
      `INSERT INTO agents (
        id, installation_id, hostname, display_name, windows_user, outlook_version, agent_version,
        token_hash, status, last_seen_at, last_sync_at, detected_mailbox_count, total_sync_count,
        data_origin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'demo', ?, ?)`,
      [
        agent1Id,
        'demo-inst-avr-pc01',
        'PC-ACCUEIL-AVR',
        'Poste Accueil AVR',
        's.martin',
        'Outlook Classic 365 (2410)',
        '1.2.0',
        sha256Hex('demo-placeholder-not-usable-1'),
        'online',
        isoMinutesAgo(6),
        isoMinutesAgo(8),
        3,
        42,
        isoMinutesAgo(60 * 24 * 12),
        isoMinutesAgo(6),
      ],
    );

    await db.run(
      `INSERT INTO agents (
        id, installation_id, hostname, display_name, windows_user, outlook_version, agent_version,
        token_hash, status, last_seen_at, last_sync_at, detected_mailbox_count, total_sync_count,
        data_origin, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'demo', ?, ?)`,
      [
        agent2Id,
        'demo-inst-bn-pc04',
        'PC-COMPTA-BN',
        'Poste Comptabilité BatiNord',
        'c.leroy',
        'Outlook Classic 2021',
        '1.1.4',
        sha256Hex('demo-placeholder-not-usable-2'),
        'idle',
        isoMinutesAgo(185),
        isoMinutesAgo(190),
        2,
        19,
        isoMinutesAgo(60 * 24 * 20),
        isoMinutesAgo(185),
      ],
    );

    // 2. Entreprises de démonstration
    const avrId = 'demo_co_avr';
    const bnId = 'demo_co_batinord';

    await db.run(
      `INSERT INTO companies (id, name, siret, contact_name, contact_email, notes, is_active, data_origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'demo', ?, ?)`,
      [
        avrId,
        'AVR PLOMBERIE',
        '824 510 392 00018',
        'Sophie Martin',
        'contact@avrplomberie.fr',
        'Exemple de démonstration basé sur le workflow devis / commandes / factures.',
        isoMinutesAgo(60 * 24 * 30),
        now,
      ],
    );

    await db.run(
      `INSERT INTO companies (id, name, siret, contact_name, contact_email, notes, is_active, data_origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'demo', ?, ?)`,
      [
        bnId,
        'BatiNord Électricité',
        '791 304 881 00024',
        'Claire Leroy',
        'accueil@batinord-elec.fr',
        'Entreprise fictive de démonstration pour comparer les volumes multi-clients.',
        isoMinutesAgo(60 * 24 * 22),
        now,
      ],
    );

    // 3. Boîtes mail
    const mAvrMain = 'demo_mb_avr_main';
    const mAvrContact = 'demo_mb_avr_contact';
    const mAvrCompta = 'demo_mb_avr_compta';
    const mBnAccueil = 'demo_mb_bn_accueil';
    const mBnFactures = 'demo_mb_bn_factures';

    const mailboxes: Array<[string, string, string, string, string, string, string]> = [
      [mAvrMain, avrId, 'avrplomberie@avrplomberie.fr', 'AVR Direction', 'detected', agent1Id, isoMinutesAgo(8)],
      [mAvrContact, avrId, 'contact@avrplomberie.fr', 'AVR Contact', 'detected', agent1Id, isoMinutesAgo(11)],
      [mAvrCompta, avrId, 'comptabilite@avrplomberie.fr', 'AVR Comptabilité', 'detected', agent1Id, isoMinutesAgo(14)],
      [mBnAccueil, bnId, 'accueil@batinord-elec.fr', 'BatiNord Accueil', 'detected', agent2Id, isoMinutesAgo(190)],
      [mBnFactures, bnId, 'factures@batinord-elec.fr', 'BatiNord Factures', 'pending', agent2Id, isoMinutesAgo(320)],
    ];

    for (const [id, companyId, email, displayName, detection, agentId, lastSync] of mailboxes) {
      await db.run(
        `INSERT INTO mailboxes (
          id, company_id, email, display_name, detection_status, monitoring_enabled,
          last_sync_at, last_agent_id, data_origin, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'demo', ?, ?)`,
        [id, companyId, email, displayName, detection, lastSync, agentId, isoMinutesAgo(60 * 24 * 20), lastSync],
      );
    }

    // 4. Arborescence fidèle pour avrplomberie@avrplomberie.fr
    const folderIds = new Map<string, string>();
    const insertFolder = async (
      mailboxId: string,
      fullPath: string,
      count: number,
      explicitMonitored?: boolean,
      lastCounted = isoMinutesAgo(8),
    ) => {
      const segments = fullPath.split('/');
      const name = segments[segments.length - 1];
      const depth = segments.length - 1;
      const parentPath = segments.length > 1 ? segments.slice(0, -1).join('/') : null;
      const parentId = parentPath ? (folderIds.get(`${mailboxId}|${parentPath}`) ?? null) : null;
      const cls = classifyFolder(fullPath, name);
      const id = generateId('demo_fld');
      const isMonitored = explicitMonitored !== undefined ? explicitMonitored : cls.defaultMonitored;

      await db.run(
        `INSERT INTO folders (
          id, mailbox_id, parent_folder_id, external_folder_id, name, full_path, depth,
          is_technical, is_archive, is_monitored, current_message_count, last_counted_at,
          data_origin, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'demo', ?, ?)`,
        [
          id,
          mailboxId,
          parentId,
          `ext-${id}`,
          name,
          fullPath,
          depth,
          cls.isTechnical ? 1 : 0,
          cls.isArchive ? 1 : 0,
          isMonitored ? 1 : 0,
          count,
          lastCounted,
          isoMinutesAgo(60 * 24 * 12),
          lastCounted,
        ],
      );
      folderIds.set(`${mailboxId}|${fullPath}`, id);
      return id;
    };

    const avrMainFolders: Array<[string, number, boolean?]> = [
      ['Boîte de réception', 24, true],
      ['Boîte de réception/Recouvrement', 7, true],
      ['Boîte de réception/01 - Demandes à saisir', 18, true],
      ['Boîte de réception/02 - Documents à associer', 12, true],
      ['Boîte de réception/03 - Demandes traitées', 94, true],
      ['Boîte de réception/04 - Documents associés', 6, true],
      ['Boîte de réception/04 - Documents associés/04a - Devis', 41, true],
      ['Boîte de réception/04 - Documents associés/04b - Commandes', 29, true],
      ['Boîte de réception/04 - Documents associés/04c - Factures', 52, true],
      ['Boîte de réception/04 - Documents associés/04c - Factures/En attente', 14, true],
      ['Boîte de réception/04 - Documents associés/04c - Factures/En attente 2ème passage', 5, true],
      ['Éléments envoyés', 112, true],
      ['Brouillons', 4, false],
      ['Éléments supprimés', 38, false],
      ['Problèmes de synchronisation', 11, false],
      ['Archive en ligne', 460, false],
    ];

    for (const [path, count, monitored] of avrMainFolders) {
      await insertFolder(mAvrMain, path, count, monitored);
    }

    const avrContactFolders: Array<[string, number, boolean?]> = [
      ['Boîte de réception', 19, true],
      ['Boîte de réception/01 - Demandes à saisir', 11, true],
      ['Boîte de réception/03 - Demandes traitées', 63, true],
      ['Éléments envoyés', 54, true],
      ['Brouillons', 2, false],
      ['Courrier indésirable', 17, false],
    ];
    for (const [path, count, monitored] of avrContactFolders) {
      await insertFolder(mAvrContact, path, count, monitored, isoMinutesAgo(11));
    }

    const avrComptaFolders: Array<[string, number, boolean?]> = [
      ['Boîte de réception', 16, true],
      ['Boîte de réception/Factures fournisseurs', 33, true],
      ['Boîte de réception/Relances', 8, true],
      ['Boîte de réception/Validées', 71, true],
      ['Éléments envoyés', 49, true],
      ['Archive en ligne', 210, false],
    ];
    for (const [path, count, monitored] of avrComptaFolders) {
      await insertFolder(mAvrCompta, path, count, monitored, isoMinutesAgo(14));
    }

    const bnAccueilFolders: Array<[string, number, boolean?]> = [
      ['Boîte de réception', 15, true],
      ['Boîte de réception/Devis en cours', 22, true],
      ['Boîte de réception/Dossiers clos', 48, true],
      ['Éléments envoyés', 37, true],
      ['Problèmes de synchronisation', 3, false],
    ];
    for (const [path, count, monitored] of bnAccueilFolders) {
      await insertFolder(mBnAccueil, path, count, monitored, isoMinutesAgo(190));
    }

    // 5. Messages suivis avec parcours vérifiés (sans corps ni pièces jointes)
    const journeys: Array<{
      id: string;
      companyId: string;
      mailboxId: string;
      inetId: string;
      receivedAgo: number;
      path: Array<{ folder: string; ago: number; method: string }>;
    }> = [
      {
        id: 'demo_msg_01',
        companyId: avrId,
        mailboxId: mAvrMain,
        inetId: '<msg-20261221-01@exemple-fournisseur.fr>',
        receivedAgo: 60 * 28,
        path: [
          { folder: 'Boîte de réception', ago: 60 * 28, method: 'internet_message_id' },
          { folder: 'Boîte de réception/01 - Demandes à saisir', ago: 60 * 20, method: 'internet_message_id' },
          { folder: 'Boîte de réception/03 - Demandes traitées', ago: 60 * 2, method: 'internet_message_id' },
        ],
      },
      {
        id: 'demo_msg_02',
        companyId: avrId,
        mailboxId: mAvrMain,
        inetId: '<msg-20261221-08@client-lyon.fr>',
        receivedAgo: 60 * 52,
        path: [
          { folder: 'Boîte de réception', ago: 60 * 52, method: 'internet_message_id' },
          { folder: 'Boîte de réception/02 - Documents à associer', ago: 60 * 35, method: 'internet_message_id' },
          {
            folder: 'Boîte de réception/04 - Documents associés/04c - Factures/En attente',
            ago: 60 * 15,
            method: 'explicit_move',
          },
          {
            folder: 'Boîte de réception/04 - Documents associés/04c - Factures/En attente 2ème passage',
            ago: 45,
            method: 'internet_message_id',
          },
        ],
      },
      {
        id: 'demo_msg_03',
        companyId: avrId,
        mailboxId: mAvrMain,
        inetId: '<msg-20261222-14@grossiste-sanitaire.fr>',
        receivedAgo: 60 * 12,
        path: [
          { folder: 'Boîte de réception', ago: 60 * 12, method: 'internet_message_id' },
          { folder: 'Boîte de réception/01 - Demandes à saisir', ago: 60 * 5, method: 'internet_message_id' },
        ],
      },
      {
        id: 'demo_msg_04',
        companyId: avrId,
        mailboxId: mAvrContact,
        inetId: '<msg-20261220-22@syndic-nord.fr>',
        receivedAgo: 60 * 65,
        path: [
          { folder: 'Boîte de réception', ago: 60 * 65, method: 'internet_message_id' },
          { folder: 'Boîte de réception/01 - Demandes à saisir', ago: 60 * 50, method: 'entry_id' },
          { folder: 'Boîte de réception/03 - Demandes traitées', ago: 60 * 10, method: 'internet_message_id' },
        ],
      },
      {
        id: 'demo_msg_05',
        companyId: bnId,
        mailboxId: mBnAccueil,
        inetId: '<msg-20261219-09@architecte-lille.fr>',
        receivedAgo: 60 * 78,
        path: [
          { folder: 'Boîte de réception', ago: 60 * 78, method: 'internet_message_id' },
          { folder: 'Boîte de réception/Devis en cours', ago: 60 * 24, method: 'internet_message_id' },
        ],
      },
    ];

    for (const j of journeys) {
      const first = j.path[0];
      const last = j.path[j.path.length - 1];
      const lastFolderId = folderIds.get(`${j.mailboxId}|${last.folder}`);
      if (!lastFolderId) continue;

      const mailboxEmail =
        mailboxes.find((mb) => mb[0] === j.mailboxId)?.[2] ?? '';

      await db.run(
        `INSERT INTO tracked_messages (
          id, mailbox_id, internet_message_id, entry_id, fingerprint, current_folder_id,
          received_at, first_seen_at, last_moved_at, last_seen_at, is_present, data_origin
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'demo')`,
        [
          j.id,
          j.mailboxId,
          j.inetId,
          `00000000ENTRY_${j.id}`,
          sha256Hex(j.inetId).slice(0, 24),
          lastFolderId,
          isoMinutesAgo(j.receivedAgo),
          isoMinutesAgo(first.ago),
          j.path.length > 1 ? isoMinutesAgo(last.ago) : null,
          isoMinutesAgo(8),
        ],
      );

      // Événement initial
      await db.run(
        `INSERT INTO events (
          id, event_type, company_id, mailbox_id, agent_id, message_id, internet_message_id,
          from_folder_path, to_folder_path, reconciliation_method, summary, occurred_at, data_origin
        ) VALUES (?, 'new_message', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'demo')`,
        [
          generateId('demo_evt'),
          j.companyId,
          j.mailboxId,
          j.companyId === avrId ? agent1Id : agent2Id,
          j.id,
          j.inetId,
          first.folder,
          first.method,
          `Nouveau message détecté dans « ${first.folder} » (${mailboxEmail})`,
          isoMinutesAgo(first.ago),
        ],
      );

      for (let i = 1; i < j.path.length; i += 1) {
        const from = j.path[i - 1];
        const to = j.path[i];
        const fromId = folderIds.get(`${j.mailboxId}|${from.folder}`) ?? null;
        const toId = folderIds.get(`${j.mailboxId}|${to.folder}`);
        if (!toId) continue;

        await db.run(
          `INSERT INTO message_movements (
            id, message_id, from_folder_id, from_folder_path, to_folder_id, to_folder_path,
            moved_at, reconciliation_method, data_origin
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'demo')`,
          [generateId('demo_mov'), j.id, fromId, from.folder, toId, to.folder, isoMinutesAgo(to.ago), to.method],
        );

        await db.run(
          `INSERT INTO events (
            id, event_type, company_id, mailbox_id, agent_id, message_id, internet_message_id,
            from_folder_path, to_folder_path, reconciliation_method, summary, occurred_at, data_origin
          ) VALUES (?, 'message_moved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'demo')`,
          [
            generateId('demo_evt'),
            j.companyId,
            j.mailboxId,
            j.companyId === avrId ? agent1Id : agent2Id,
            j.id,
            j.inetId,
            from.folder,
            to.folder,
            to.method,
            `Déplacé de « ${from.folder} » vers « ${to.folder} »`,
            isoMinutesAgo(to.ago),
          ],
        );
      }
    }

    // 6. Événements historiques de synchronisation répartis sur 7 jours
    const dailyOffsets = [6, 5, 4, 3, 2, 1, 0];
    for (const d of dailyOffsets) {
      const baseMins = d * 60 * 24;
      const syncs = d === 0 ? 3 : 2 + (d % 2);
      for (let s = 0; s < syncs; s += 1) {
        const at = isoMinutesAgo(Math.max(8, baseMins + 180 + s * 140));
        await db.run(
          `INSERT INTO events (
            id, event_type, company_id, mailbox_id, agent_id, message_id, internet_message_id,
            from_folder_path, to_folder_path, reconciliation_method, summary, occurred_at, data_origin
          ) VALUES (?, 'sync_completed', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, 'demo')`,
          [
            generateId('demo_evt'),
            avrId,
            mAvrMain,
            agent1Id,
            `Synchronisation effectuée pour avrplomberie@avrplomberie.fr`,
            at,
          ],
        );
      }

      const extraNew = d === 0 ? 4 : 3 + (d % 4);
      for (let n = 0; n < extraNew; n += 1) {
        const at = isoMinutesAgo(Math.max(25, baseMins + 90 + n * 95));
        await db.run(
          `INSERT INTO events (
            id, event_type, company_id, mailbox_id, agent_id, message_id, internet_message_id,
            from_folder_path, to_folder_path, reconciliation_method, summary, occurred_at, data_origin
          ) VALUES (?, 'new_message', ?, ?, ?, NULL, NULL, NULL, ?, 'internet_message_id', ?, ?, 'demo')`,
          [
            generateId('demo_evt'),
            n % 3 === 0 ? bnId : avrId,
            n % 3 === 0 ? mBnAccueil : n % 2 === 0 ? mAvrMain : mAvrContact,
            n % 3 === 0 ? agent2Id : agent1Id,
            'Boîte de réception',
            n % 3 === 0
              ? 'Nouveau message détecté (accueil@batinord-elec.fr)'
              : 'Nouveau message détecté (avrplomberie@avrplomberie.fr)',
            at,
          ],
        );
      }
    }

    // 7. Alerte agent déconnecté en démo
    await db.run(
      `INSERT INTO events (
        id, event_type, company_id, mailbox_id, agent_id, message_id, internet_message_id,
        from_folder_path, to_folder_path, reconciliation_method, summary, occurred_at, data_origin
      ) VALUES (?, 'agent_disconnected', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, 'demo')`,
      [
        generateId('demo_evt'),
        bnId,
        mBnAccueil,
        agent2Id,
        'Agent « Poste Comptabilité BatiNord » inactif depuis plus de 60 min',
        isoMinutesAgo(125),
      ],
    );

    // 8. Historique de runs de sync
    await db.run(
      `INSERT INTO sync_runs (
        id, agent_id, mailbox_id, mailbox_email, idempotency_key, synced_at,
        new_messages_count, moved_messages_count, folders_updated_count, status, data_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', 'demo')`,
      [
        generateId('demo_run'),
        agent1Id,
        mAvrMain,
        'avrplomberie@avrplomberie.fr',
        'demo-sync-001',
        isoMinutesAgo(8),
        3,
        2,
        16,
      ],
    );
  });

  return { alreadySeeded: false };
}
