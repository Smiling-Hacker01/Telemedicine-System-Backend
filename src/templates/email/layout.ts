/** HTML escaping and the shared layout of every email. */

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

export interface RenderedEmail {
  /** Fixed per template: never carries names, dates or anything clinical. */
  subject: string;
  html: string;
  text: string;
}

/** Wraps escaped body HTML in the branded layout. */
export function layout(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#f6f4ef;font-family:Arial,Helvetica,sans-serif;color:#2b2b2b;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f4ef;padding:24px 0;">
<tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;padding:32px;">
<tr><td style="font-size:20px;font-weight:bold;color:#3d5a2a;padding-bottom:16px;">Divish Telemedicine</td></tr>
<tr><td style="font-size:15px;line-height:1.6;">${bodyHtml}</td></tr>
<tr><td style="font-size:12px;color:#777777;padding-top:24px;">You received this email because of activity on your Divish Telemedicine account. If this wasn't you, you can ignore it.</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

/** A call-to-action button; `url` must already be validated as http(s). */
export function button(label: string, url: string): string {
  return `<p style="margin:24px 0;"><a href="${escapeHtml(url)}" style="background:#3d5a2a;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;display:inline-block;">${escapeHtml(label)}</a></p>`;
}

/** A local date and time in `timeZone`, e.g. "Mon, 15 Jan 2030, 9:00 am IST". */
export function formatWhen(when: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(when);
}
