declare module 'cloudflare:workers' {
  export const env: { DB: import('./server/db/d1-adapter.ts').D1DatabaseLike };
}

declare module 'cloudflare:node' {
  export function httpServerHandler(options: { port: number }): {
    fetch(request: Request): Promise<Response>;
  };
}
