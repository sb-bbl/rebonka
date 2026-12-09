import 'dotenv/config';
import { z } from 'zod';

const EnvSchema = z.object({
  COINGECKO_API_KEY: z.string().min(1, 'COINGECKO_API_KEY is required in .env or environment'),
  COINGECKO_BASE_URL: z.string().url().default('https://pro-api.coingecko.com/api/v3'),
  SOLANA_RPC_URL: z.string().url().default('https://api.mainnet-beta.solana.com'),
  KAMINO_API_BASE_URL: z.string().url().default('https://api.kamino.finance'),
  JUPITER_API_BASE_URL: z.string().url().default('https://lite-api.jup.ag'),
  JUPITER_API_KEY: z.string().optional(),
});

export type AppEnv = z.infer<typeof EnvSchema>;

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (cachedEnv) return cachedEnv;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  cachedEnv = parsed.data;
  return cachedEnv;
}
