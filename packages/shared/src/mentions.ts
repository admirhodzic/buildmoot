const escape = (text: string) => text.replace(/[^\w]/g, "\\$&");

/**
 * The agents that a message mentions. The page uses this to show the recipient while someone writes,
 * so what people see is what happens. Addresses such as ana@claude.ai are not mentions.
 */
export const mentionedAgents = <T extends { name: string }>(
  text: string,
  agents: readonly T[],
): T[] =>
  agents.filter(({ name }) =>
    new RegExp(`(?<![\\w@./-])@${escape(name)}(?![\\w-]|\\.\\w)`, "i").test(
      text,
    ),
  );

export const withoutMentions = (text: string, name: string): string =>
  text.replace(new RegExp(`@${escape(name)}(?![\\w-])[,:]?`, "gi"), "").trim();
