// Jeton de session conservé strictement en mémoire JavaScript (jamais dans localStorage/sessionStorage).
let memorySessionToken: string | null = null;
let onUnauthorizedHandler: (() => void) | null = null;

export function setSessionToken(token: string | null): void {
  memorySessionToken = token;
}

export function getSessionToken(): string | null {
  return memorySessionToken;
}

export function registerUnauthorizedHandler(handler: () => void): void {
  onUnauthorizedHandler = handler;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (memorySessionToken) {
    headers.set('Authorization', `Bearer ${memorySessionToken}`);
  }

  const response = await fetch(path, {
    ...options,
    headers,
  });

  if (response.status === 401 && memorySessionToken && onUnauthorizedHandler) {
    onUnauthorizedHandler();
  }

  const contentType = response.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');

  if (!response.ok) {
    let message = `Erreur serveur (${response.status})`;
    if (isJson) {
      const payload = (await response.json()) as { error?: string };
      if (payload?.error) message = payload.error;
    }
    throw new ApiError(message, response.status);
  }

  return (isJson ? await response.json() : await response.text()) as T;
}

export async function downloadAuthenticatedFile(path: string, filename: string): Promise<void> {
  const headers = new Headers();
  if (memorySessionToken) {
    headers.set('Authorization', `Bearer ${memorySessionToken}`);
  }
  const response = await fetch(path, { headers });
  if (!response.ok) {
    throw new ApiError('Impossible de télécharger le fichier Excel.', response.status);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
