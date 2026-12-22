import type { Context } from "../context";
import { type AwsScope, aws } from "./aws";

type Json = Record<string, unknown>;

export type Architecture = "arm64" | "x86_64";

export interface SubnetOffer {
  id: string;
  name: string | null;
  zone: string;
  vpc: string;
}

export interface GroupOffer {
  id: string;
  name: string;
  vpc: string;
}

export interface ImageOffer {
  id: string;
  name: string;
  architecture: Architecture;
}

const CANONICAL_OWNER = "099720109477";
const LOOKUP_DEADLINE_MS = 30_000;
const options = { deadlineMs: LOOKUP_DEADLINE_MS };

const nameTag = (tags: unknown): string | null => {
  const tag = (Array.isArray(tags) ? tags : []).find((t: Json) => t?.Key === "Name") as
    | Json
    | undefined;
  return typeof tag?.Value === "string" && tag.Value.trim() ? tag.Value.trim() : null;
};

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function listSubnets(ctx: Context, scope: AwsScope): Promise<SubnetOffer[]> {
  const r = await aws<Json>(ctx, scope, "ec2", "describe-subnets", [], options);
  return ((r.Subnets ?? []) as Json[])
    .filter((s) => typeof s.SubnetId === "string")
    .map((s) => ({
      id: s.SubnetId as string,
      name: nameTag(s.Tags),
      zone: String(s.AvailabilityZone ?? ""),
      vpc: String(s.VpcId ?? ""),
    }))
    .sort((a, b) => byText(a.vpc, b.vpc) || byText(a.zone, b.zone) || byText(a.id, b.id));
}

export async function listGroupsWithoutInbound(
  ctx: Context,
  scope: AwsScope,
): Promise<GroupOffer[]> {
  const r = await aws<Json>(ctx, scope, "ec2", "describe-security-groups", [], options);
  return ((r.SecurityGroups ?? []) as Json[])
    .filter((g) => typeof g.GroupId === "string")
    .filter((g) => Array.isArray(g.IpPermissions) && g.IpPermissions.length === 0)
    .map((g) => ({
      id: g.GroupId as string,
      name: nameTag(g.Tags) ?? String(g.GroupName ?? ""),
      vpc: String(g.VpcId ?? ""),
    }))
    .sort((a, b) => byText(a.vpc, b.vpc) || byText(a.name, b.name) || byText(a.id, b.id));
}

const UBUNTU_SERVER =
  /\/ubuntu-[a-z]+-(?<year>\d{2})\.(?<month>\d{2})-(?:arm64|amd64)-server-(?<serial>\d{8}(?:\.\d+)?)$/;

const isLts = (year: string, month: string) => month === "04" && Number(year) % 2 === 0;

export async function currentUbuntuLts(
  ctx: Context,
  scope: AwsScope,
  architecture: Architecture,
): Promise<ImageOffer | null> {
  const r = await aws<Json>(
    ctx,
    scope,
    "ec2",
    "describe-images",
    [
      "--owners",
      CANONICAL_OWNER,
      "--filters",
      "Name=name,Values=ubuntu/images/hvm-ssd*/ubuntu-*-server-*",
      `Name=architecture,Values=${architecture}`,
      "Name=state,Values=available",
    ],
    options,
  );
  let best: { id: string; name: string; release: string; serial: string } | null = null;
  for (const image of (r.Images ?? []) as Json[]) {
    if (typeof image.ImageId !== "string" || typeof image.Name !== "string") continue;
    if (image.Architecture !== undefined && image.Architecture !== architecture) continue;
    const { year, month, serial } = UBUNTU_SERVER.exec(image.Name)?.groups ?? {};
    if (!year || !month || !serial || !isLts(year, month)) continue;
    const candidate = {
      id: image.ImageId,
      name: image.Name,
      release: year,
      serial,
    };
    if (
      !best ||
      (byText(candidate.release, best.release) || byText(candidate.serial, best.serial)) > 0
    )
      best = candidate;
  }
  return best ? { id: best.id, name: best.name, architecture } : null;
}
