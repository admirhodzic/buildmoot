import { createVault, type Vault } from "@buildmoot/db";
import { networkOf, providerUrl } from "@buildmoot/shared";
import type { Network } from "../../../sandbox/addresses.mjs";

export interface Config {
  /** Where people open the app. GitHub sends them back here. */
  publicUrl: string;
  github: {
    clientId: string;
    clientSecret: string;
    /** The app's name as it appears in its address on GitHub. */
    appName: string;
    /** Differ from the defaults only for GitHub Enterprise, or for the stand-in used in development. */
    url: string;
    apiUrl: string;
  };
  /** Encrypts the workspaces' keys. Null when this server has no secret for that. */
  vault: Vault | null;
  /** Where a provider's API is. */
  urlOf: (provider: string) => string;
  /** Where open-weight models may be. */
  network?: Network;
  /** How often open pages hear from the backend. Only tests change it. */
  liveEveryMs?: number;
}

export function loadConfig(env = process.env): Config {
  return {
    publicUrl: new URL(env.PUBLIC_URL || "http://localhost:5173").origin,
    github: {
      clientId: env.GITHUB_CLIENT_ID ?? "",
      clientSecret: env.GITHUB_CLIENT_SECRET ?? "",
      appName: env.GITHUB_APP_NAME ?? "",
      url: env.GITHUB_URL || "https://github.com",
      apiUrl: env.GITHUB_API_URL || "https://api.github.com",
    },
    vault: createVault(env.KEY_ENCRYPTION_KEY),
    urlOf: (provider) => providerUrl(provider, env),
    network: networkOf(env),
  };
}
