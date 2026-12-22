import type { AgentStatus, DetectionStatus, EventType, ReconciliationMethod } from '../types';

export function formatNumber(value: number): string {
  return new Intl.NumberFormat('fr-FR').format(value);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Jamais';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function formatShortDate(isoDate: string): string {
  const date = new Date(isoDate.length === 10 ? `${isoDate}T12:00:00Z` : isoDate);
  if (Number.isNaN(date.getTime())) return isoDate;
  return new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
  }).format(date);
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return 'Jamais';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const diffMin = Math.floor((Date.now() - ts) / 60_000);
  if (diffMin < 1) return 'À l’instant';
  if (diffMin < 60) return `Il y a ${diffMin} min`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Il y a ${diffHours} h`;
  const diffDays = Math.floor(diffHours / 24);
  return `Il y a ${diffDays} j`;
}

export const EVENT_TYPE_LABELS: Record<EventType, string> = {
  new_message: 'Nouveau message',
  message_moved: 'Message déplacé',
  message_detected: 'Message détecté',
  sync_completed: 'Synchronisation',
  agent_disconnected: 'Agent déconnecté',
};

export const RECONCILIATION_LABELS: Record<ReconciliationMethod, string> = {
  internet_message_id: 'Message-ID stable',
  entry_id: 'EntryID Outlook',
  explicit_move: 'Déplacement confirmé',
  fingerprint: 'Empreinte unique',
};

export const DETECTION_STATUS_LABELS: Record<DetectionStatus, string> = {
  pending: 'En attente de détection',
  detected: 'Détectée dans Outlook',
  missing: 'Non retrouvée',
};

export const AGENT_STATUS_LABELS: Record<AgentStatus, string> = {
  online: 'Connecté',
  idle: 'Inactif',
  disconnected: 'Déconnecté',
  revoked: 'Révoqué',
};

export function agentStatusColorClass(status: AgentStatus): string {
  if (status === 'online') return 'text-emerald-700';
  if (status === 'idle') return 'text-amber-700';
  return 'text-red-700';
}

export function eventTypeColorClass(type: EventType): string {
  if (type === 'new_message') return 'text-blue-700';
  if (type === 'message_moved') return 'text-indigo-700';
  if (type === 'sync_completed') return 'text-emerald-700';
  if (type === 'agent_disconnected') return 'text-red-700';
  return 'text-slate-700';
}
