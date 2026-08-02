// Integration suites boot a real Nest application against real containers;
// container startup plus migration can exceed Jest's default timeout on a cold
// image cache.
jest.setTimeout(180_000);
