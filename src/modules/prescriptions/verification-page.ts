/**
 * What a pharmacist sees after scanning a prescription's QR code. No script,
 * no style and nothing loaded, so it works under any content policy.
 */
import { env } from "../../config/environment.js";
import type { PrescriptionVerificationDto } from "./prescriptions.dto.js";

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

export function verificationPage(v: PrescriptionVerificationDto): string {
  let heading = "Not a valid prescription";
  let body =
    "<p>This code does not belong to a prescription issued by Divish Telemedicine. Do not dispense from it.</p>";
  if (v.valid) {
    const issued = new Intl.DateTimeFormat("en-IN", {
      timeZone: env.DEFAULT_TIMEZONE,
      dateStyle: "long",
    }).format(new Date(v.issuedAt!));
    heading = v.inForce ? "Valid prescription" : "Replaced prescription";
    body = `${
      v.inForce
        ? "<p>This prescription is genuine and in force.</p>"
        : "<p>This prescription is genuine, but the doctor has issued a newer version. Ask the patient for that one.</p>"
    }
<p>Issued by ${escapeHtml(v.doctorName!)} on ${issued} (version ${v.version}).</p>
<p>Compare the medicines on the page with care: this check does not show them, to protect the patient.</p>`;
  }
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${heading}</title>
</head>
<body>
<h1>${heading}</h1>
${body}
</body>
</html>
`;
}
