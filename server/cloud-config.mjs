export function postgresUrl(env = process.env) {
  return (
    env.DATABASE_URL ||
    env.POSTGRES_URL ||
    env.STORAGE_DATABASE_URL ||
    env.STORAGE_URL ||
    env.NEON_DATABASE_URL
  );
}
export function cloudConfig(env = process.env) {
  const postgres = postgresUrl(env);
  const provider =
    postgres || !(env.TURSO_DATABASE_URL || env.TURSO_AUTH_TOKEN)
      ? "neon"
      : "turso";
  const missing =
    provider === "neon"
      ? postgres
        ? []
        : ["DATABASE_URL"]
      : ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"].filter((key) => !env[key]);
  return {
    provider,
    missing: [
      ...missing,
      ...["ADMIN_PASSWORD", "CRON_SECRET"].filter((key) => !env[key]),
    ],
  };
}
