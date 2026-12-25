import { join } from "node:path";
import type { Context } from "../context";
import { FleetError, usageError } from "../errors";
import type { ProviderName } from "../providers/provider";
import { configError, readToml, writeToml } from "./files";
import { validateName } from "./hosts";
import { withLock } from "./lock";
import type { TomlTable } from "./toml";

export interface AccountRecord {
  provider: ProviderName;
  profile: string;
  /** The account the profile resolved to when it was recorded; mutations verify against it. */
  account_id?: string;
}

/** What a recorded account ID looks like, per provider. The adapters hold the same rule. */
const ACCOUNT_ID: Record<ProviderName, { pattern: RegExp; rule: string }> = {
  aws: { pattern: /^\d{12}$/, rule: "12 digits" },
  azure: {
    pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    rule: "a subscription ID",
  },
};

export interface Accounts {
  default?: string;
  accounts: Record<string, AccountRecord>;
}

export const accountsPath = (ctx: Context) => join(ctx.configDir, "accounts.toml");

export function loadAccounts(ctx: Context): Accounts {
  const path = accountsPath(ctx);
  const doc = readToml(path);
  if (!doc) return { accounts: {} };
  const accounts: Record<string, AccountRecord> = {};
  for (const [alias, raw] of Object.entries((doc.accounts ?? {}) as TomlTable)) {
    const r = raw as Record<string, unknown>;
    const bad = (problem: string) =>
      configError(
        path,
        `account ${alias}: ${problem}`,
        `Correct [accounts.${alias}] by hand, or remove it.`,
      );
    if (r.provider !== "aws" && r.provider !== "azure")
      throw bad('provider must be "aws" or "azure".');
    if (typeof r.profile !== "string" || !r.profile) throw bad("profile is missing.");
    const id = ACCOUNT_ID[r.provider];
    if (r.account_id !== undefined && !id.pattern.test(String(r.account_id)))
      throw bad(`account_id must be ${id.rule}.`);
    accounts[alias] = r as unknown as AccountRecord;
  }
  const def = typeof doc.default === "string" ? doc.default : undefined;
  if (def !== undefined && !accounts[def]) {
    throw configError(
      path,
      `default names ${def}, which is not an account.`,
      "Fix default = or remove it.",
    );
  }
  return { default: def, accounts };
}

export async function saveAccount(
  ctx: Context,
  alias: string,
  record: AccountRecord,
  makeDefault: boolean,
) {
  await withLock(ctx, "config", async () => {
    const current = loadAccounts(ctx);
    const existing = current.accounts[alias];
    if (
      existing &&
      (existing.profile !== record.profile || existing.provider !== record.provider)
    ) {
      throw new FleetError(
        "conflict",
        "account_conflict",
        `Account ${alias} already references profile ${existing.profile}.`,
        {
          remedy: "Choose another alias.",
          details: { alias, existing },
        },
      );
    }
    current.accounts[alias] = { ...existing, ...record };
    writeToml(accountsPath(ctx), {
      ...(makeDefault ? { default: alias } : current.default ? { default: current.default } : {}),
      accounts: current.accounts as unknown as TomlTable,
    });
  });
}

/** Pick the account: the flag, else the only one, else the recorded default; several and none chosen is exit 2. */
export function resolveAccount(
  ctx: Context,
  flag?: string,
): { alias: string; record: AccountRecord } {
  const { accounts, default: def } = loadAccounts(ctx);
  const aliases = Object.keys(accounts).sort();
  if (flag !== undefined) {
    validateName(flag, "account alias");
    const record = accounts[flag];
    if (!record) {
      throw new FleetError("unknownTarget", "unknown_account", `No account named ${flag}.`, {
        remedy: aliases.length
          ? `Use one of: ${aliases.join(", ")}.`
          : `Add one with fleet account add ${flag} --provider aws --profile PROFILE.`,
        details: { account: flag, accounts: aliases },
      });
    }
    return { alias: flag, record };
  }
  if (aliases.length === 0) {
    throw new FleetError("unknownTarget", "no_accounts", "No AWS account is configured.", {
      remedy: "Add one with fleet account add ALIAS --provider aws --profile PROFILE.",
    });
  }
  if (aliases.length === 1)
    return { alias: aliases[0] as string, record: accounts[aliases[0] as string] as AccountRecord };
  if (def) return { alias: def, record: accounts[def] as AccountRecord };
  throw usageError(
    `Several accounts are configured (${aliases.join(", ")}) and none was chosen.`,
    `Pass --account with one of: ${aliases.join(", ")}.`,
    { accounts: aliases },
  );
}
