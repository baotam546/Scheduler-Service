import { INestApplication, Logger } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import * as swaggerUi from 'swagger-ui-express';

const logger = new Logger('OpenApi');

/**
 * Candidate locations for openapi.yaml.
 *
 * The compiled entrypoint runs from dist/, while `ts-node` and the test harness
 * run from the project root, so the file sits one level up in one case and in
 * the working directory in the other.
 */
const CANDIDATES = [
  join(__dirname, '..', '..', 'openapi.yaml'),
  join(process.cwd(), 'openapi.yaml'),
];

function loadSpec(): { document: unknown; raw: string } | null {
  for (const path of CANDIDATES) {
    try {
      const raw = readFileSync(path, 'utf8');
      return { document: load(raw), raw };
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

/**
 * Serves the hand-written contract as browsable documentation.
 *
 * The spec is read from openapi.yaml rather than generated from decorators, so
 * openapi.yaml stays the single source of truth: it is the artifact the client
 * layer is built against, and it carries explanation — why availability returns
 * 200 with `available: false`, what an idempotent replay looks like — that
 * decorator-generated output would lose.
 *
 * Documentation is a convenience, never a startup dependency: if the file is
 * missing (a trimmed container image, say) the API still boots and only the
 * docs route is absent.
 */
export function mountOpenApi(app: INestApplication): void {
  const spec = loadSpec();

  if (!spec) {
    logger.warn(`openapi.yaml not found (looked in: ${CANDIDATES.join(', ')}); /docs disabled`);
    return;
  }

  const httpAdapter = app.getHttpAdapter().getInstance();

  // The raw contract, for client codegen and for diffing against the repo copy.
  httpAdapter.get('/openapi.yaml', (_req: unknown, res: { type: (t: string) => { send: (b: string) => void } }) => {
    res.type('application/yaml').send(spec.raw);
  });

  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(spec.document as swaggerUi.JsonObject, {
      customSiteTitle: 'Unified Service Scheduler API',
      swaggerOptions: {
        // Endpoints are few and the ordering in the file is deliberate
        // (catalog → availability → booking), so keep the author's order.
        docExpansion: 'list',
        defaultModelsExpandDepth: 2,
        tryItOutEnabled: true,
      },
    }),
  );

  logger.log('API documentation available at /docs');
}
