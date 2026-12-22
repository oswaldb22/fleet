import template from "./cloud-init.sh" with { type: "text" };

export interface UserDataInput {
  name: string;
  sshUser: string;
  publicKey: string;
  authKey: string;
  setupScript?: string;
}

const b64 = (s: string) =>
  Buffer.from(s)
    .toString("base64")
    .replace(/(.{76})/g, "$1\n");

/** The first-boot script with its values filled in. Holds the auth key: pass it only as user-data. */
export function renderUserData(input: UserDataInput): string {
  const values: Record<string, string> = {
    __FLEET_NAME__: input.name,
    __FLEET_USER__: input.sshUser,
    __FLEET_HAS_SETUP__: input.setupScript === undefined ? "no" : "yes",
    __FLEET_PUBLIC_KEY_B64__: b64(`${input.publicKey.trim()}\n`),
    __FLEET_AUTH_KEY_B64__: b64(input.authKey.trim()),
    __FLEET_SETUP_B64__: b64(input.setupScript ?? ""),
  };
  return template.replace(/__FLEET_[A-Z0-9_]+__/g, (token: string) => values[token] ?? token);
}
