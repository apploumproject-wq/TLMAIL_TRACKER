import React, { useCallback, useEffect, useState } from 'react';
import { ArrowRight, Download } from 'lucide-react';
import { apiRequest, downloadAuthenticatedCsv } from '../lib/api';
import {
  EVENT_TYPE_LABELS,
  RECONCILIATION_LABELS,
  eventTypeColorClass,
  formatDateTime,
} from '../lib/format';
import type { Company, DataOrigin, EmailEvent, EventType, Mailbox, TrackedMessage } from '../types';

interface HistoryViewProps {
  origin: DataOrigin;
}

export function HistoryView({ origin }: HistoryViewProps) {
  const [tab, setTab] = useState<'events' | 'journeys'>('journeys');
  const [events, setEvents] = useState<EmailEvent[]>([]);
  const [messages, setMessages] = useState<TrackedMessage[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);

  const [companyId, setCompanyId] = useState('');
  const [mailboxId, setMailboxId] = useState('');
  const [eventType, setEventType] = useState<EventType | ''>('');
  const [periodDays, setPeriodDays] = useState<number>(30);
  const [search, setSearch] = useState('');
  const [historyDate, setHistoryDate] = useState('');
  const [stockDate, setStockDate] = useState(() => {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  });

  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRefs = useCallback(async () => {
    try {
      const [coRes, mbRes] = await Promise.all([
        apiRequest<{ companies: Company[] }>(`/api/companies?origin=${origin}`),
        apiRequest<{ mailboxes: Mailbox[] }>(`/api/mailboxes?origin=${origin}`),
      ]);
      setCompanies(coRes.companies);
      setMailboxes(mbRes.mailboxes);
    } catch {
      // handled in loadData
    }
  }, [origin]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ origin });
      const localDayStart = new Date(`${stockDate}T00:00:00`);
      qs.set('dayStart', localDayStart.toISOString());
      qs.set('calculatedAtLocal', new Date().toLocaleString('fr-FR'));
      if (companyId) qs.set('companyId', companyId);
      if (mailboxId) qs.set('mailboxId', mailboxId);
      if (historyDate) qs.set('dayStart', new Date(`${historyDate}T00:00:00`).toISOString());
      else if (periodDays) qs.set('periodDays', String(periodDays));
      if (eventType) qs.set('eventType', eventType);
      if (search.trim()) qs.set('search', search.trim());

      const [evRes, msgRes] = await Promise.all([
        apiRequest<{ events: EmailEvent[] }>(`/api/events?${qs.toString()}`),
        apiRequest<{ messages: TrackedMessage[] }>(`/api/messages?origin=${origin}${companyId ? `&companyId=${encodeURIComponent(companyId)}` : ''}${mailboxId ? `&mailboxId=${encodeURIComponent(mailboxId)}` : ''}${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}${historyDate ? `&dayStart=${encodeURIComponent(new Date(`${historyDate}T00:00:00`).toISOString())}` : periodDays ? `&periodDays=${periodDays}` : ''}&limit=200`),
      ]);
      setEvents(evRes.events);
      setMessages(msgRes.messages);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur lors du chargement de l’historique.');
    } finally {
      setLoading(false);
    }
  }, [origin, companyId, mailboxId, eventType, periodDays, search, historyDate]);

  useEffect(() => {
    setCompanyId('');
    setMailboxId('');
    void loadRefs();
  }, [origin, loadRefs]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleExportCsv = async () => {
    setExporting(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ origin });
      if (companyId) qs.set('companyId', companyId);
      if (mailboxId) qs.set('mailboxId', mailboxId);
      if (historyDate) qs.set('dayStart', new Date(`${historyDate}T00:00:00`).toISOString());
      else if (periodDays) qs.set('periodDays', String(periodDays));
      if (eventType) qs.set('eventType', eventType);
      if (search.trim()) qs.set('search', search.trim());

      await downloadAuthenticatedCsv(
        `/api/events/export?${qs.toString()}`,
        `tlmail-historique-${origin}-${new Date().toISOString().slice(0, 10)}.csv`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Exportation CSV impossible.');
    } finally {
      setExporting(false);
    }
  };

  const filteredMailboxes = companyId ? mailboxes.filter((m) => m.companyId === companyId) : mailboxes;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Historique et parcours des messages</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Journal immuable des événements détectés et suivi des déplacements vérifiés entre dossiers (sans contenu ni pièces jointes).
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleExportCsv()}
          disabled={exporting}
          className="h-9 px-4 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 rounded-lg inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Download className="w-4 h-4" />
          <span>{exporting ? 'Export...' : 'Exporter en CSV'}</span>
        </button>
      </div>

      {/* Onglets & filtres */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg border border-slate-200">
            <button
              type="button"
              onClick={() => setTab('journeys')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                tab === 'journeys' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Parcours des messages ({messages.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('events')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                tab === 'events' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Journal des événements ({events.length})
            </button>
          </div>

          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Rechercher dans les parcours : expéditeur, objet, dossier, Message-ID..."
            className="h-9 px-3 text-sm bg-white border border-slate-300 rounded-lg w-full sm:w-64 focus:outline-none focus:ring-2 focus:ring-blue-600"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <select
            value={companyId}
            onChange={(e) => {
              setCompanyId(e.target.value);
              setMailboxId('');
            }}
            aria-label="Filtrer par entreprise"
            className="h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value="">Toutes les entreprises</option>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <select
            value={mailboxId}
            onChange={(e) => setMailboxId(e.target.value)}
            aria-label="Filtrer par boîte mail"
            className="h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value="">Toutes les boîtes mail</option>
            {filteredMailboxes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.email}
              </option>
            ))}
          </select>

          <select
            value={eventType}
            onChange={(e) => setEventType(e.target.value as EventType | '')}
            aria-label="Filtrer par type d’événement"
            className="h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value="">Tous les événements</option>
            <option value="new_message">Nouveau message</option>
            <option value="message_moved">Message déplacé</option>
            <option value="message_detected">Message détecté</option>
            <option value="sync_completed">Synchronisation effectuée</option>
            <option value="agent_disconnected">Agent déconnecté</option>
          </select>

          <select
            value={periodDays}
            onChange={(e) => setPeriodDays(Number(e.target.value))}
            aria-label="Filtrer par période"
            className="h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
          >
            <option value={1}>24 dernières heures</option>
            <option value={7}>7 derniers jours</option>
            <option value={30}>30 derniers jours</option>
            <option value={90}>90 derniers jours</option>
            <option value={0}>Tout l’historique</option>
          </select>
          <label className="flex flex-col gap-1 text-xs text-slate-500">
            Date précise (facultative)
            <input
              type="date"
              value={historyDate}
              onChange={(e) => setHistoryDate(e.target.value)}
              aria-label="Filtrer sur une date précise"
              className="h-9 px-2.5 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-500">
            Date de l’évolution des dossiers (export)
            <input
              type="date"
              value={stockDate}
              onChange={(e) => setStockDate(e.target.value)}
              aria-label="Date de l’évolution des dossiers"
              className="h-9 px-2.5 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </label>
        </div>
      </div>

      {error && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error}</div>
      )}

      {loading ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-sm text-slate-500">
          Chargement de l’historique...
        </div>
      ) : tab === 'events' ? (
        events.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-sm text-slate-500">
            Aucun événement enregistré pour les critères sélectionnés.
          </div>
        ) : (
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-500">
                  <tr>
                    <th className="text-left font-medium px-5 py-3">Date & heure</th>
                    <th className="text-left font-medium px-3 py-3">Type</th>
                    <th className="text-left font-medium px-3 py-3">Entreprise / Boîte</th>
                    <th className="text-left font-medium px-3 py-3">Détail</th>
                    <th className="text-left font-medium px-5 py-3">Rapprochement</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {events.map((ev) => (
                    <tr key={ev.id} className="hover:bg-slate-50 align-top">
                      <td className="px-5 py-3 font-mono text-xs tabular-nums text-slate-600 whitespace-nowrap">
                        {formatDateTime(ev.occurredAt)}
                      </td>
                      <td className="px-3 py-3 text-xs font-medium whitespace-nowrap">
                        <span className={eventTypeColorClass(ev.eventType)}>
                          {EVENT_TYPE_LABELS[ev.eventType]}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-xs">
                        <div className="text-slate-900 font-medium">{ev.companyName || '—'}</div>
                        <div className="font-mono text-slate-500">{ev.mailboxEmail || ev.agentName || '—'}</div>
                      </td>
                      <td className="px-3 py-3 text-xs text-slate-700 max-w-md">
                        <div>{ev.summary}</div>
                        {(ev.subject || ev.senderEmail) && (
                          <div className="mt-1 text-slate-600">
                            {ev.subject ? `Objet : ${ev.subject}` : ''}{ev.subject && ev.senderEmail ? ' · ' : ''}{ev.senderEmail ? `Expéditeur : ${ev.senderEmail}` : ''}
                          </div>
                        )}
                        {ev.receivedAt && (
                          <div className="mt-0.5 text-[11px] text-slate-500">Reçu dans Outlook : {formatDateTime(ev.receivedAt)}</div>
                        )}
                        {ev.internetMessageId && (
                          <div className="font-mono text-[11px] text-slate-400 mt-0.5 truncate">
                            {ev.internetMessageId}
                          </div>
                        )}
                      </td>
                      <td className="px-5 py-3 text-xs text-slate-500 whitespace-nowrap">
                        {ev.reconciliationMethod ? RECONCILIATION_LABELS[ev.reconciliationMethod] : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : messages.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-sm text-slate-500">
          Aucun parcours de message ne correspond aux critères sélectionnés.
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
          {messages.map((msg) => (
            <div key={msg.id} className="p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="font-mono text-slate-900 font-medium break-all">
                  {msg.internetMessageId || msg.entryId || msg.id}
                </div>
                <div className="text-slate-500 whitespace-nowrap">
                  {msg.companyName} · <span className="font-mono">{msg.mailboxEmail}</span>
                </div>
              </div>
              <div className="mt-2 text-sm text-slate-900 font-medium break-words">
                {msg.subject || 'Objet non disponible'}
              </div>
              <div className="mt-1 text-xs text-slate-600 break-all">
                Expéditeur : {msg.senderEmail || 'Non disponible'}
              </div>
              <div className="mt-1.5 grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-1 text-xs text-slate-500 tabular-nums">
                <div>Reçu dans Outlook : <span className="text-slate-800">{formatDateTime(msg.receivedAt)}</span></div>
                <div>Première observation : {formatDateTime(msg.firstSeenAt)}</div>
                <div>Dernier déplacement : {formatDateTime(msg.lastMovedAt)}</div>
                <div>Dernière observation : {formatDateTime(msg.lastSeenAt)}</div>
              </div>
              <div className="mt-4">
                <div className="text-xs font-semibold text-slate-700 mb-2">Chemin parcouru par le message</div>
                <ol className="relative ml-2 border-l border-slate-200 pl-4 space-y-3">
                  <li className="relative">
                    <span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full bg-blue-600 ring-4 ring-white" />
                    <div className="text-xs font-medium text-slate-900">Message observé dans {msg.movements[0]?.fromFolderPath || msg.currentFolderPath || 'Position initiale non connue'}</div>
                    <div className="text-[11px] text-slate-500 tabular-nums mt-0.5">
                      Réception Outlook : {formatDateTime(msg.receivedAt)} · Première observation : {formatDateTime(msg.firstSeenAt)}
                    </div>
                  </li>
                  {msg.movements.map((mv) => (
                    <li key={mv.id} className="relative">
                      <span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full bg-slate-400 ring-4 ring-white" />
                      <div className="flex flex-wrap items-center gap-1 text-xs">
                        <span className="text-slate-600 break-words">{mv.fromFolderPath || 'Origine inconnue'}</span>
                        <ArrowRight className="w-3 h-3 text-slate-400 shrink-0" />
                        <span className="font-medium text-slate-900 break-words">{mv.toFolderPath}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 tabular-nums mt-0.5">
                        {formatDateTime(mv.movedAt)} · {RECONCILIATION_LABELS[mv.reconciliationMethod]}
                      </div>
                    </li>
                  ))}
                </ol>
              </div>
              <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
                <div className="text-[11px] uppercase tracking-wide text-slate-500 font-semibold">Emplacement actuel</div>
                {msg.isPresent && msg.currentFolderIsMonitored && msg.currentFolderPath ? (
                  <>
                    <div className="mt-1 text-sm font-semibold text-slate-900 break-words">{msg.currentFolderPath}</div>
                    <div className="mt-1 text-[11px] text-slate-500">Dernier dossier observé dans le périmètre surveillé.</div>
                  </>
                ) : (
                  <>
                    <div className="mt-1 text-sm font-semibold text-amber-700">{msg.isPresent ? 'Unknown — hors périmètre surveillé' : 'Unknown — non retrouvé dans les dossiers surveillés'}</div>
                    <div className="mt-1 text-[11px] text-slate-500">{msg.isPresent ? 'L’emplacement actuel ne peut pas être confirmé. Le parcours enregistré ci-dessus est conservé.' : `Absent de la dernière observation complète. Dernière observation : ${formatDateTime(msg.lastSeenAt)}. Aucun déplacement n’est supposé ; le parcours enregistré est conservé.`}</div>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
