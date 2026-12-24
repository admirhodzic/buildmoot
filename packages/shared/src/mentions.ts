/**
 * Whether a message is for Claude. The page uses this to show the recipient while someone writes, so
 * what people see is what happens. Addresses such as ana@claude.ai are not mentions.
 */
export const mentionsClaude = (text: string): boolean =>
  /(?<![\w@./-])@claude(?![\w-]|\.\w)/i.test(text);
