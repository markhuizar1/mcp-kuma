import { z } from 'zod';

export interface KumaConfig {
  /** KUMA_URL without a trailing slash, e.g. the internal Service address of Uptime Kuma. */
  url: string;
  username: string;
  password: string;
  /** KUMA_STALE_SECONDS: data older than this is reported as stale (default 300). */
  staleSeconds: number;
}

export interface ServerConfig {
  /** MCP_MODE: stdio (default, local tests) or http (Streamable HTTP with Bearer token). */
  mode: 'stdio' | 'http';
  /** PORT: HTTP listener port (default 3000). */
  port: number;
  /** MCP_HTTP_HOST: bind address of the HTTP listener (default 0.0.0.0). */
  host: string;
  /** AUTH_TOKEN: Bearer token. Required in http mode. */
  authToken?: string;
  /** MCP_MAX_SESSIONS: maximum live HTTP sessions (default 25). */
  maxSessions: number;
  /** MCP_AUTH_FAIL_LIMIT: failed auth attempts per client IP per 60 s before 429 (default 20; 0 disables). */
  authFailLimit: number;
}

export interface AppConfig {
  kuma: KumaConfig;
  server: ServerConfig;
}

/** Minimum length of AUTH_TOKEN in http mode. `openssl rand -hex 32` produces 64 characters. */
export const MIN_AUTH_TOKEN_LENGTH = 32;

type Env = Record<string, string | undefined>;

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Integer given as a plain decimal string within [min, max]; the default is used when the variable is unset. */
function integerVar(message: string, min: number, max: number, fallback: number) {
  return z
    .string({ error: message })
    .regex(/^\d+$/, { error: message })
    .transform(Number)
    .pipe(z.number().int({ error: message }).min(min, { error: message }).max(max, { error: message }))
    .default(fallback);
}

// Messages are fixed strings on purpose: zod's own messages can echo the invalid input, and a
// configuration error must name the variable without ever printing its value (passwords, tokens).
const EnvSchema = z
  .object({
    KUMA_URL: z
      .string({ error: 'is required' })
      .refine(isHttpUrl, { error: 'must be an http or https URL' })
      .transform((value) => value.replace(/\/+$/, '')),
    KUMA_USERNAME: z.string({ error: 'is required' }).min(1, { error: 'is required' }),
    KUMA_PASSWORD: z.string({ error: 'is required' }).min(1, { error: 'is required' }),
    KUMA_STALE_SECONDS: integerVar('must be a positive integer', 1, 86_400, 300),
    MCP_MODE: z.enum(['stdio', 'http'], { error: 'must be stdio or http' }).default('stdio'),
    PORT: integerVar('must be an integer from 1 to 65535', 1, 65_535, 3000),
    MCP_HTTP_HOST: z.string({ error: 'must be a host name or IP address' }).default('0.0.0.0'),
    AUTH_TOKEN: z.string({ error: 'must be a string' }).optional(),
    MCP_MAX_SESSIONS: integerVar('must be a positive integer', 1, 10_000, 25),
    MCP_AUTH_FAIL_LIMIT: integerVar('must be an integer of 0 or more', 0, 1_000_000, 20),
  })
  .superRefine((env, ctx) => {
    if (env.MCP_MODE !== 'http') return;
    if (!env.AUTH_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_TOKEN'],
        message: 'is required when MCP_MODE=http',
      });
    } else if (Array.from(env.AUTH_TOKEN).length < MIN_AUTH_TOKEN_LENGTH) {
      // The length is checked, never echoed: the message is fixed, like every other configuration message.
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_TOKEN'],
        message: `must be at least ${MIN_AUTH_TOKEN_LENGTH} characters`,
      });
    }
  });

/** Unset and empty variables are the same thing: the default applies. Values are never trimmed (passwords). */
function withoutBlanks(env: Env): Env {
  const out: Env = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') out[key] = value;
  }
  return out;
}

/**
 * Validates the process environment and returns the typed configuration. Throws one Error that lists
 * every invalid variable by name; the values themselves are never included in the message.
 */
export function loadConfig(env: Env = process.env): AppConfig {
  const result = EnvSchema.safeParse(withoutBlanks(env));
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${String(issue.path[0] ?? 'configuration')} ${issue.message}`);
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }

  const data = result.data;
  return {
    kuma: {
      url: data.KUMA_URL,
      username: data.KUMA_USERNAME,
      password: data.KUMA_PASSWORD,
      staleSeconds: data.KUMA_STALE_SECONDS,
    },
    server: {
      mode: data.MCP_MODE,
      port: data.PORT,
      host: data.MCP_HTTP_HOST,
      authToken: data.AUTH_TOKEN,
      maxSessions: data.MCP_MAX_SESSIONS,
      authFailLimit: data.MCP_AUTH_FAIL_LIMIT,
    },
  };
}
