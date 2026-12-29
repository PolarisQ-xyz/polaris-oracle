import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { resolveCorsOrigins } from './cors-origins';
import { createCsrfGuard } from './csrf-guard';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
  );

  const origins = resolveCorsOrigins(process.env.CORS_ORIGINS);
  if (origins.length === 0) {
    // eslint-disable-next-line no-console
    console.warn(
      '[cors] CORS_ORIGINS not set — rejecting all cross-origin requests. ' +
        'Do not fall back to reflecting the request Origin here: this API now ' +
        'sets a session cookie (polaris_session) and `credentials: true` is ' +
        'required for the browser to send it, so `origin: true` + `credentials: ' +
        'true` would let any website on the internet ride a signed-in user\'s ' +
        'session (read it and trigger sponsored trades, e.g. transfer) — CORS ' +
        'is the only thing standing between a stranger\'s browser and that ' +
        'cookie. Fail closed instead, the way AdminGuard fails closed on a ' +
        'missing ADMIN_API_KEY.',
    );
  }
  app.enableCors({
    // `credentials: true` is what lets the browser actually send the
    // `polaris_session` cookie cross-origin (frontend :3000 -> backend
    // :3001) — without it, fetch's `credentials: 'include'` on the
    // frontend has nothing to work with. Because credentials are on, origin
    // must be an explicit allowlist, never `true`/`*` — `cors` reflects the
    // request's Origin verbatim when `origin: true`, which combined with
    // `credentials: true` lets any site ride the session cookie. An unset
    // CORS_ORIGINS fails closed (empty allowlist) rather than open.
    origin: origins,
    credentials: true,
  });
  // CORS hides responses but does not stop a cross-site form POST from
  // reaching a handler with the session cookie attached; see csrf-guard.ts.
  app.use(createCsrfGuard(origins));

  const port = Number(process.env.PORT ?? 3000);
  // Fly.io's proxy reaches machines over private IPv6 — an IPv4-only bind
  // ('0.0.0.0' or omitted) is unreachable despite the process reporting
  // "started". Bind the wildcard IPv6 address instead.
  await app.listen(port, '::');
  // Longer than the proxies in front of us keep an idle connection. Node's
  // default of 5s closes some just as a proxy sends a trade down them, which
  // the user sees as an error.
  app.getHttpServer().keepAliveTimeout = 125_000;
  // eslint-disable-next-line no-console
  console.log(`polaris-oracle listening on [::]:${port}`);
}

bootstrap().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error('[bootstrap] Fatal startup error — exiting:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  // eslint-disable-next-line no-console
  console.error('[process] Unhandled promise rejection:', reason instanceof Error ? reason.message : String(reason));
  process.exit(1);
});
