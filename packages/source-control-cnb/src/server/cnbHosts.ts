import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";

import { CNB_PUBLIC_HOST } from "../shared/definition.ts";

export function normalizeCnbHost(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)
    ? trimmed
    : `https://${trimmed.split("/", 1)[0] ?? trimmed}`;
  const parsed = URL.parse(candidate);
  return parsed ? parsed.host.toLowerCase() : trimmed.toLowerCase();
}

function hostnameOf(host: string): string {
  const parsed = URL.parse(`https://${host}`);
  return parsed ? parsed.hostname.toLowerCase() : host.replace(/:\d+$/u, "").toLowerCase();
}

export function cnbRepositoryPath(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^\/+|\/+$/gu, "")
    .replace(/\.git$/iu, "");
  if (cleaned.length === 0) return null;
  const segments = cleaned.split("/");
  if (segments.length < 2) return null;
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment === "-" ||
      /[?#\s]/u.test(segment)
    ) {
      return null;
    }
  }
  return segments.join("/");
}

export function encodeCnbRepositoryPath(repository: string): string {
  return repository
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function parseCnbRemote(
  remoteUrl: string,
): { readonly host: string; readonly repository: string } | null {
  const trimmed = remoteUrl.trim();
  if (trimmed.length === 0) return null;
  const parsedHost = parseGitRemoteHost(trimmed);
  if (parsedHost === null) return null;

  let rawPath: string | null = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    const parsedUrl = URL.parse(trimmed);
    if (
      parsedUrl === null ||
      (parsedUrl.protocol !== "https:" &&
        parsedUrl.protocol !== "http:" &&
        parsedUrl.protocol !== "ssh:" &&
        parsedUrl.protocol !== "git:")
    ) {
      return null;
    }
    rawPath = parsedUrl.pathname;
  } else {
    const colon = trimmed.indexOf(":");
    if (colon >= 0) {
      rawPath = trimmed.slice(colon + 1);
    }
  }
  if (rawPath === null) return null;
  const repository = cnbRepositoryPath(rawPath);
  return repository === null ? null : { host: parsedHost.host, repository };
}

function validHttpOrigin(
  raw: string | undefined,
): { readonly origin: string; readonly hostname: string } | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (
    parsed === null ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return null;
  }
  return { origin: parsed.origin, hostname: parsed.hostname.toLowerCase() };
}

export function isApiEndpointForHost(host: string, endpoint: string | undefined): boolean {
  const parsed = validHttpOrigin(endpoint);
  if (parsed === null) return false;
  const target = hostnameOf(normalizeCnbHost(host));
  if (target.length === 0) return false;
  if (
    target === CNB_PUBLIC_HOST &&
    (parsed.hostname === "api.cnb.cool" || parsed.hostname === "api.cnb.build")
  ) {
    return true;
  }
  return (
    parsed.hostname === target ||
    parsed.hostname === `api.${target}` ||
    parsed.hostname.endsWith(`.${target}`)
  );
}

export function apiOriginForHost(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
  loginHost?: string,
): string {
  const fromLogin = validHttpOrigin(loginHost);
  if (fromLogin !== null) return fromLogin.origin;
  const normalized = normalizeCnbHost(host);
  const fromEnv = validHttpOrigin(env.CNB_API_ENDPOINT);
  if (fromEnv !== null && isApiEndpointForHost(normalized, fromEnv.origin)) {
    return fromEnv.origin;
  }
  return `https://api.${normalized}`;
}

export const webRepositoryUrl = (host: string, repository: string) =>
  `https://${normalizeCnbHost(host)}/${repository}`;
