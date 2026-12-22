import type { Context } from "../context";
import { FleetError, toFleetError, usageError } from "../errors";
import { callerIdentity } from "../providers/aws";
import { type AccountRecord, loadAccounts, saveAccount } from "../state/accounts";
import { validateName } from "../state/hosts";

export interface AddAccountInput {
  alias: string;
  provider?: string;
  profile?: string;
  makeDefault: boolean;
}

/**
 * Record a reference to an existing AWS profile. No credential is read or stored; the
 * profile's account is resolved once, if it can be, so later mutations can verify it.
 */
export async function addAccount(ctx: Context, input: AddAccountInput) {
  const alias = validateName(input.alias, "account alias");
  if (input.provider !== "aws") {
    throw usageError(
      input.provider === undefined
        ? "--provider is required."
        : `Unknown provider ${input.provider}.`,
      "Use --provider aws.",
    );
  }
  if (!input.profile)
    throw usageError("--profile is required.", "Name an AWS CLI profile: --profile PROFILE.");
  if (!/^[A-Za-z0-9_.+@-]{1,64}$/.test(input.profile)) {
    throw usageError(
      `${input.profile} is not a valid AWS profile name.`,
      "Use the profile's name from ~/.aws/config.",
    );
  }
  const record: AccountRecord = { provider: "aws", profile: input.profile };
  let warning: string | undefined;
  try {
    // Any region serves STS; the profile's own region is not needed for identity.
    const identity = await callerIdentity(ctx, { profile: input.profile, region: "us-east-1" });
    if (/^\d{12}$/.test(identity.account)) record.account_id = identity.account;
  } catch (error) {
    const e = toFleetError(error);
    if (e.code === "tool_missing") throw e;
    warning = `${e.message} The reference is saved; Fleet resolves the account before the first mutation.${e.remedy ? ` ${e.remedy}` : ""}`;
  }
  const existing = loadAccounts(ctx).accounts[alias];
  if (existing?.account_id && record.account_id && existing.account_id !== record.account_id) {
    throw new FleetError(
      "conflict",
      "account_mismatch",
      `Profile ${input.profile} now resolves to account ${record.account_id}, but ${alias} was recorded for ${existing.account_id}.`,
      {
        remedy: "Check the profile, or add it under another alias.",
        details: { alias, recorded: existing.account_id, resolved: record.account_id },
      },
    );
  }
  await saveAccount(ctx, alias, record, input.makeDefault);
  const accounts = loadAccounts(ctx);
  return {
    alias,
    provider: record.provider,
    profile: record.profile,
    accountId: record.account_id ?? existing?.account_id ?? null,
    default: accounts.default === alias || Object.keys(accounts.accounts).length === 1,
    warning: warning ?? null,
  };
}

export function listAccounts(ctx: Context) {
  const { accounts, default: def } = loadAccounts(ctx);
  const aliases = Object.keys(accounts).sort();
  return {
    accounts: aliases.map((alias) => {
      const r = accounts[alias] as AccountRecord;
      return {
        alias,
        provider: r.provider,
        profile: r.profile,
        accountId: r.account_id ?? null,
        default: def === alias || aliases.length === 1,
      };
    }),
  };
}
