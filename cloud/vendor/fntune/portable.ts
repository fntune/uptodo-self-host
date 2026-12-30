/** The host owns committed leases and must condition each settlement on the current lease. */
export interface DurableJobOptions<Job extends { readonly attempt: number }, Result> {
  readonly maxAttempts: number;
  /** Bounds authorization and execution. The host sets separate database deadlines. */
  readonly timeoutMs: number;
  /** Claim one due job atomically. Increment its one-based attempt or return null. */
  claim(jobId: string): Promise<Job | null>;
  /** Read current permission before execution and again before publication. */
  authorize(job: Job): Promise<boolean>;
  execute(job: Job, signal: AbortSignal): Promise<Result>;
  complete(job: Job, result: Result): Promise<void>;
  fail(job: Job, error: unknown): Promise<void>;
  /** Retain the next due time before returning. */
  retry(job: Job, error: unknown): Promise<void>;
  /** Return true only when replay is safe, including after cancellation or a lost reply. */
  shouldRetry(error: unknown): boolean;
}

export class DurableJobError extends Error {
  constructor(
    readonly code: "JOB_INVALID" | "JOB_FORBIDDEN" | "JOB_TIMEOUT" | "JOB_ATTEMPTS_EXHAUSTED",
    message: string,
  ) {
    super(message);
    this.name = "DurableJobError";
  }
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && /^[!-~]+$/.test(value);
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

async function executeAuthorized<Job extends { readonly attempt: number }, Result>(
  job: Job,
  options: DurableJobOptions<Job, Result>,
  signal: AbortSignal,
): Promise<Result> {
  async function checkPermission() {
    signal.throwIfAborted();
    const allowed = await options.authorize(job);
    signal.throwIfAborted();
    if (allowed !== true)
      throw new DurableJobError("JOB_FORBIDDEN", "Current permission is required");
  }

  await checkPermission();
  const result = await options.execute(job, signal);
  await checkPermission();
  return result;
}

async function executeWithDeadline<Job extends { readonly attempt: number }, Result>(
  job: Job,
  options: DurableJobOptions<Job, Result>,
): Promise<Result> {
  const controller = new AbortController();
  const timeout = new DurableJobError("JOB_TIMEOUT", "The job exceeded its execution deadline");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(timeout);
      controller.abort(timeout);
    }, options.timeoutMs);
  });
  try {
    return await Promise.race([executeAuthorized(job, options, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Process one durable claim. A denied operation fails permanently. A failed settlement propagates
 * to the consumer without another write. The host must recover expired leases and missed sends.
 */
export async function runDurableJob<Job extends { readonly attempt: number }, Result>(
  jobId: string,
  options: DurableJobOptions<Job, Result>,
): Promise<"skipped" | "completed" | "failed" | "retry"> {
  if (
    !isIdentifier(jobId) ||
    !positiveInteger(options.maxAttempts) ||
    !positiveInteger(options.timeoutMs) ||
    options.timeoutMs > 2_147_483_647
  )
    throw new DurableJobError("JOB_INVALID", "Invalid job ID, attempt limit or execution deadline");
  const job = await options.claim(jobId);
  if (job === null) return "skipped";
  if (!positiveInteger(job.attempt))
    throw new DurableJobError("JOB_INVALID", "A claim requires a positive integer attempt");
  if (job.attempt > options.maxAttempts) {
    await options.fail(
      job,
      new DurableJobError("JOB_ATTEMPTS_EXHAUSTED", "Attempt limit exceeded"),
    );
    return "failed";
  }

  let result: Result;
  try {
    result = await executeWithDeadline(job, options);
  } catch (error) {
    const denied = error instanceof DurableJobError && error.code === "JOB_FORBIDDEN";
    if (!denied && job.attempt < options.maxAttempts && options.shouldRetry(error)) {
      await options.retry(job, error);
      return "retry";
    }
    await options.fail(job, error);
    return "failed";
  }
  await options.complete(job, result);
  return "completed";
}

/** Opaque identities only. The host loads scope, permission and task input from the claimed job. */
export interface JobWakeup {
  readonly jobId: string;
  readonly deliveryId: string;
}

/** Accept a strict JSON object with two printable ASCII identifiers of at most 256 characters. */
export function parseJobWakeup(value: unknown): JobWakeup {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !("jobId" in value) ||
    !("deliveryId" in value) ||
    !Object.hasOwn(value, "jobId") ||
    !Object.hasOwn(value, "deliveryId") ||
    !isIdentifier(value.jobId) ||
    !isIdentifier(value.deliveryId)
  )
    throw new DurableJobError("JOB_INVALID", "Invalid job wake-up");
  return { jobId: value.jobId, deliveryId: value.deliveryId };
}

export const CLOUDFLARE_MAX_DELAY_SECONDS = 86_400;
export const VERCEL_MAX_RETENTION_SECONDS = 604_800;
const VERCEL_DELIVERY_WINDOW_SECONDS = 60;

function validateDelay(seconds: number, maximum: number): void {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > maximum)
    throw new DurableJobError("JOB_INVALID", "Delay is outside the queue delivery interval");
}

export interface CloudflareQueueBinding<Body> {
  send(body: Body, options: { contentType: "json"; delaySeconds: number }): Promise<unknown>;
}

/** Wait for Cloudflare to accept the send. The durable claim handles duplicate deliveries. */
export function createCloudflareWakeup(queue: CloudflareQueueBinding<JobWakeup>) {
  return async (message: JobWakeup, delaySeconds = 0): Promise<void> => {
    validateDelay(delaySeconds, CLOUDFLARE_MAX_DELAY_SECONDS);
    await queue.send(parseJobWakeup(message), { contentType: "json", delaySeconds });
  };
}

export interface VercelQueueBinding {
  send(
    topic: string,
    body: JobWakeup,
    options: { idempotencyKey: string; delaySeconds: number; retentionSeconds: number },
  ): Promise<unknown>;
}

/** Reuse one delivery ID for duplicate publishes. Give the next scheduled attempt a new ID. */
export function createVercelWakeup(client: VercelQueueBinding, topic: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(topic))
    throw new DurableJobError("JOB_INVALID", "Invalid Vercel topic");
  return async (message: JobWakeup, delaySeconds = 0): Promise<void> => {
    validateDelay(delaySeconds, VERCEL_MAX_RETENTION_SECONDS - VERCEL_DELIVERY_WINDOW_SECONDS);
    const body = parseJobWakeup(message);
    await client.send(topic, body, {
      idempotencyKey: body.deliveryId,
      delaySeconds,
      retentionSeconds: VERCEL_MAX_RETENTION_SECONDS,
    });
  };
}
