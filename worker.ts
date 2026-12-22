import { env } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { createApp } from './server/app.ts';
import { D1Adapter } from './server/db/d1-adapter.ts';

const app = await createApp(new D1Adapter(env.DB), {
  databasePath: 'Cloudflare D1',
  serveFrontend: false,
  requireEnrollmentKey: true,
  requireInitialSetupKey: true,
  enableDemoTools: false,
});

app.listen(8787);

export default httpServerHandler({ port: 8787 });
