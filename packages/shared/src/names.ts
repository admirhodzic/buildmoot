const MAX_NAME = 60;

/** A name for something that is described in a longer text: how it begins, cut between two words. */
export function shortName(text: string): string {
  const line = text
    .replace(/(?<![\w@./-])@[\w-]+[,:]?/g, "") // whom it was for
    .trim()
    .split("\n")[0]!
    .replace(/^[#>*\-\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  const [sentence = line] = line.match(/^.{12,}?[.!?](?=\s)/) ?? [];
  const name = sentence.replace(/\.$/, "");
  if (name.length <= MAX_NAME) return name;
  const cut = name.slice(0, MAX_NAME).toWellFormed();
  const end = cut.lastIndexOf(" ");
  return `${cut.slice(0, end > MAX_NAME / 2 ? end : MAX_NAME - 1).replace(/[\s,;:–-]+$/, "")}…`;
}
