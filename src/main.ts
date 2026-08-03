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

  const port = app.get(ConfigService).get<number>('PORT', 3000);
  await app.listen(port, '0.0.0.0');
  rootLogger.info({ port }, 'service-scheduler listening');
}

void bootstrap();
