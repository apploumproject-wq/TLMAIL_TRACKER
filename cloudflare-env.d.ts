import type { D1DatabaseLike } from './server/db/d1-adapter.ts';

declare module 'cloudflare:workers' {
  export const env: { DB: D1DatabaseLike };
}

declare module 'cloudflare:node' {
  export function httpServerHandler(options: { port: number }): {
    fetch(request: Request): Promise<Response>;
  };
}
