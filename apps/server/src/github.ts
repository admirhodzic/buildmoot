import type { GitHubAccount } from "@buildmoot/db";

/** GitHub has no such account, or cannot say. The message is for people. */
export class AccountNotFound extends Error {}

/** Looks up an account's number, because a login can later belong to someone else. */
export async function findAccount(
  apiUrl: string,
  login: string,
): Promise<GitHubAccount> {
  const response = await fetch(`${apiUrl}/users/${encodeURIComponent(login)}`, {
    headers: { "user-agent": "buildmoot" },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (response?.status === 404)
    throw new AccountNotFound(`GitHub has no account called "${login}"`);
  if (!response?.ok)
    throw new AccountNotFound(
      "GitHub could not look up this account. Try again later.",
    );
  const { id, login: name } = (await response.json()) as GitHubAccount;
  return { id, login: name };
}
