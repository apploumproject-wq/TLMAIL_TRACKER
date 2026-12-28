export interface RequestGroupingEvent {
  mailboxId: string | null;
  companyName: string | null;
  mailboxEmail: string | null;
  messageId: string | null;
  internetMessageId: string | null;
  receivedAt: string | null;
  senderEmail: string | null;
  subject: string | null;
}

export interface RequestGroupingSuggestion {
  groupId: string;
  companyName: string;
  mailboxEmail: string;
  senderEmail: string;
  referenceSubject: string;
  messageCount: number;
  firstReceivedAt: string;
  lastReceivedAt: string;
  confidence: 'forte' | 'probable' | 'faible';
  criteria: string;
  messageIds: string[];
  manualReview: string;
}

interface UniqueMessage extends RequestGroupingEvent {
  stableId: string;
  receivedTime: number;
  normalizedSubject: string;
}

function normalizeSubject(value: string | null): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^(?:(?:re|fw|fwd|tr)\s*:\s*)+/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function subjectSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  const a = new Set(left.split(' ').filter(Boolean));
  const b = new Set(right.split(' ').filter(Boolean));
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return (2 * intersection) / (a.size + b.size);
}

/**
 * Produit des suggestions non destructives de regroupement.
 * Les corps et pièces jointes ne sont jamais consultés : le contexte métier
 * reste à confirmer par une personne avant de compter une demande unique.
 */
export function buildRequestGroupingSuggestions(
  events: RequestGroupingEvent[],
  windowHours = 48,
): RequestGroupingSuggestion[] {
  const unique = new Map<string, UniqueMessage>();

  for (const event of events) {
    const stableId = (event.internetMessageId || event.messageId || '').trim();
    const senderEmail = (event.senderEmail || '').trim().toLowerCase();
    const normalizedSubject = normalizeSubject(event.subject);
    const receivedTime = event.receivedAt ? Date.parse(event.receivedAt) : Number.NaN;
    if (!stableId || !senderEmail || !normalizedSubject || !Number.isFinite(receivedTime)) continue;

    const key = `${event.mailboxId ?? ''}\u0000${stableId.toLowerCase()}`;
    const existing = unique.get(key);
    if (!existing) {
      unique.set(key, { ...event, stableId, senderEmail, normalizedSubject, receivedTime });
      continue;
    }

    // Plusieurs événements peuvent décrire le même message : conserver une seule
    // ligne et compléter les métadonnées manquantes sans créer de faux doublon.
    if (!existing.subject && event.subject) existing.subject = event.subject;
    if (!existing.companyName && event.companyName) existing.companyName = event.companyName;
    if (!existing.mailboxEmail && event.mailboxEmail) existing.mailboxEmail = event.mailboxEmail;
    if (receivedTime < existing.receivedTime) existing.receivedTime = receivedTime;
  }

  const bySenderAndMailbox = new Map<string, UniqueMessage[]>();
  for (const message of unique.values()) {
    const key = `${message.mailboxId ?? ''}\u0000${message.senderEmail}`;
    const bucket = bySenderAndMailbox.get(key) ?? [];
    bucket.push(message);
    bySenderAndMailbox.set(key, bucket);
  }

  const windowMs = Math.max(1, windowHours) * 60 * 60 * 1000;
  const suggestions: RequestGroupingSuggestion[] = [];

  for (const messages of bySenderAndMailbox.values()) {
    messages.sort((a, b) => a.receivedTime - b.receivedTime);
    const assigned = new Set<string>();

    for (const anchor of messages) {
      if (assigned.has(anchor.stableId)) continue;
      const cluster = [anchor];

      for (const candidate of messages) {
        if (candidate === anchor || assigned.has(candidate.stableId)) continue;
        const delta = candidate.receivedTime - anchor.receivedTime;
        if (delta < 0 || delta > windowMs) continue;
        if (subjectSimilarity(anchor.normalizedSubject, candidate.normalizedSubject) < 0.8) continue;
        cluster.push(candidate);
      }

      if (cluster.length < 2) continue;
      for (const message of cluster) assigned.add(message.stableId);

      const maxDelta = cluster[cluster.length - 1].receivedTime - cluster[0].receivedTime;
      const allSubjectsExact = cluster.every((message) => message.normalizedSubject === anchor.normalizedSubject);
      const minimumSimilarity = Math.min(
        ...cluster.map((message) => subjectSimilarity(anchor.normalizedSubject, message.normalizedSubject)),
      );
      const confidence: RequestGroupingSuggestion['confidence'] =
        allSubjectsExact && maxDelta <= 24 * 60 * 60 * 1000
          ? 'forte'
          : allSubjectsExact || minimumSimilarity >= 0.9
            ? 'probable'
            : 'faible';

      const first = cluster[0];
      const last = cluster[cluster.length - 1];
      const ids = cluster.map((message) => message.stableId);
      const criteria = [
        'Même expéditeur',
        allSubjectsExact ? 'Objet identique après normalisation' : 'Objet proche',
        `Réceptions espacées de ${Math.round(maxDelta / 3_600_000)} h maximum`,
        'Contenu/contexte à confirmer manuellement (non lu par TLMT)',
      ].join(' ; ');

      suggestions.push({
        groupId: `GROUPE-${String(suggestions.length + 1).padStart(3, '0')}`,
        companyName: anchor.companyName ?? '',
        mailboxEmail: anchor.mailboxEmail ?? '',
        senderEmail: anchor.senderEmail ?? '',
        referenceSubject: anchor.subject ?? '',
        messageCount: cluster.length,
        firstReceivedAt: new Date(first.receivedTime).toISOString(),
        lastReceivedAt: new Date(last.receivedTime).toISOString(),
        confidence,
        criteria,
        messageIds: ids,
        manualReview: 'À vérifier par l’employé — aucune fusion automatique',
      });
    }
  }

  return suggestions.sort((a, b) => a.firstReceivedAt.localeCompare(b.firstReceivedAt));
}
