import { StringDecoder } from "node:string_decoder";
import type { Context } from "../context";
import { FleetError } from "../errors";

const typedInput = {
  buffer: "",
  ended: false,
  listening: false,
  dropLineFeed: false,
  wake: undefined as (() => void) | undefined,
};

async function waitForInput(): Promise<boolean> {
  if (typedInput.ended) return false;
  const stdin = process.stdin;
  if (!typedInput.listening) {
    typedInput.listening = true;
    const decoder = new StringDecoder("utf8");
    stdin.on("data", (chunk: Buffer) => {
      typedInput.buffer += decoder.write(chunk);
      typedInput.wake?.();
    });
    stdin.on("end", () => {
      typedInput.ended = true;
      typedInput.wake?.();
    });
  }
  stdin.resume();
  await new Promise<void>((resolve) => {
    typedInput.wake = resolve;
  });
  typedInput.wake = undefined;
  stdin.pause();
  return true;
}

async function nextLine(terminal: "cooked" | "raw"): Promise<string | null> {
  const raw = terminal === "raw";
  let value = "";
  for (;;) {
    let i = 0;
    const take = (line: string | null) => {
      typedInput.buffer = typedInput.buffer.slice(i);
      return line;
    };
    while (i < typedInput.buffer.length) {
      const ch = typedInput.buffer[i++] as string;
      if (typedInput.dropLineFeed) {
        typedInput.dropLineFeed = false;
        if (ch === "\n") continue;
      }
      if (ch === "\n") return take(value);
      if (ch === "\r") {
        // A raw terminal sends Enter as a lone \r; only piped text pairs it with \n.
        typedInput.dropLineFeed = !raw;
        return take(value);
      }
      if (raw) {
        if (ch === "\u0003") {
          take(null);
          throw new FleetError("interrupted", "interrupted", "Interrupted.");
        }
        if (ch === "\u0004" && value === "") return take(value);
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
      }
      value += ch;
    }
    typedInput.buffer = "";
    if (!(await waitForInput())) return value === "" ? null : value;
  }
}

/** Read one line a human typed. Prompts go to stderr so stdout stays for results. */
export async function ask(ctx: Context, question: string): Promise<string | null> {
  ctx.io.stderr(question);
  if (ctx.io.readLine) return ctx.io.readLine();
  return nextLine("cooked");
}

export async function readHiddenFromTty(): Promise<string | null> {
  const stdin = process.stdin;
  stdin.setRawMode(true);
  try {
    return await nextLine("raw");
  } finally {
    stdin.setRawMode(false);
  }
}

/** Ask before a change that ends work. A script passes --yes; without a person it exits 4. */
export async function confirm(
  ctx: Context,
  question: string,
  yes: boolean,
  what: string,
): Promise<void> {
  if (yes) return;
  if (!ctx.interactive) {
    throw new FleetError("conflict", "confirmation_required", `${what} needs confirmation.`, {
      remedy: "Run it in a terminal to answer, or pass --yes.",
    });
  }
  const answer = (await ask(ctx, `${question} [y/N] `))?.trim().toLowerCase();
  if (answer !== "y" && answer !== "yes") {
    throw new FleetError(
      "conflict",
      "not_confirmed",
      `${what} was not confirmed; nothing changed.`,
    );
  }
}
