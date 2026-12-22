/**
 * Fake /usr/bin/security holding generic passwords in a JSON file.
 * keychain.json: { "items": { "<service>\t<account>": "<value>" }, "locked": false, "deny": ["<service>\t<account>"] }
 */
import { join } from "node:path";
import { applyRules, fakeDir, loadState, readStdinSync, record, saveState } from "./common";

interface Keychain {
  items: Record<string, string>;
  locked?: boolean;
  deny?: string[];
}

const file = join(fakeDir(), "keychain.json");
const argv = process.argv.slice(2);

function run(args: string[]): number {
  const state = loadState<Keychain>(file, { items: {} });
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const key = `${flag("-s")}\t${flag("-a")}`;
  switch (args[0]) {
    case "find-generic-password": {
      if (state.locked) {
        process.stderr.write(
          "security: SecKeychainSearchCopyNext: User interaction is not allowed.\n",
        );
        return 36;
      }
      if (state.deny?.includes(key)) {
        process.stderr.write(
          "security: SecKeychainItemCopyContent: The user name or passphrase you entered is not correct.\n",
        );
        return 51;
      }
      const value = state.items[key];
      if (value === undefined) {
        process.stderr.write(
          "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\n",
        );
        return 44;
      }
      process.stdout.write(`${value}\n`);
      return 0;
    }
    case "add-generic-password": {
      if (state.locked) {
        process.stderr.write(
          "security: SecKeychainItemCreateFromContent: User interaction is not allowed.\n",
        );
        return 36;
      }
      const value = flag("-w");
      if (value === undefined) return 2;
      if (state.items[key] !== undefined && !args.includes("-U")) {
        process.stderr.write(
          "security: SecKeychainItemCreateFromContent: The specified item already exists in the keychain.\n",
        );
        return 45;
      }
      state.items[key] = value;
      saveState(file, state);
      return 0;
    }
    case "delete-generic-password": {
      if (state.items[key] === undefined) return 44;
      delete state.items[key];
      saveState(file, state);
      return 0;
    }
    default:
      process.stderr.write(`fake security: unsupported ${args[0]}\n`);
      return 1;
  }
}

/** Split one `security -i` line into words, honoring double quotes and backslash escapes. */
function words(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === "\\" && i + 1 < line.length) {
      current += line[++i];
      started = true;
    } else if (c === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(c)) {
      if (started) out.push(current);
      current = "";
      started = false;
    } else {
      current += c;
      started = true;
    }
  }
  if (started) out.push(current);
  return out;
}

if (argv[0] === "-i") {
  const stdin = readStdinSync();
  record("security", argv, { stdin });
  let code = 0;
  for (const line of stdin.split("\n")) {
    if (line.trim()) code = run(words(line)) || code;
  }
  process.exit(code);
}
record("security", argv);
await applyRules("security", argv);
process.exit(run(argv));
