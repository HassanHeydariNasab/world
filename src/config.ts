import { z } from 'zod';

const configSchema = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/, hostname: /.+/ }),
  VALKEY_URL: z.url({ protocol: /^rediss?$/, hostname: /.+/ }),
  CRON_SECRET: z
    .string()
    .regex(/^(?:[A-Za-z0-9_-]{32,256})?$/)
    .default(''),
  HOST: z
    .string()
    .refine((value) => Boolean(value.trim()))
    .default('127.0.0.1'),
  PORT: z
    .string()
    .regex(/^\d+$/)
    .default('3000')
    .pipe(z.coerce.number<string>().int().min(1).max(65535)),
});

export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = configSchema.safeParse(env);
  if (!result.success) throw new Error(`${String(result.error.issues[0]!.path[0])} is invalid`);
  const config = result.data;
  return {
    databaseUrl: config.DATABASE_URL,
    valkeyUrl: config.VALKEY_URL,
    cronSecret: config.CRON_SECRET,
    host: config.HOST,
    port: config.PORT,
  };
}
