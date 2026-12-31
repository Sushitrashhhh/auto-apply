import crypto from "node:crypto";
import fs from "node:fs";
import { parseEnvLine } from "../src/lib/load-env";

const SECRET_KEYS = [
  "DATABASE_URL",
  "GMAIL_USER",
  "GMAIL_APP_PASSWORD",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "SERPER_API_KEY",
  "BRAVE_SEARCH_API_KEY",
  "PROOF_OF_WORK_URL",
  "OUTREACH_ENABLED",
  "SENDER_BLOCK_COOLDOWN_HOURS",
  "OUTREACH_SEND_CONFIRMATION",
] as const;

function parseEnvBlock(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (!parsed) continue;
    const [key, value] = parsed;
    if (value.trim()) {
      out[key] = value.trim();
    }
  }
  return out;
}

function appendGithubEnv(envFile: string, key: string, value: string): void {
  const delimiter = `GHENV_${crypto.randomBytes(8).toString("hex")}`;
  fs.appendFileSync(envFile, `${key}<<${delimiter}\n${value}\n${delimiter}\n`, "utf-8");
}

function stripOuterQuotes(val: string): string {
  const t = val.trim();
  if (
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
  ) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function main() {
  const fromBlock = parseEnvBlock(process.env.SECRET_AUTO_APPLY_ENV ?? "");
  const envFile = process.env.GITHUB_ENV;
  const resolved: Record<string, { value: string; source: string }> = {};

  for (const key of SECRET_KEYS) {
    const direct = stripOuterQuotes(process.env[`SECRET_${key}`] ?? "");
    if (direct) {
      resolved[key] = { value: direct, source: "secret" };
    } else if (fromBlock[key]) {
      resolved[key] = { value: fromBlock[key], source: "AUTO_APPLY_ENV" };
    }
  }

  for (const key of SECRET_KEYS) {
    const entry = resolved[key];
    if (!entry) {
      console.log(`  ${key}: EMPTY`);
      continue;
    }
    if (entry.value.length >= 4) {
      console.log(`::add-mask::${entry.value}`);
    }
    if (envFile) {
      appendGithubEnv(envFile, key, entry.value);
    }
    console.log(`  ${key}: SET (source=${entry.source})`);
  }

  if (!resolved.DATABASE_URL?.value) {
    console.error(
      "ERROR: DATABASE_URL is empty. Add DATABASE_URL (or paste your .env block into AUTO_APPLY_ENV) under Settings -> Secrets and variables -> Actions -> Repository secrets."
    );
    process.exit(1);
  }
}

main();
