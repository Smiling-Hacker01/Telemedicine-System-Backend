/**
 * How a doctor is named wherever the API writes a name for people to read:
 * emails, notifications, invoices, prescriptions. Some accounts store the
 * title in the first name ("Dr. Vaidya"), so it is stripped and added once.
 */
const TITLE = /^dr\.?(\s+|$)/i;

/** "Dr Ananya Iyer", or null when no name is on file. */
export function doctorDisplayName(
  profile:
    { firstName?: string | null; lastName?: string | null } | null | undefined,
): string | null {
  const name = [profile?.firstName, profile?.lastName]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(" ")
    .replace(TITLE, "")
    .trim();
  return name ? `Dr ${name}` : null;
}
