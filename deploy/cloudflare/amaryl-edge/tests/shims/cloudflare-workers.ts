export abstract class DurableObject<Env = unknown, Props = unknown> {
  protected ctx: DurableObjectState<Props>;
  protected env: Env;

  constructor(ctx: DurableObjectState<Props>, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  fetch?(_request: Request): Response | Promise<Response>;
  alarm?(): void | Promise<void>;
}
