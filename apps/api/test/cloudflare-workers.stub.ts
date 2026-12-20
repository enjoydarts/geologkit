/** WorkerEntrypoint base used only by the real OAuth provider in Node/Vitest. */
export class WorkerEntrypoint<Env = unknown> {
  protected readonly env?: Env;
  protected readonly ctx?: unknown;
  constructor(ctx?: unknown, env?: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
