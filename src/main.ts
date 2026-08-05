// Telemetry must be first: the OpenTelemetry auto-instrumentations patch http,
// express, pg and ioredis as they are required, so anything imported above this
// line would never be traced.
import { startTelemetry } from './common/telemetry';
startTelemetry();

import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/http-exception.filter';
import { PinoLoggerService, rootLogger } from './common/logger';
import { mountOpenApi } from './common/openapi';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: new PinoLoggerService(),
    bufferLogs: true,
  });
  app.useGlobalFilters(new HttpExceptionFilter());
  mountOpenApi(app);
  app.enableShutdownHooks();

  const config = app.get(ConfigService);

  // The booking UI is served from its own origin, so the browser preflights
  // every non-GET call. `Idempotency-Key` has to be allowed explicitly — it is
  // not a CORS-safelisted request header, and without it a retrying client
  // would silently lose its idempotency guarantee.
  const corsOrigins = config.get<string>('CORS_ORIGINS', 'http://localhost:5173');
  app.enableCors({
    origin: corsOrigins === '*' ? true : corsOrigins.split(',').map((o) => o.trim()),
    allowedHeaders: ['Content-Type', 'Idempotency-Key'],
    exposedHeaders: ['Idempotent-Replay'],
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  });

  const port = config.get<number>('PORT', 3000);
  await app.listen(port, '0.0.0.0');
  rootLogger.info({ port }, 'service-scheduler listening');
}

void bootstrap();
