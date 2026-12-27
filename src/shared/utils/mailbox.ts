/** A sender as email APIs take it: an address and an optional display name. */
export interface Mailbox {
  email: string;
  name?: string;
}

const ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/**
 * Reads `Name <address>`, `"Name" <address>` or a bare address, the forms
 * MAIL_FROM takes. Returns null for anything else, so a typo is caught when
 * the configuration is loaded rather than on the first email.
 */
export function parseMailbox(value: string): Mailbox | null {
  const trimmed = value.trim();
  const named = /^(.*?)\s*<([^<>]+)>$/.exec(trimmed);
  if (named) {
    const email = named[2]!.trim();
    const name = named[1]!
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .trim();
    if (!ADDRESS.test(email)) return null;
    return name ? { email, name } : { email };
  }
  return ADDRESS.test(trimmed) ? { email: trimmed } : null;
}
