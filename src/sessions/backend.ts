import type { Context } from "../context";
import { FleetError } from "../errors";
import type { Backend, HostRecord } from "../state/hosts";

export interface HostRef {
  name: string;
  record: HostRecord;
}

/** A session as its backend reports it. Fleet stores none of this. */
export interface SessionInfo {
  /** The backend's own ID: the tmux session name, or Rex's session:<uuid>. */
  id: string;
  label: string;
  /** attached, detached, or what the backend calls it. */
  state: string;
  path?: string;
}

export interface Ensured {
  session: SessionInfo;
  created: boolean;
}

/** What a terminal needs to present a session, and what JSON mode reports. */
export interface Presentation {
  /** argv a human terminal can run to present the session. */
  attach: string[];
  /** Backend-specific fields added to open's JSON, e.g. the Rex server selector. */
  extra?: Record<string, unknown>;
}

export interface PresentResult {
  presentation: "attached" | "app" | "manual";
  message?: string;
}

/** Named keys `fleet send --key` accepts. Each backend maps them to its own key names. */
export const SESSION_KEYS = [
  "enter",
  "escape",
  "tab",
  "up",
  "down",
  "left",
  "right",
  "backspace",
  "space",
  "ctrl-c",
  "ctrl-d",
] as const;
export type SessionKey = (typeof SESSION_KEYS)[number];

/** What send types: literal text, then Enter unless `enter` is false; or one named key. */
export type SendInput = { text: string; enter: boolean } | { key: SessionKey };

/** What `fleet run` starts: a program and its arguments, as data, and an optional directory. */
export interface JobStart {
  argv: string[];
  cwd?: string;
}

/** How a session's job ended, as recorded on the host. Times are Unix seconds. */
export interface JobResult {
  exitCode: number;
  startedAt: number;
  endedAt: number;
  /** The last lines of the job's output, trailing whitespace and blank lines dropped. */
  text: string;
}

/** list, ensure, present, close, send, read, and a job's start and wait. One adapter per backend; each host has exactly one. */
export interface SessionBackend {
  readonly name: Backend;
  /** Whether ensure can place an environment in a session it creates. */
  readonly sessionSecrets: boolean;
  list(ctx: Context, host: HostRef): Promise<SessionInfo[]>;
  /**
   * Called under the host lock. Creates a session only when no label matches. `env` resolves
   * the secret environment and is called only once this call is about to create the session;
   * an existing session never receives it.
   */
  ensure(
    ctx: Context,
    host: HostRef,
    label: string,
    cwd?: string,
    env?: () => Promise<Record<string, string>>,
  ): Promise<Ensured>;
  presentation(ctx: Context, host: HostRef, session: SessionInfo): Presentation;
  /** Interactive only. May replace the Fleet process and never return. */
  present(ctx: Context, host: HostRef, session: SessionInfo): Promise<PresentResult>;
  /**
   * Fails when this host's backend cannot end sessions. Called before the label is resolved
   * and before anyone is asked, so a refusal never follows a yes.
   */
  closeCheck?(ctx: Context, host: HostRef): Promise<void>;
  /** End one session. Called under the host lock. */
  close(ctx: Context, host: HostRef, session: SessionInfo): Promise<void>;
  /**
   * Type into a session. Text is literal: no key names are interpreted and no shell on the
   * host expands it. Text travels on the child's stdin, never in an argument list.
   */
  send(ctx: Context, host: HostRef, session: SessionInfo, input: SendInput): Promise<void>;
  /** The session's screen and scrollback as plain text, wrapped lines joined. */
  capture(ctx: Context, host: HostRef, session: SessionInfo, lines: number): Promise<string>;
  /**
   * Fails when this host's backend cannot start a job. Called before the session is ensured,
   * so a refusal creates nothing.
   */
  jobCheck?(ctx: Context, host: HostRef): Promise<void>;
  /**
   * Start a program as the session's one job and return at once; its output and exit status
   * are recorded on the host. Called under the host lock.
   */
  startJob(ctx: Context, host: HostRef, session: SessionInfo, job: JobStart): Promise<void>;
  /** Block until the session's job ends, or until `timeoutSeconds` pass. */
  waitJob(
    ctx: Context,
    host: HostRef,
    session: SessionInfo,
    wait: { timeoutSeconds?: number; lines: number },
  ): Promise<JobResult>;
}

/** The last `lines` lines of captured text, trailing whitespace and trailing blank lines dropped. */
export function lastLines(captured: string, lines: number): string {
  const all = captured.split("\n").map((l) => l.replace(/\s+$/, ""));
  while (all.length > 0 && all[all.length - 1] === "") all.pop();
  return all.slice(Math.max(0, all.length - lines)).join("\n");
}

/** Sessions whose label matches ignoring case. */
export function matchLabel(sessions: SessionInfo[], label: string): SessionInfo[] {
  const wanted = label.toLowerCase();
  return sessions.filter((s) => s.label.toLowerCase() === wanted);
}

export function ambiguousLabel(host: string, label: string, matches: SessionInfo[]): FleetError {
  return new FleetError(
    "conflict",
    "session_ambiguous",
    `${matches.length} sessions on ${host} match the label ${label}: ${matches.map((m) => m.id).join(", ")}.`,
    {
      remedy: "Rename or close one of them in the backend, then retry.",
      details: { host, label, sessionIds: matches.map((m) => m.id) },
    },
  );
}

export function cwdMissing(host: string, cwd: string): FleetError {
  return new FleetError(
    "invalidInput",
    "remote_cwd_missing",
    `Directory ${cwd} does not exist on ${host}; no session was created.`,
    {
      remedy: `Create it first (fleet exec ${host} -- mkdir -p ${cwd}), or drop --cwd.`,
      details: { host, cwd },
    },
  );
}

export function secretsUnsupported(host: HostRef): FleetError {
  return new FleetError(
    "unsupported",
    "secrets_unsupported_backend",
    `${host.name} uses the ${host.record.sessions} backend, which cannot receive session secrets.`,
    {
      remedy: `Open the session without --secrets, or pass the set to one command: fleet exec ${host.name} --secrets SET -- PROGRAM.`,
      details: { host: host.name, backend: host.record.sessions },
    },
  );
}
