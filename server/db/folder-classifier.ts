const TECHNICAL_PATTERNS = [
  /^sync issues$/i,
  /^problèmes de synchronisation$/i,
  /^conflicts$/i,
  /^conflits$/i,
  /^local failures$/i,
  /^échecs locaux$/i,
  /^server failures$/i,
  /^échecs serveur$/i,
  /^rss feeds?$/i,
  /^flux rss$/i,
  /^quick step settings$/i,
  /^paramètres d'action rapide$/i,
  /^conversation action settings$/i,
  /^conversation history$/i,
  /^historique des conversations$/i,
  /^suggested contacts$/i,
  /^contacts suggérés$/i,
  /^externalcontacts$/i,
  /^recipient cache$/i,
  /^journal$/i,
  /^notes$/i,
  /^tasks$/i,
  /^tâches$/i,
  /^calendar$/i,
  /^calendrier$/i,
  /^contacts$/i,
  /^outbox$/i,
  /^boîte d'envoi$/i,
  /^junk( email)?$/i,
  /^courrier indésirable$/i,
  /^spam$/i,
  /^yammer root$/i,
  /^files$/i,
  /^fichiers$/i,
  /^personmetadata$/i,
  /^working set$/i,
];

const ARCHIVE_PATTERNS = [
  /archive en ligne/i,
  /online archive/i,
  /in-place archive/i,
  /archive sur place/i,
  /^archives?$/i,
];

export interface FolderClassification {
  isTechnical: boolean;
  isArchive: boolean;
  defaultMonitored: boolean;
}

export function classifyFolder(fullPath: string, name: string): FolderClassification {
  const segments = fullPath.split('/').map((s) => s.trim()).filter(Boolean);
  const trimmedName = name.trim();

  const isArchive =
    ARCHIVE_PATTERNS.some((rx) => rx.test(trimmedName)) ||
    segments.some((seg) => /archive en ligne|online archive|in-place archive/i.test(seg));

  const isTechnical =
    TECHNICAL_PATTERNS.some((rx) => rx.test(trimmedName)) ||
    segments.some((seg) =>
      /problèmes de synchronisation|sync issues|quick step settings|conversation action settings/i.test(
        seg,
      ),
    );

  // Par défaut : les dossiers techniques et archives en ligne sont exclus de la surveillance.
  const defaultMonitored = !isTechnical && !isArchive;

  return { isTechnical, isArchive, defaultMonitored };
}

export function normalizeFolderPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('/');
}
