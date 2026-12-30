export type DataOrigin = 'real' | 'demo';

export type UserRole = 'admin' | 'manager';

export type AgentStatus = 'online' | 'idle' | 'disconnected' | 'revoked';

export type DetectionStatus = 'pending' | 'detected' | 'missing';

export type EventType =
  | 'new_message'
  | 'message_moved'
  | 'message_detected'
  | 'sync_completed'
  | 'agent_disconnected';

export type ReconciliationMethod =
  | 'internet_message_id'
  | 'entry_id'
  | 'explicit_move'
  | 'fingerprint';

export interface UserSummary {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface Company {
  id: string;
  name: string;
  siret: string | null;
  contactName: string | null;
  contactEmail: string | null;
  notes: string | null;
  isActive: boolean;
  dataOrigin: DataOrigin;
  createdAt: string;
  updatedAt: string;
  mailboxCount: number;
  monitoredMailboxCount: number;
  folderCount: number;
  monitoredFolderCount: number;
  totalMessages: number;
  newMessagesPeriod: number;
  movedMessagesPeriod: number;
  lastSyncAt: string | null;
}

export interface Mailbox {
  id: string;
  companyId: string;
  companyName: string;
  email: string;
  displayName: string | null;
  detectionStatus: DetectionStatus;
  monitoringEnabled: boolean;
  lastSyncAt: string | null;
  lastAgentId: string | null;
  lastAgentName: string | null;
  totalMessages: number;
  detectedFolderCount: number;
  monitoredFolderCount: number;
  isStale: boolean;
  dataOrigin: DataOrigin;
  createdAt: string;
  updatedAt: string;
}

export interface MailFolder {
  id: string;
  mailboxId: string;
  mailboxEmail: string;
  companyId: string;
  companyName: string;
  parentFolderId: string | null;
  externalFolderId: string | null;
  name: string;
  fullPath: string;
  depth: number;
  isTechnical: boolean;
  isArchive: boolean;
  isMonitored: boolean;
  currentMessageCount: number;
  lastCountedAt: string | null;
  dataOrigin: DataOrigin;
}

export interface MessageMovement {
  id: string;
  messageId: string;
  fromFolderId: string | null;
  fromFolderPath: string | null;
  toFolderId: string;
  toFolderPath: string;
  movedAt: string;
  reconciliationMethod: ReconciliationMethod;
}

export interface TrackedMessage {
  id: string;
  mailboxId: string;
  mailboxEmail: string;
  companyId: string;
  companyName: string;
  internetMessageId: string | null;
  entryId: string | null;
  fingerprint: string | null;
  currentFolderId: string;
  currentFolderPath: string | null;
  currentFolderIsMonitored: boolean;
  isPresent: boolean;
  receivedAt: string | null;
  senderEmail: string | null;
  subject: string | null;
  firstSeenAt: string;
  lastMovedAt: string | null;
  lastSeenAt: string;
  moveCount: number;
  dataOrigin: DataOrigin;
  movements: MessageMovement[];
}

export interface EmailEvent {
  id: string;
  eventType: EventType;
  companyId: string | null;
  companyName: string | null;
  mailboxId: string | null;
  mailboxEmail: string | null;
  agentId: string | null;
  agentName: string | null;
  messageId: string | null;
  internetMessageId: string | null;
  receivedAt: string | null;
  senderEmail: string | null;
  subject: string | null;
  fromFolderPath: string | null;
  toFolderPath: string | null;
  reconciliationMethod: ReconciliationMethod | null;
  summary: string;
  occurredAt: string;
  dataOrigin: DataOrigin;
}

export interface AgentRecord {
  id: string;
  installationId: string;
  hostname: string;
  displayName: string;
  windowsUser: string | null;
  outlookVersion: string | null;
  agentVersion: string | null;
  status: AgentStatus;
  computedStatus: AgentStatus;
  isStale: boolean;
  lastSeenAt: string | null;
  lastSyncAt: string | null;
  detectedMailboxCount: number;
  totalSyncCount: number;
  dataOrigin: DataOrigin;
  createdAt: string;
  updatedAt: string;
}

export interface SyncRunRecord {
  id: string;
  agentId: string;
  agentName: string;
  mailboxEmail: string;
  idempotencyKey: string;
  syncedAt: string;
  newMessagesCount: number;
  movedMessagesCount: number;
  foldersUpdatedCount: number;
  status: string;
  dataOrigin: DataOrigin;
}

export interface DashboardData {
  origin: DataOrigin;
  generatedAt: string;
  dailyKpis: {
    dayStart: string;
    byFolder: Array<{
      folderId: string;
      folderName: string;
      folderPath: string;
      mailboxId: string;
      mailboxEmail: string;
      companyName: string;
      startCount: number;
      incomingToday: number;
      currentCount: number;
      exitedToday: number;
      baselineAt: string;
    }>;
    countHistory: Array<{
      capturedAt: string;
      messageCount: number;
    }>;
  };
  kpis: {
    activeCompanies: number;
    totalCompanies: number;
    monitoredMailboxes: number;
    totalMailboxes: number;
    monitoredFolders: number;
    totalMessagesCurrent: number;
    totalTrackedMessages: number;
    newMessagesInPeriod: number;
    movedMessagesInPeriod: number;
    totalEventsInPeriod: number;
    lastSyncAt: string | null;
    connectedAgents: number;
    idleAgents: number;
    disconnectedAgents: number;
    staleMailboxes: number;
  };
  messagesByCompany: Array<{
    companyId: string;
    companyName: string;
    count: number;
    mailboxCount: number;
  }>;
  messagesByMailbox: Array<{
    mailboxId: string;
    email: string;
    companyName: string;
    count: number;
    monitoredFolderCount: number;
    lastSyncAt: string | null;
    isStale: boolean;
  }>;
  messagesByFolder: Array<{
    folderId: string;
    name: string;
    fullPath: string;
    mailboxEmail: string;
    companyName: string;
    count: number;
  }>;
  eventsTimeline: Array<{
    date: string;
    newMessages: number;
    movedMessages: number;
    syncs: number;
  }>;
  recentEvents: EmailEvent[];
  recentJourneys: TrackedMessage[];
  alerts: Array<{
    severity: 'warning' | 'error';
    title: string;
    detail: string;
    targetView: 'agents' | 'mailboxes';
  }>;
}

export interface SystemSettings {
  agentStaleMinutes: number;
  dataStaleMinutes: number;
  enrollmentKeyRequired: boolean;
  databaseDriver: 'sqlite' | 'd1';
  databasePath: string;
  realCounts: {
    companies: number;
    mailboxes: number;
    messages: number;
    events: number;
    agents: number;
  };
  demoCounts: {
    companies: number;
    mailboxes: number;
    messages: number;
    events: number;
    agents: number;
  };
}
