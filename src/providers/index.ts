/** The registry of providers with a lifecycle. An SSH host has none. */
import { FleetError } from "../errors";
import { azureProvider } from "./azure";
import { awsProvider } from "./ec2";
import type { Provider, ProviderName } from "./provider";

const PROVIDERS: Record<ProviderName, Provider> = { aws: awsProvider, azure: azureProvider };

export const PROVIDER_NAMES = Object.keys(PROVIDERS) as ProviderName[];

export const isProviderName = (name: unknown): name is ProviderName =>
  typeof name === "string" && Object.hasOwn(PROVIDERS, name);

export function providerFor(name: string): Provider {
  if (!isProviderName(name)) {
    throw new FleetError("invalidInput", "unknown_provider", `Unknown provider ${name}.`, {
      remedy: `Fleet knows: ${PROVIDER_NAMES.join(", ")}.`,
    });
  }
  return PROVIDERS[name];
}
