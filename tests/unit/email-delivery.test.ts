import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { refinedEnvironmentSchema } from "../../src/config/environment.js";
import {
  BrevoMailer,
  EmailRejectedError,
  MemoryMailer,
  type Mailer,
} from "../../src/infrastructure/email/mailer.js";
import {
  createJobHandlers,
  PermanentJobError,
} from "../../src/infrastructure/jobs/handlers.js";
import { redactSensitive } from "../../src/shared/security/redact.js";
import { parseMailbox } from "../../src/shared/utils/mailbox.js";

describe("parseMailbox", () => {
  it("reads a name and address, a quoted name, or a bare address", () => {
    expect(parseMailbox("Divish Telemedicine <no-reply@divish.in>")).toEqual({
      name: "Divish Telemedicine",
      email: "no-reply@divish.in",
    });
    expect(parseMailbox('"Divish, Care" <care@divish.in>')).toEqual({
      name: "Divish, Care",
      email: "care@divish.in",
    });
    expect(parseMailbox("  care@divish.in ")).toEqual({
      email: "care@divish.in",
    });
    expect(parseMailbox("<care@divish.in>")).toEqual({
      email: "care@divish.in",
    });
  });

  it("refuses anything that is not one address", () => {
    for (const bad of [
      "",
      "Divish",
      "Divish <not-an-address>",
      "care@divish",
      "a@b.in, c@d.in",
      "Name <a@b.in> extra",
      "a b@c.in",
    ]) {
      expect(parseMailbox(bad), bad).toBeNull();
    }
  });
});

interface Seen {
  method?: string;
  path?: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

describe("BrevoMailer", () => {
  let server: Server;
  let url: string;
  let reply: { status: number; body?: unknown; delayMs?: number };
  let seen: Seen;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen = {
          method: req.method,
          path: req.url,
          headers: req.headers,
          body: raw ? JSON.parse(raw) : undefined,
        };
        setTimeout(() => {
          res.writeHead(reply.status, { "content-type": "application/json" });
          res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
        }, reply.delayMs ?? 0);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const mailer = (
    over: Partial<ConstructorParameters<typeof BrevoMailer>[0]> = {},
  ) =>
    new BrevoMailer({
      apiUrl: url,
      apiKey: "xkeysib-test",
      from: "Divish Telemedicine <no-reply@divish.in>",
      ...over,
    });

  const message = {
    to: "patient@example.com",
    subject: "Your visit",
    html: "<p>Hello</p>",
    text: "Hello",
  };

  it("sends the message the way Brevo's API takes it", async () => {
    reply = { status: 201, body: { messageId: "<abc@smtp-relay.brevo.com>" } };
    await expect(mailer().send(message)).resolves.toEqual({
      messageId: "<abc@smtp-relay.brevo.com>",
    });
    expect(seen.method).toBe("POST");
    expect(seen.path).toBe("/v3/smtp/email");
    expect(seen.headers["api-key"]).toBe("xkeysib-test");
    expect(seen.headers["content-type"]).toBe("application/json");
    expect(seen.body).toEqual({
      sender: { name: "Divish Telemedicine", email: "no-reply@divish.in" },
      to: [{ email: "patient@example.com" }],
      subject: "Your visit",
      htmlContent: "<p>Hello</p>",
      textContent: "Hello",
    });
  });

  it("an accepted message without an id is not sent again", async () => {
    reply = { status: 202, body: {} };
    await expect(mailer().send(message)).resolves.toEqual({
      messageId: "brevo-202",
    });
  });

  it("a refused message is final, with Brevo's reason", async () => {
    reply = {
      status: 400,
      body: { code: "invalid_parameter", message: "email is not valid in to" },
    };
    const err = await mailer()
      .send(message)
      .catch((e) => e);
    expect(err).toBeInstanceOf(EmailRejectedError);
    expect(err.message).toBe(
      "Brevo answered 400 (invalid_parameter: email is not valid in to)",
    );
  });

  it("account problems, rate limits and outages are retried", async () => {
    for (const status of [401, 402, 403, 429, 500, 503]) {
      reply = { status, body: { code: "x", message: "y" } };
      const err = await mailer()
        .send(message)
        .catch((e) => e);
      expect(err, String(status)).toBeInstanceOf(Error);
      expect(err, String(status)).not.toBeInstanceOf(EmailRejectedError);
      expect(err.message).toContain(`Brevo answered ${status}`);
    }
  });

  it("an unreachable or slow API is retried", async () => {
    const down = new BrevoMailer({
      apiUrl: "http://127.0.0.1:1/v3",
      apiKey: "k",
      from: "a@b.in",
    });
    const err = await down.send(message).catch((e) => e);
    expect(err).not.toBeInstanceOf(EmailRejectedError);
    expect(err.message).toBe("Brevo could not be reached");

    reply = { status: 201, body: { messageId: "late" }, delayMs: 300 };
    const slow = await mailer({ timeoutMs: 50 })
      .send(message)
      .catch((e) => e);
    expect(slow.message).toBe("Brevo could not be reached");
  });

  it("refuses to start without a key or with a sender it cannot read", () => {
    expect(() => mailer({ apiKey: "" })).toThrow("BREVO_API_KEY");
    expect(() => mailer({ from: "Divish" })).toThrow("MAIL_FROM");
  });

  it("the key is redacted from logs", () => {
    expect(redactSensitive({ headers: { "api-key": "xkeysib-1" } })).toEqual({
      headers: { "api-key": "[REDACTED]" },
    });
  });
});

describe("email.send job", () => {
  const handlersWith = (mailer: Mailer) =>
    createJobHandlers({
      mailer,
      sms: { send: async () => ({ id: "s" }) },
      runBookingMaintenance: async () => 0,
      cleanupExpiredUploads: async () => 0,
      cleanupStaleTokens: async () => 0,
      generateSlots: async () => 0,
      closeVideoRoom: async () => 0,
      submitRefund: async () => 0,
      issueInvoice: async () => 0,
      sweepPayments: async () => 0,
      dispatchNotification: async () => 0,
      sweepNotifications: async () => 0,
    });

  const job = {
    to: "patient@example.com",
    template: "password-changed",
    vars: { firstName: "Rahul", resetUrl: "https://app.example/reset" },
  };

  it("sends through the mailer", async () => {
    const memory = new MemoryMailer();
    await handlersWith(memory)["email.send"](job);
    expect(memory.sent).toHaveLength(1);
    expect(memory.sent[0]!.to).toBe("patient@example.com");
  });

  it("a refused message goes to the dead-letter queue; other failures retry", async () => {
    const refused = handlersWith({
      send: async () => {
        throw new EmailRejectedError("Brevo answered 400");
      },
    });
    await expect(refused["email.send"](job)).rejects.toBeInstanceOf(
      PermanentJobError,
    );
    const down = handlersWith({
      send: async () => {
        throw new Error("Brevo answered 503");
      },
    });
    const err = await down["email.send"](job).catch((e) => e);
    expect(err).not.toBeInstanceOf(PermanentJobError);
  });
});

describe("email settings", () => {
  const issues = (over: Record<string, string | undefined>) => {
    const r = refinedEnvironmentSchema.safeParse({ ...process.env, ...over });
    return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
  };

  it("SMTP stays the default", () => {
    const r = refinedEnvironmentSchema.safeParse({
      ...process.env,
      EMAIL_PROVIDER: undefined,
    });
    expect(r.success && r.data.EMAIL_PROVIDER).toBe("smtp");
    expect(r.success && r.data.BREVO_API_URL).toBe("https://api.brevo.com/v3");
  });

  it("Brevo needs a key and a sender it can read", () => {
    expect(issues({ EMAIL_PROVIDER: "brevo" })).toEqual(["BREVO_API_KEY"]);
    expect(
      issues({
        EMAIL_PROVIDER: "brevo",
        BREVO_API_KEY: "xkeysib-1",
        MAIL_FROM: "Divish <no-reply@divish.in>",
      }),
    ).toEqual([]);
    expect(
      issues({
        EMAIL_PROVIDER: "brevo",
        BREVO_API_KEY: "xkeysib-1",
        MAIL_FROM: "Divish Telemedicine",
      }),
    ).toEqual(["MAIL_FROM"]);
    expect(issues({ EMAIL_PROVIDER: "sendgrid" })).toEqual(["EMAIL_PROVIDER"]);
  });

  it("the key goes to Brevo over https in production", () => {
    const prod = {
      NODE_ENV: "production",
      APP_PUBLIC_URL: "https://app.example",
      API_PUBLIC_URL: "https://api.example",
      LIVEKIT_PUBLIC_URL: "wss://live.example",
      EMAIL_PROVIDER: "brevo",
      BREVO_API_KEY: "xkeysib-1",
    };
    expect(issues(prod)).toEqual([]);
    expect(
      issues({ ...prod, BREVO_API_URL: "http://api.brevo.com/v3" }),
    ).toEqual(["BREVO_API_URL"]);
  });

  it("the Brevo key may not repeat another secret", () => {
    expect(
      issues({
        EMAIL_PROVIDER: "brevo",
        BREVO_API_KEY: process.env.JWT_ACCESS_SECRET,
      }),
    ).toEqual(["BREVO_API_KEY"]);
  });
});
