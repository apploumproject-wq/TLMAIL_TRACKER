import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Database,
  RefreshCw,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiRequest } from '../lib/api';
import {
  EVENT_TYPE_LABELS,
  RECONCILIATION_LABELS,
  eventTypeColorClass,
  formatDateTime,
  formatNumber,
  formatRelativeTime,
  formatShortDate,
} from '../lib/format';
import type {
  Company,
  DashboardData,
  DataOrigin,
  EventType,
  MailFolder,
  Mailbox,
} from '../types';
import type { NavSection } from '../components/AppShell';

interface DashboardViewProps {
  origin: DataOrigin;
  onNavigate: (section: NavSection) => void;
  onLoadDemo: () => Promise<void>;
  loadingDemo: boolean;
  refreshTick: number;
}

export function DashboardView({
  origin,
  onNavigate,
  onLoadDemo,
  loadingDemo,
  refreshTick,
}: DashboardViewProps) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [folders, setFolders] = useState<MailFolder[]>([]);

  const [companyId, setCompanyId] = useState('');
  const [mailboxId, setMailboxId] = useState('');
  const [folderId, setFolderId] = useState('');
  const [eventType, setEventType] = useState<EventType | ''>('');
  const [periodDays, setPeriodDays] = useState(7);
  const [selectedDate, setSelectedDate] = useState(() => {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  });

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [manualSync, setManualSync] = useState<{ agentId: string; commandId: string; status: string; message?: string } | null>(null);
  const [manualSyncBusy, setManualSyncBusy] = useState(false);
  const [manualSyncError, setManualSyncError] = useState<string | null>(null);


  const loadFilters = useCallback(async () => {
    try {
      const [coRes, mbRes, fldRes] = await Promise.all([
        apiRequest<{ companies: Company[] }>(`/api/companies?origin=${origin}`),
        apiRequest<{ mailboxes: Mailbox[] }>(`/api/mailboxes?origin=${origin}`),
        apiRequest<{ folders: MailFolder[] }>(`/api/folders?origin=${origin}`),
      ]);
      setCompanies(coRes.companies);
      setMailboxes(mbRes.mailboxes);
      setFolders(fldRes.folders.filter((f) => f.isMonitored));
    } catch {
      // Les erreurs principales sont gérées par loadDashboard
    }
  }, [origin]);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [year, month, day] = selectedDate.split('-').map(Number);
      const localDayStart = new Date(year, month - 1, day);
      const qs = new URLSearchParams({
        origin,
        periodDays: String(periodDays),
        dayStart: localDayStart.toISOString(),
      });
      if (companyId) qs.set('companyId', companyId);
      if (mailboxId) qs.set('mailboxId', mailboxId);
      if (folderId) qs.set('folderId', folderId);
      if (eventType) qs.set('eventType', eventType);

      const res = await apiRequest<DashboardData>(`/api/dashboard?${qs.toString()}`);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de charger le tableau de bord.');
    } finally {
      setLoading(false);
    }
  }, [origin, companyId, mailboxId, folderId, eventType, periodDays, selectedDate]);

  useEffect(() => {
    setCompanyId('');
    setMailboxId('');
    setFolderId('');
    setEventType('');
  }, [origin]);

  useEffect(() => {
    void loadFilters();
  }, [loadFilters, refreshTick]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard, refreshTick]);

  useEffect(() => {
    if (!manualSync || !['pending', 'running'].includes(manualSync.status)) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const response = await apiRequest<{ command: { status: string; message?: string } }>(
          `/api/agents/${manualSync.agentId}/manual-sync`,
        );
        if (!cancelled) setManualSync((current) => current ? { ...current, ...response.command } : current);
      } catch (err) {
        if (!cancelled) setManualSyncError(err instanceof Error ? err.message : 'Suivi de synchronisation indisponible.');
      }
    }, 2000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [manualSync]);

  const requestManualSync = async () => {
    setManualSyncBusy(true);
    setManualSyncError(null);
    try {
      const response = await apiRequest<{ agents: Array<{ id: string; displayName: string; computedStatus: string }> }>(
        '/api/agents?origin=real',
      );
      const onlineAgent = response.agents.find((agent) => agent.computedStatus === 'online');
      if (!onlineAgent) throw new Error('Aucun poste TLMT n’est actuellement connecté.');
      const queued = await apiRequest<{ command: { id: string; status: string } }>(
        `/api/agents/${onlineAgent.id}/manual-sync`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setManualSync({
        agentId: onlineAgent.id,
        commandId: queued.command.id,
        status: queued.command.status,
      });
    } catch (err) {
      setManualSyncError(err instanceof Error ? err.message : 'Impossible de déclencher la synchronisation.');
    } finally {
      setManualSyncBusy(false);
    }
  };

  const availableMailboxes = companyId
    ? mailboxes.filter((m) => m.companyId === companyId)
    : mailboxes;

  const availableFolders = mailboxId
    ? folders.filter((f) => f.mailboxId === mailboxId)
    : companyId
      ? folders.filter((f) => f.companyId === companyId)
      : folders;

  const isEmpty =
    data &&
    data.kpis.totalCompanies === 0 &&
    data.kpis.totalMailboxes === 0 &&
    data.kpis.totalMessagesCurrent === 0;

  return (
    <div className="space-y-6">
      {/* Barre de filtres */}
      <section className="bg-white border border-slate-200 rounded-xl p-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-3 items-end">
          <div>
            <label htmlFor="dash-company" className="block text-xs font-medium text-slate-600 mb-1">
              Entreprise
            </label>
            <select
              id="dash-company"
              value={companyId}
              onChange={(e) => {
                setCompanyId(e.target.value);
                setMailboxId('');
                setFolderId('');
              }}
              className="w-full h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="">Toutes</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="dash-mailbox" className="block text-xs font-medium text-slate-600 mb-1">
              Adresse e-mail
            </label>
            <select
              id="dash-mailbox"
              value={mailboxId}
              onChange={(e) => {
                setMailboxId(e.target.value);
                setFolderId('');
              }}
              className="w-full h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="">Toutes</option>
              {availableMailboxes.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.email}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="dash-folder" className="block text-xs font-medium text-slate-600 mb-1">
              Dossier surveillé
            </label>
            <select
              id="dash-folder"
              value={folderId}
              onChange={(e) => setFolderId(e.target.value)}
              className="w-full h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="">Tous</option>
              {availableFolders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.fullPath}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="dash-event" className="block text-xs font-medium text-slate-600 mb-1">
              Type d’événement
            </label>
            <select
              id="dash-event"
              value={eventType}
              onChange={(e) => setEventType(e.target.value as EventType | '')}
              className="w-full h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value="">Tous</option>
              <option value="new_message">Nouveau message</option>
              <option value="message_moved">Message déplacé</option>
              <option value="sync_completed">Synchronisation</option>
              <option value="agent_disconnected">Agent déconnecté</option>
            </select>
          </div>

          <div>
            <label htmlFor="dash-date" className="block text-xs font-medium text-slate-600 mb-1">
              Date des relevés de stock
            </label>
            <input
              id="dash-date"
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="w-full h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>

          <div>
            <label htmlFor="dash-period" className="block text-xs font-medium text-slate-600 mb-1">
              Période (événements)
            </label>
            <select
              id="dash-period"
              value={periodDays}
              onChange={(e) => setPeriodDays(Number(e.target.value))}
              className="w-full h-9 px-2.5 text-sm bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              <option value={1}>24 dernières heures</option>
              <option value={7}>7 derniers jours</option>
              <option value={14}>14 derniers jours</option>
              <option value={30}>30 derniers jours</option>
            </select>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void requestManualSync()}
              disabled={manualSyncBusy || (manualSync !== null && ['pending', 'running'].includes(manualSync.status))}
              className="flex-1 h-9 px-3 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap cursor-pointer"
              title="Demander au poste TLMT connecté une synchronisation immédiate"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${manualSyncBusy || (manualSync && ['pending', 'running'].includes(manualSync.status)) ? 'animate-spin' : ''}`} />
              <span>Synchroniser maintenant</span>
            </button>
            <button
              type="button"
              onClick={() => void loadDashboard()}
              className="flex-1 h-9 px-3 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Actualiser</span>
            </button>
            {(companyId || mailboxId || folderId || eventType || periodDays !== 7 || selectedDate !== new Date().toLocaleDateString('en-CA')) && (
              <button
                type="button"
                onClick={() => {
                  setCompanyId('');
                  setMailboxId('');
                  setFolderId('');
                  setEventType('');
                  setPeriodDays(7);
                  const today = new Date();
                  setSelectedDate(`${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`);
                }}
                title="Réinitialiser les filtres"
                className="h-9 px-2.5 text-xs font-medium text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg whitespace-nowrap cursor-pointer"
              >
                Effacer
              </button>
            )}
          </div>
        </div>
      </section>

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-sm text-red-700">
          {error}
        </div>
      )}
      {manualSyncError && (
        <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-sm text-red-700">{manualSyncError}</div>
      )}
      {manualSync && (
        <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl text-sm text-blue-800">
          <strong>Synchronisation manuelle — {manualSync.status === 'pending' ? 'en attente du poste' : manualSync.status === 'running' ? 'en cours sur Outlook' : manualSync.status === 'completed' ? 'terminée' : 'échouée'}</strong>
          {manualSync.message && <div className="mt-1">{manualSync.message}</div>}
        </div>
      )}

      {/* État vide honnête (aucune donnée simulée injectée dans le mode réel) */}
      {!loading && isEmpty && (
        <section className="bg-white border border-slate-200 rounded-xl p-10 text-center">
          <Database className="w-8 h-8 text-slate-400 mx-auto" />
          <h2 className="mt-4 text-lg font-semibold text-slate-900">
            {origin === 'real'
              ? 'Aucune donnée Outlook réelle reçue pour le moment'
              : 'Aucune donnée de démonstration chargée'}
          </h2>
          <p className="mt-2 text-sm text-slate-500 max-w-xl mx-auto leading-relaxed">
            {origin === 'real'
              ? 'Aucune statistique fictive n’est affichée en mode réel. Créez vos entreprises et boîtes mail, puis connectez votre agent Windows Outlook Classic via l’API REST.'
              : 'Chargez le jeu d’exemple AVR PLOMBERIE et BatiNord Électricité pour explorer le tableau de bord, l’arborescence de dossiers et les parcours de messages en environnement isolé.'}
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            {origin === 'real' ? (
              <>
                <button
                  type="button"
                  onClick={() => onNavigate('companies')}
                  className="px-4 py-2 text-sm font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors cursor-pointer"
                >
                  Ajouter une entreprise
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('agents')}
                  className="px-4 py-2 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
                >
                  Configurer un agent Windows
                </button>
                <button
                  type="button"
                  onClick={() => void onLoadDemo()}
                  disabled={loadingDemo}
                  className="px-4 py-2 text-sm font-medium text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-lg transition-colors cursor-pointer disabled:opacity-60"
                >
                  {loadingDemo ? 'Chargement...' : 'Voir l’exemple en mode démo'}
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void onLoadDemo()}
                disabled={loadingDemo}
                className="px-4 py-2 text-sm font-medium text-white bg-amber-600 hover:bg-amber-700 rounded-lg transition-colors cursor-pointer disabled:opacity-60"
              >
                {loadingDemo ? 'Chargement...' : 'Charger les données de démonstration'}
              </button>
            )}
          </div>
        </section>
      )}

      {/* Alertes opérationnelles (agents inactifs / données anciennes) */}
      {data && data.alerts.length > 0 && (
        <section className="space-y-2">
          {data.alerts.map((alert, idx) => (
            <div
              key={idx}
              className={`px-4 py-3 rounded-xl border flex flex-wrap items-center justify-between gap-3 text-sm ${
                alert.severity === 'error'
                  ? 'bg-red-50 border-red-200 text-red-800'
                  : 'bg-amber-50 border-amber-200 text-amber-900'
              }`}
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <span className="font-semibold">{alert.title}</span>
                  <span className="mx-1.5" aria-hidden="true">·</span>
                  <span>{alert.detail}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onNavigate(alert.targetView)}
                className="text-xs font-medium underline whitespace-nowrap cursor-pointer"
              >
                Vérifier
              </button>
            </div>
          ))}
        </section>
      )}

      {/* Évolution du nombre de mails par dossier */ }
      {data && !isEmpty && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Évolution des dossiers — {new Date(`${selectedDate}T12:00:00`).toLocaleDateString('fr-FR')}</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Référence : stock relevé lors de la première synchronisation Outlook réussie à la date sélectionnée (heure locale).
              </p>
            </div>
            <div className="text-right">
              <p className="text-xs text-slate-500">Calcul effectué : {formatDateTime(data.generatedAt)}</p>
              <p className="text-xs text-slate-500 mt-0.5">Dernière synchronisation Outlook : {formatRelativeTime(data.kpis.lastSyncAt)}</p>
            </div>
          </div>
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="min-w-full divide-y divide-slate-200 text-sm">
              <thead className="bg-slate-50">
                <tr>
                  <th className="px-4 py-3 text-left text-xs font-semibold text-slate-500">Dossier</th>
                  <th className="px-4 py-3 text-left text-xs font-semibold text-slate-500">Boîte mail</th>
                  <th className="px-4 py-3 text-right text-xs font-semibold text-slate-500">Au départ</th>
                  <th className="px-4 py-3 text-right text-xs font-semibold text-slate-500">Entrés depuis</th>
                  <th className="px-4 py-3 text-right text-xs font-semibold text-slate-500">Dernier relevé du jour</th>
                  <th className="px-4 py-3 text-right text-xs font-semibold text-slate-500">Sortis du dossier</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.dailyKpis.byFolder.map((folder) => (
                  <tr key={folder.folderId}>
                    <td className="px-4 py-3">
                      <p className="font-medium text-slate-900">{folder.folderName}</p>
                      <p className="text-xs text-slate-500">{folder.companyName} · {folder.folderPath}</p>
                    </td>
                    <td className="px-4 py-3 text-slate-600">{folder.mailboxEmail}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">{formatNumber(folder.startCount)}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-blue-700">+{formatNumber(folder.incomingToday)}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-amber-700">{formatNumber(folder.currentCount)}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums font-semibold text-emerald-700">{formatNumber(folder.exitedToday)}</td>
                  </tr>
                ))}
                {data.dailyKpis.byFolder.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-4 py-6 text-center text-sm text-slate-500">
                      Les premiers chiffres apparaîtront après la première synchronisation Outlook de la journée.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-slate-500">
            « Sortis du dossier » = stock au départ + mails entrés depuis − stock actuel. Les nombres sont des volumes, pas une interprétation du travail de l'employé.
          </p>
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Historique du stock — dossier sélectionné</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Relevés Outlook toutes les 5 minutes ; transmission au serveur par lots toutes les 30 minutes.
              </p>
            </div>
            {!folderId ? (
              <div className="h-24 flex items-center justify-center text-sm text-slate-500">
                Sélectionnez un dossier dans les filtres pour afficher son évolution détaillée.
              </div>
            ) : data.dailyKpis.countHistory.length === 0 ? (
              <div className="h-24 flex items-center justify-center text-sm text-slate-500">
                Aucun relevé historique disponible pour ce dossier à cette date.
              </div>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={data.dailyKpis.countHistory} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                    <XAxis
                      dataKey="capturedAt"
                      tickFormatter={(value) => String(value).slice(11, 16)}
                      tick={{ fontSize: 11, fill: '#64748b' }}
                      axisLine={{ stroke: '#e2e8f0' }}
                      tickLine={false}
                      minTickGap={24}
                    />
                    <YAxis
                      allowDecimals={false}
                      tick={{ fontSize: 11, fill: '#64748b' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      labelFormatter={(value) => formatDateTime(String(value))}
                      contentStyle={{
                        fontSize: 12,
                        borderRadius: 8,
                        border: '1px solid #e2e8f0',
                        boxShadow: '0 4px 12px rgba(15,23,42,0.06)',
                      }}
                    />
                    <Line
                      type="monotone"
                      dataKey="messageCount"
                      name="Mails présents"
                      stroke="#2563eb"
                      strokeWidth={2}
                      dot={false}
                      activeDot={{ r: 4 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </section>
      )}
      {/* Indicateurs clés (séparation explicite : état actuel vs période historique) */}
      {data && !isEmpty && (
        <>
          <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 bg-white border border-slate-200 rounded-xl divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
            <div className="p-4">
              <p className="text-xs font-medium text-slate-500">Entreprises actives</p>
              <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                {formatNumber(data.kpis.activeCompanies)}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                sur {formatNumber(data.kpis.totalCompanies)} enregistrée{data.kpis.totalCompanies > 1 ? 's' : ''}
              </p>
            </div>

            <div className="p-4">
              <p className="text-xs font-medium text-slate-500">Boîtes suivies</p>
              <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                {formatNumber(data.kpis.monitoredMailboxes)}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                {formatNumber(data.kpis.monitoredFolders)} dossiers actifs
              </p>
            </div>

            <div className="p-4">
              <p className="text-xs font-medium text-slate-500">Messages présents</p>
              <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                {formatNumber(data.kpis.totalMessagesCurrent)}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Instantané · {formatNumber(data.kpis.totalTrackedMessages)} suivis
              </p>
            </div>

            <div className="p-4">
              <p className="text-xs font-medium text-slate-500">Nouveaux reçus ({periodDays} j)</p>
              <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-blue-700">
                {formatNumber(data.kpis.newMessagesInPeriod)}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Événements d’arrivée
              </p>
            </div>

            <div className="p-4">
              <p className="text-xs font-medium text-slate-500">Mouvements ({periodDays} j)</p>
              <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-indigo-700">
                {formatNumber(data.kpis.movedMessagesInPeriod)}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                {formatNumber(data.kpis.totalEventsInPeriod)} événements au total
              </p>
            </div>

            <div className="p-4">
              <p className="text-xs font-medium text-slate-500">Agents Windows</p>
              <p className="mt-2 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                {formatNumber(data.kpis.connectedAgents)}
                <span className="text-sm font-normal text-slate-400">
                  {' '}/ {formatNumber(data.kpis.connectedAgents + data.kpis.idleAgents + data.kpis.disconnectedAgents)}
                </span>
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Sync : {formatRelativeTime(data.kpis.lastSyncAt)}
              </p>
            </div>
          </section>

          {/* Graphiques */}
          <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="flex items-baseline justify-between gap-2 mb-4">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Événements historiques par jour</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Nouveaux messages détectés et déplacements confirmés (distinction des volumes actuels).
                  </p>
                </div>
              </div>
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={data.eventsTimeline} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                    <XAxis
                      dataKey="date"
                      tickFormatter={formatShortDate}
                      tick={{ fontSize: 11, fill: '#64748b' }}
                      axisLine={{ stroke: '#e2e8f0' }}
                      tickLine={false}
                    />
                    <YAxis
                      allowDecimals={false}
                      tick={{ fontSize: 11, fill: '#64748b' }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <Tooltip
                      labelFormatter={(val) => `Date : ${formatShortDate(String(val))}`}
                      contentStyle={{
                        fontSize: 12,
                        borderRadius: 8,
                        border: '1px solid #e2e8f0',
                        boxShadow: '0 4px 12px rgba(15,23,42,0.06)',
                      }}
                    />
                    <Bar dataKey="newMessages" name="Nouveaux messages" fill="#1d4ed8" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="movedMessages" name="Déplacements" fill="#64748b" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="mb-4">
                <h2 className="text-sm font-semibold text-slate-900">Messages actuels par entreprise</h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Somme des compteurs des dossiers explicitement surveillés.
                </p>
              </div>
              {data.messagesByCompany.length === 0 ? (
                <div className="h-64 flex items-center justify-center text-sm text-slate-400">
                  Aucune donnée disponible.
                </div>
              ) : (
                <div className="h-64 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={data.messagesByCompany}
                      layout="vertical"
                      margin={{ top: 4, right: 16, left: 16, bottom: 4 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
                      <XAxis
                        type="number"
                        allowDecimals={false}
                        tick={{ fontSize: 11, fill: '#64748b' }}
                        axisLine={{ stroke: '#e2e8f0' }}
                        tickLine={false}
                      />
                      <YAxis
                        type="category"
                        dataKey="companyName"
                        width={130}
                        tick={{ fontSize: 11, fill: '#334155' }}
                        axisLine={false}
                        tickLine={false}
                      />
                      <Tooltip
                        contentStyle={{
                          fontSize: 12,
                          borderRadius: 8,
                          border: '1px solid #e2e8f0',
                        }}
                      />
                      <Bar dataKey="count" name="Messages" fill="#0f172a" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </section>

          {/* Répartition par boîte et par dossier */}
          <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">Messages par boîte mail</h2>
                <button
                  type="button"
                  onClick={() => onNavigate('mailboxes')}
                  className="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
                >
                  Gérer les boîtes
                </button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-xs text-slate-500 border-b border-slate-200">
                    <tr>
                      <th className="text-left font-medium px-5 py-2.5">Boîte mail</th>
                      <th className="text-left font-medium px-3 py-2.5">Entreprise</th>
                      <th className="text-right font-medium px-3 py-2.5">Messages</th>
                      <th className="text-right font-medium px-5 py-2.5">Sync</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.messagesByMailbox.map((mb) => (
                      <tr key={mb.mailboxId} className="hover:bg-slate-50">
                        <td className="px-5 py-2.5 font-mono text-xs text-slate-900">{mb.email}</td>
                        <td className="px-3 py-2.5 text-xs text-slate-600">{mb.companyName}</td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-900">
                          {formatNumber(mb.count)}
                        </td>
                        <td
                          className={`px-5 py-2.5 text-right text-xs whitespace-nowrap ${
                            mb.isStale ? 'text-amber-700 font-medium' : 'text-slate-500'
                          }`}
                        >
                          {formatRelativeTime(mb.lastSyncAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">Volume par dossier surveillé</h2>
                <button
                  type="button"
                  onClick={() => onNavigate('folders')}
                  className="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
                >
                  Configurer
                </button>
              </div>
              {data.messagesByFolder.length > 0 && (
                <div className="px-5 pt-4 h-48 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={data.messagesByFolder.slice(0, 6)}
                      layout="vertical"
                      margin={{ top: 0, right: 16, left: 8, bottom: 0 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
                      <XAxis
                        type="number"
                        allowDecimals={false}
                        tick={{ fontSize: 11, fill: '#64748b' }}
                        axisLine={{ stroke: '#e2e8f0' }}
                        tickLine={false}
                      />
                      <YAxis
                        type="category"
                        dataKey="name"
                        width={140}
                        tick={{ fontSize: 11, fill: '#334155' }}
                        axisLine={false}
                        tickLine={false}
                      />
                      <Tooltip
                        contentStyle={{
                          fontSize: 12,
                          borderRadius: 8,
                          border: '1px solid #e2e8f0',
                        }}
                      />
                      <Bar dataKey="count" name="Messages présents" fill="#334155" radius={[0, 4, 4, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
              <div className="overflow-x-auto border-t border-slate-100 mt-2">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-xs text-slate-500 border-b border-slate-200">
                    <tr>
                      <th className="text-left font-medium px-5 py-2.5">Dossier</th>
                      <th className="text-left font-medium px-3 py-2.5">Boîte</th>
                      <th className="text-right font-medium px-5 py-2.5">Messages</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.messagesByFolder.map((f) => (
                      <tr key={f.folderId} className="hover:bg-slate-50">
                        <td className="px-5 py-2.5 text-xs text-slate-900 max-w-[260px] truncate" title={f.fullPath}>
                          {f.fullPath}
                        </td>
                        <td className="px-3 py-2.5 text-xs font-mono text-slate-500 truncate max-w-[160px]">
                          {f.mailboxEmail}
                        </td>
                        <td className="px-5 py-2.5 text-right font-mono tabular-nums text-slate-900">
                          {formatNumber(f.count)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* Parcours récents de messages vérifiés & événements */}
          <section className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Parcours de messages vérifiés</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Aucun déplacement n’est déduit sans correspondance confirmée.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('history')}
                  className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap cursor-pointer"
                >
                  Tout voir
                </button>
              </div>
              {data.recentJourneys.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">Aucun message suivi pour ces filtres.</div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {data.recentJourneys.map((msg) => (
                    <div key={msg.id} className="px-5 py-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-mono text-slate-700 truncate max-w-[320px]">
                          {msg.internetMessageId || msg.entryId || msg.id}
                        </span>
                        <span className="text-slate-500 whitespace-nowrap">
                          {msg.mailboxEmail} · {formatDateTime(msg.lastMovedAt || msg.firstSeenAt)}
                        </span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-slate-800">
                        {msg.movements.length === 0 ? (
                          <span className="font-medium">{msg.currentFolderPath}</span>
                        ) : (
                          <>
                            <span className="text-slate-600">{msg.movements[0].fromFolderPath || 'Origine'}</span>
                            {msg.movements.map((mv) => (
                              <React.Fragment key={mv.id}>
                                <ArrowRight className="w-3 h-3 text-slate-400 shrink-0" />
                                <span className="font-medium" title={RECONCILIATION_LABELS[mv.reconciliationMethod]}>
                                  {mv.toFolderPath.split('/').slice(-1)[0]}
                                </span>
                              </React.Fragment>
                            ))}
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900">Derniers événements</h2>
                <button
                  type="button"
                  onClick={() => onNavigate('history')}
                  className="text-xs font-medium text-blue-700 hover:underline whitespace-nowrap cursor-pointer"
                >
                  Ouvrir l’historique
                </button>
              </div>
              {data.recentEvents.length === 0 ? (
                <div className="p-6 text-sm text-slate-500">Aucun événement sur la période sélectionnée.</div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {data.recentEvents.slice(0, 7).map((ev) => (
                    <div key={ev.id} className="px-5 py-3 flex items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs">
                          <span className={`font-medium ${eventTypeColorClass(ev.eventType)}`}>
                            {EVENT_TYPE_LABELS[ev.eventType]}
                          </span>
                          {ev.companyName && (
                            <>
                              <span className="text-slate-300" aria-hidden="true">·</span>
                              <span className="text-slate-500">{ev.companyName}</span>
                            </>
                          )}
                        </div>
                        <p className="text-xs text-slate-700 mt-1 truncate">{ev.summary}</p>
                      </div>
                      <span className="text-xs text-slate-400 font-mono tabular-nums whitespace-nowrap shrink-0">
                        {formatRelativeTime(ev.occurredAt)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
