export default async function globalTeardown(): Promise<void> {
  await globalThis.__POSTGRES__?.stop();
  await globalThis.__REDIS__?.stop();
}
