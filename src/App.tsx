import React, { useCallback, useEffect, useState } from 'react';
import { AppShell } from './components/AppShell';
import type { NavSection } from './components/AppShell';
import { AuthGate } from './components/AuthGate';
import { apiRequest, registerUnauthorizedHandler, setSessionToken } from './lib/api';
import { DashboardView } from './views/DashboardView';
import { CompaniesView } from './views/CompaniesView';
import { MailboxesView } from './views/MailboxesView';
import { FoldersView } from './views/FoldersView';
import { HistoryView } from './views/HistoryView';
import { AgentsView } from './views/AgentsView';
import { SettingsView } from './views/SettingsView';
import type { DataOrigin, UserSummary } from './types';

export default function App() {
  const [booting, setBooting] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [user, setUser] = useState<UserSummary | null>(null);

  const [activeSection, setActiveSection] = useState<NavSection>('dashboard');
  const [origin, setOrigin] = useState<DataOrigin>('real');
  const [focusedMailboxId, setFocusedMailboxId] = useState<string | undefined>(undefined);
  const [refreshTick, setRefreshTick] = useState(0);
  const [loadingDemo, setLoadingDemo] = useState(false);

  const bumpRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    registerUnauthorizedHandler(() => {
      setSessionToken(null);
      setUser(null);
    });

    const checkAuth = async () => {
      try {
        const res = await apiRequest<{
          needsSetup: boolean;
          authenticated: boolean;
          user: UserSummary | null;
        }>('/api/auth/status');
        setNeedsSetup(res.needsSetup);
        setUser(res.authenticated ? res.user : null);
      } catch {
        setNeedsSetup(false);
        setUser(null);
      } finally {
        setBooting(false);
      }
    };

    void checkAuth();
  }, []);

  const handleLogout = async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    } finally {
      setSessionToken(null);
      setUser(null);
      setActiveSection('dashboard');
    }
  };

  const handleLoadDemo = async () => {
    setLoadingDemo(true);
    try {
      await apiRequest('/api/demo/seed', { method: 'POST' });
      setOrigin('demo');
      bumpRefresh();
    } finally {
      setLoadingDemo(false);
    }
  };

  if (booting) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Chargement de TLMail Tracking...
      </div>
    );
  }

  if (!user) {
    return (
      <AuthGate
        needsSetup={needsSetup}
        onAuthenticated={(loggedUser) => {
          setNeedsSetup(false);
          setUser(loggedUser);
        }}
      />
    );
  }

  return (
    <AppShell
      activeSection={activeSection}
      onNavigate={(section) => {
        if (section !== 'folders') setFocusedMailboxId(undefined);
        setActiveSection(section);
      }}
      origin={origin}
      onOriginChange={(next) => {
        setOrigin(next);
        setFocusedMailboxId(undefined);
      }}
      user={user}
      onLogout={() => void handleLogout()}
    >
      {activeSection === 'dashboard' && (
        <DashboardView
          origin={origin}
          onNavigate={setActiveSection}
          onLoadDemo={handleLoadDemo}
          loadingDemo={loadingDemo}
          refreshTick={refreshTick}
        />
      )}
      {activeSection === 'companies' && (
        <CompaniesView origin={origin} onDataChanged={bumpRefresh} />
      )}
      {activeSection === 'mailboxes' && (
        <MailboxesView
          origin={origin}
          onDataChanged={bumpRefresh}
          onOpenFolders={(mbId) => {
            setFocusedMailboxId(mbId);
            setActiveSection('folders');
          }}
        />
      )}
      {activeSection === 'folders' && (
        <FoldersView
          origin={origin}
          initialMailboxId={focusedMailboxId}
          onDataChanged={bumpRefresh}
        />
      )}
      {activeSection === 'history' && <HistoryView origin={origin} />}
      {activeSection === 'agents' && (
        <AgentsView origin={origin} onDataChanged={bumpRefresh} />
      )}
      {activeSection === 'settings' && (
        <SettingsView
          origin={origin}
          onOriginChange={setOrigin}
          onDataChanged={bumpRefresh}
        />
      )}
    </AppShell>
  );
}
