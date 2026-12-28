/** What a person may do in a workspace. Each role may do everything that the ones before it may. */
export const ROLES = ["viewer", "editor", "maintainer", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_NAMES: Record<Role, string> = {
  viewer: "Viewer",
  editor: "Editor",
  maintainer: "Maintainer",
  admin: "Admin",
};
/** In words for the person who chooses one. */
export const ROLE_RIGHTS: Record<Role, string> = {
  viewer: "Follows sessions, writes to people and comments on files",
  editor: "Also gives agents work, steers and stops them, and approves",
  maintainer: "Also changes the settings of repositories",
  admin: "Also manages people, repositories, agents, keys and limits",
};

export const hasRole = (role: Role, needed: Role): boolean =>
  ROLES.indexOf(role) >= ROLES.indexOf(needed);

/** Such as "Only maintainers and admins can do this." */
export const onlyFor = (needed: Role, what = "do this"): string => {
  const names = ROLES.filter((r) => hasRole(r, needed)).map((r) => `${r}s`);
  const list = new Intl.ListFormat("en-GB").format(names);
  return `Only ${list} can ${what}.`;
};
