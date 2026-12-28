import { hasRole, onlyFor, type Role } from "@buildmoot/shared";
import type { Pool, Transaction } from "./index.ts";
import { ProjectNotFound } from "./projects.ts";

/** The person is in the workspace, but their role does not allow this. The message is for people. */
export class NotAllowed extends Error {
  constructor(needed: Role, message = onlyFor(needed)) {
    super(message);
  }
}

export function checkRole(role: Role, needed: Role): void {
  if (!hasRole(role, needed)) throw new NotAllowed(needed);
}

/** Throws ProjectNotFound for someone who is not in the workspace, and NotAllowed if the role is too low. */
export async function requireRole(
  client: Pool | Transaction,
  personId: string,
  workspaceId: string,
  needed: Role,
): Promise<void> {
  const { rows } = await client.query<{ role: Role }>(
    "SELECT role FROM member WHERE workspace_id = $1 AND person_id = $2",
    [workspaceId, personId],
  );
  if (!rows[0]) throw new ProjectNotFound();
  checkRole(rows[0].role, needed);
}

/** The person's role in the workspace of a session, or null if they are not in it. */
export async function roleIn(
  client: Pool | Transaction,
  personId: string,
  sessionId: string,
): Promise<Role | null> {
  const { rows } = await client.query<{ role: Role }>(
    `SELECT m.role FROM member m JOIN session s USING (workspace_id)
     WHERE s.id = $1 AND m.person_id = $2`,
    [sessionId, personId],
  );
  return rows[0]?.role ?? null;
}

/** Whether this person may still have agents work. Something they asked for earlier can start by itself. */
export async function mayWork(
  client: Pool | Transaction,
  personId: string,
  sessionId: string,
): Promise<boolean> {
  const role = await roleIn(client, personId, sessionId);
  return role !== null && hasRole(role, "editor");
}
