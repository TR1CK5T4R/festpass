import { loadTicketPrivateKey } from '@festpass/shared/server';
import { z } from 'zod';

// Every variable the API reads, in one place. A missing or malformed value stops the process at startup
// with a readable list, instead of failing later on the first request that happens to need it.
// A rate limit as "<burst>/<per minute>": 5/6 allows 5 requests at once, then 6 a minute (one every 10 s).
const rateLimit = (fallback: string) =>
  z
    .string()
    .regex(/^\d+\/\d+(\.\d+)?$/, 'Use <burst>/<per minute>, e.g. 5/6')
    .default(fallback)
    .transform((s) => {
      const [capacity, perMinute] = s.split('/').map(Number) as [number, number];
      return { capacity, refillPerSec: perMinute / 60 };
    })
    .refine((l) => l.capacity >= 1 && l.refillPerSec > 0, 'Burst and rate must be above 0');

// `KEY=` in .env arrives as an empty string; for optional values that means "not set".
const blankAsUnset = (v: unknown) => (v === '' ? undefined : v);

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: z.url(),
    REDIS_URL: z.url(),
    MONGODB_URI: z.url(),
    // HS256 is only as strong as its secret: 32+ characters, e.g. `openssl rand -base64 48`.
    JWT_ACCESS_SECRET: z.string().min(32),
    // Verifies waiting-room admission tokens (the worker signs them). Separate from the access token
    // secret, so neither kind of token can ever be passed off as the other.
    ADMISSION_TOKEN_SECRET: z.string().min(32),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(15 * 60),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),
    // Browser origins allowed to call the API with cookies, comma-separated (e.g. the web app).
    WEB_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((s) => s.split(',').map((o) => o.trim()))
      .pipe(z.array(z.url())),
    // How long a booking holds its tickets before they go back on sale if unpaid. Fractions are allowed
    // so tests can use a 2-second hold (0.034).
    HOLD_MINUTES: z.coerce.number().positive().max(60).default(10),
    // The Redis booking gate. "off" sends every booking straight to Postgres: only for comparing the two
    // in load tests. Bookings are correct either way; the gate only refuses a crowd sooner.
    BOOKING_GATE: z.enum(['on', 'off']).default('on'),
    // Token-bucket limits per endpoint. Login counts per IP + email, register per IP (generous: a whole
    // campus can share one public IP), orders and presign per user.
    RATE_LIMIT_LOGIN: rateLimit('5/5'),
    RATE_LIMIT_REGISTER: rateLimit('20/10'),
    RATE_LIMIT_ORDERS: rateLimit('10/30'),
    RATE_LIMIT_PRESIGN: rateLimit('10/10'),
    RATE_LIMIT_QUEUE_JOIN: rateLimit('10/30'),
    RATE_LIMIT_COPILOT: rateLimit('10/10'),
    // Razorpay, test mode only: a live key (rzp_live_...) is refused at startup. Optional so the app runs
    // without an account; POST /orders/:id/pay answers 503 until both are set.
    RAZORPAY_KEY_ID: z.preprocess(
      blankAsUnset,
      z
        .string()
        .startsWith('rzp_test_', 'Only Razorpay test keys (rzp_test_...) are allowed')
        .optional(),
    ),
    RAZORPAY_KEY_SECRET: z.preprocess(blankAsUnset, z.string().optional()),
    // The organizer copilot (Anthropic). Optional: without a key the copilot answers 503 and the rest of
    // the API is unaffected. Read only here, on the server; it never reaches the web app or the logs.
    ANTHROPIC_API_KEY: z.preprocess(blankAsUnset, z.string().startsWith('sk-ant-').optional()),
    COPILOT_MODEL: z.string().min(1).default('claude-haiku-5-5'),
    // Limits on one question: model calls, wall-clock time, and tokens (input + output, all calls).
    COPILOT_MAX_ITERATIONS: z.coerce.number().int().min(1).max(10).default(5),
    COPILOT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(45_000),
    COPILOT_TOKEN_BUDGET: z.coerce.number().int().min(1000).default(60_000),
    // Chosen by us and entered in Razorpay's webhook settings; signs every webhook. Without it,
    // POST /webhooks/razorpay answers 503 (Razorpay keeps retrying until it is set).
    RAZORPAY_WEBHOOK_SECRET: z.preprocess(blankAsUnset, z.string().min(16).optional()),
    // Bearer token Prometheus sends to GET /metrics (32+ characters). Unset: /metrics doesn't exist (404).
    METRICS_TOKEN: z.preprocess(blankAsUnset, z.string().min(32).optional()),
    // Signs ticket QR codes (Ed25519, PKCS#8 base64url from `pnpm keys:generate`). Parsed here, so a
    // missing or malformed key stops the API at startup, not on the first ticket.
    TICKET_SIGNING_PRIVATE_KEY: z.string().transform((value, ctx) => {
      try {
        return loadTicketPrivateKey(value);
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          message: `Not an Ed25519 private key (${(err as Error).message}); run pnpm keys:generate`,
        });
        return z.NEVER;
      }
    }),
    // Who may open the job dashboard (Bull Board) at /admin/queues, comma-separated. Empty: nobody.
    ADMIN_EMAILS: z
      .string()
      .default('')
      .transform((s) =>
        s
          .split(',')
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean),
      )
      .pipe(z.array(z.email())),
    // The web app's on-demand revalidation route, called when a public event changes. Same secret on both sides.
    WEB_REVALIDATE_URL: z.url().default('http://localhost:3000/api/revalidate'),
    REVALIDATE_SECRET: z.string().min(32),
    // S3-compatible storage: SeaweedFS locally, Cloudflare R2 in production (region "auto" there).
    S3_ENDPOINT: z.url(),
    S3_REGION: z.string().min(1).default('us-east-1'),
    S3_BUCKET: z.string().min(3),
    S3_ACCESS_KEY_ID: z.string().min(1),
    S3_SECRET_ACCESS_KEY: z.string().min(1),
    // Base URL that public objects (banners) are read from, without a trailing slash.
    S3_PUBLIC_URL: z.url().transform((u) => u.replace(/\/+$/, '')),
  })
  .refine((e) => e.ADMISSION_TOKEN_SECRET !== e.JWT_ACCESS_SECRET, {
    message: 'Must be different from JWT_ACCESS_SECRET',
    path: ['ADMISSION_TOKEN_SECRET'],
  })
  .refine((e) => !e.RAZORPAY_KEY_ID === !e.RAZORPAY_KEY_SECRET, {
    message: 'Set both RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET, or neither',
    path: ['RAZORPAY_KEY_SECRET'],
  });

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment variables:\n${problems.join('\n')}\nSee .env.example.`);
  }
  return result.data;
}

function loadEnv(): Env {
  try {
    return parseEnv(process.env);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}

export const env = loadEnv();
