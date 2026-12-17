const { z } = require('zod');
require('dotenv').config();

// Fail fast at boot if a required secret/config value is missing, rather than failing later
// inside a request handler with a confusing downstream error.
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  // How many proxies sit in front of the app (Render, Fly, nginx...). 0 on your own computer, 1 behind one
  // proxy. Without it every visitor looks like the proxy and shares one rate limit.
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be set to a long random value'),
  JWT_EXPIRES_IN: z.string().default('15m'),
  AI_SESSION_SECRET: z.string().min(16, 'AI_SESSION_SECRET must be set to a long random value'),
  // Automatic texts through an n8n workflow. Leave N8N_WEBHOOK_URL empty and nothing is ever sent
  // automatically. See docs/DEPLOY.md.
  N8N_WEBHOOK_URL: z.string().url('N8N_WEBHOOK_URL must be a full URL').optional().or(z.literal('').transform(() => undefined)),
  N8N_WEBHOOK_SECRET: z.string().min(16, 'N8N_WEBHOOK_SECRET must be at least 16 characters').optional().or(z.literal('').transform(() => undefined)),
  N8N_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
  NOTIFY_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
}).refine((v) => !v.N8N_WEBHOOK_URL || v.N8N_WEBHOOK_SECRET, {
  message: 'N8N_WEBHOOK_SECRET is required when N8N_WEBHOOK_URL is set',
  path: ['N8N_WEBHOOK_SECRET'],
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  // Intentionally not using the shared logger here: this runs before the app (and the logger's
  // config) exists, and a misconfigured environment is exactly the case where we must not depend
  // on anything else having started correctly.
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors, parsed.error.flatten().formErrors);
  process.exit(1);
}

module.exports = parsed.data;
