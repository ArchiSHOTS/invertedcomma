// Minimal types for the Workers-only modules used by worker/index.ts.
declare module "cloudflare:node" {
  export function httpServerHandler(opts: { port: number }): unknown;
}
declare module "cloudflare:workers" {
  export function waitUntil(p: Promise<unknown>): void;
}
declare module "*.gz" {
  const data: ArrayBuffer;
  export default data;
}
interface ExecutionContext { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void }
interface ScheduledController { cron: string; scheduledTime: number }
