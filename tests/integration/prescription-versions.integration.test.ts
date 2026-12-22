/**
 * Phase 12: amended prescriptions, the patient's list, the printed one with
 * its public check, and the medicine search.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { ConsultationStatus, type User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { encryptData } from "../../src/shared/security/crypto.js";
import { AMENDMENT_WINDOW_MS } from "../../src/modules/prescriptions/prescriptions.service.js";
import {
  authHeader,
  buildTestApp,
  TestData,
  uniqueTag,
} from "../helpers/index.js";
import { extractText, readQr } from "../helpers/pdf.js";

const medication = {
  name: "Ashwagandha",
  dosage: "1 tablet",
  frequency: "Daily",
  durationDays: 7,
};

describe("Phase 12 — prescriptions and medicines", () => {
  let app: FastifyInstance;
  const data = new TestData();

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  const call = (
    method: "GET" | "POST",
    url: string,
    as?: User,
    payload?: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { ...(as ? authHeader(as) : {}), ...headers },
      payload,
    });

  async function issued(
    by?: Awaited<ReturnType<TestData["createDoctor"]>>,
    forPatient?: User,
  ) {
    const { user: doctorUser, doctor } =
      by ?? (await data.createDoctor({ firstName: "Meera" }));
    const patient = forPatient ?? (await data.createPatient());
    const slot = await data.createSlot({
      doctorId: doctor.id,
      startsInMinutes: 60 + Math.floor(Math.random() * 1e6),
    });
    const { consultation } = await data.createBooking({
      patientId: patient.id,
      doctor,
      slot,
      status: ConsultationStatus.COMPLETED,
    });
    const res = await call("POST", "/prescriptions/", doctorUser, {
      consultationId: consultation.id,
      diagnosis: "Seasonal fever",
      medications: [medication],
      advice: "Rest",
    });
    expect(res.statusCode).toBe(201);
    const id = res.json().data.prescription.id as string;
    return { doctorUser, doctor, patient, consultation, id };
  }

  const amend = (id: string, as: User, over: Record<string, unknown> = {}) =>
    call("POST", `/prescriptions/${id}/amendments`, as, {
      diagnosis: "Viral fever",
      medications: [{ ...medication, durationDays: 10 }],
      reason: "Lab report came in",
      ...over,
    });

  const audits = (resourceId: string, action: string) =>
    prisma.auditLog.findMany({ where: { resourceId, action } });

  describe("amending", () => {
    it("makes a new version; readers get it with the history", async () => {
      const rx = await issued();
      const res = await amend(rx.id, rx.doctorUser);
      expect(res.statusCode).toBe(201);
      const second = res.json().data.prescription;
      expect(second).toMatchObject({
        version: 2,
        supersedesId: rx.id,
        amendmentReason: "Lab report came in",
        advice: null,
        signatureValid: true,
      });
      const row = await prisma.prescription.findUniqueOrThrow({
        where: { id: second.id },
      });
      expect(row.amendmentReason).not.toContain("Lab report");
      expect(await audits(second.id, "PRESCRIPTION_AMENDED")).toMatchObject([
        { actorId: rx.doctorUser.id, metadata: { version: 2 } },
      ]);

      for (const as of [rx.patient, rx.doctorUser]) {
        const read = await call(
          "GET",
          `/prescriptions/consultation/${rx.consultation.id}`,
          as,
        );
        expect(read.json().data).toMatchObject({
          prescription: {
            id: second.id,
            diagnosis: "Viral fever",
            signatureValid: true,
          },
          history: [
            {
              id: rx.id,
              version: 1,
              prescription: {
                diagnosis: "Seasonal fever",
                signatureValid: true,
              },
            },
          ],
        });
      }
      // Both stay what they were; a third follows the second only.
      const old = await amend(rx.id, rx.doctorUser);
      expect(old.statusCode).toBe(409);
      expect(old.json().errorCode).toBe("PRESCRIPTION_SUPERSEDED");
      const third = await amend(second.id, rx.doctorUser);
      expect(third.json().data.prescription.version).toBe(3);
      // And issuing again is still refused.
      const again = await call("POST", "/prescriptions/", rx.doctorUser, {
        consultationId: rx.consultation.id,
        diagnosis: "Other",
        medications: [medication],
      });
      expect(again.statusCode).toBe(409);
    });

    it("only by the doctor who issued it", async () => {
      const rx = await issued();
      const other = await data.createDoctor();
      const admin = await data.createAdmin();
      for (const as of [other.user, rx.patient, admin]) {
        expect((await amend(rx.id, as)).statusCode).toBe(403);
      }
      expect(await audits(rx.id, "PRESCRIPTION_AMENDED")).toMatchObject([
        { actorId: other.user.id, outcome: "FAILURE" },
      ]);
      expect(
        (await amend(`00000000-0000-4000-8000-${uniqueTag()}`, rx.doctorUser))
          .statusCode,
      ).toBe(404);
      expect(
        (await amend(rx.id, rx.doctorUser, { reason: "x" })).statusCode,
      ).toBe(400);
    });

    it("for 7 days after the first version, however often it was amended", async () => {
      const rx = await issued();
      const second = (await amend(rx.id, rx.doctorUser)).json().data
        .prescription;
      const age = (ms: number) =>
        prisma.prescription.update({
          where: { id: rx.id },
          data: { createdAt: new Date(Date.now() - ms) },
        });
      await age(AMENDMENT_WINDOW_MS + 1000);
      const late = await amend(second.id, rx.doctorUser);
      expect(late.statusCode).toBe(409);
      expect(late.json().errorCode).toBe("AMENDMENT_WINDOW_CLOSED");
      await age(AMENDMENT_WINDOW_MS - 60_000);
      expect((await amend(second.id, rx.doctorUser)).statusCode).toBe(201);
    });

    it("parallel amendments: one wins, the others are told", async () => {
      const rx = await issued();
      const replies = await Promise.all(
        Array.from({ length: 4 }, () => amend(rx.id, rx.doctorUser)),
      );
      expect(replies.map((r) => r.statusCode).sort()).toEqual([
        201, 409, 409, 409,
      ]);
      for (const r of replies.filter((r) => r.statusCode === 409)) {
        expect(r.json().errorCode).toBe("PRESCRIPTION_SUPERSEDED");
      }
      expect(
        await prisma.prescription.count({
          where: { consultationId: rx.consultation.id },
        }),
      ).toBe(2);
    });

    it("a doctor's new licence number does not spoil what they signed before", async () => {
      const rx = await issued();
      await prisma.doctor.update({
        where: { id: rx.doctor.id },
        data: { licenseNumber: `NEW-${uniqueTag()}` },
      });
      const url = `/prescriptions/consultation/${rx.consultation.id}`;
      const read = await call("GET", url, rx.patient);
      expect(read.json().data.prescription.signatureValid).toBe(true);
      // The next version carries the new one.
      const next = await amend(rx.id, rx.doctorUser);
      expect(next.json().data.prescription.signatureValid).toBe(true);
      const rows = await prisma.prescription.findMany({
        where: { consultationId: rx.consultation.id },
        orderBy: { version: "asc" },
      });
      expect(rows[0]!.licenseNumber).toBe(rx.doctor.licenseNumber);
      expect(rows[1]!.licenseNumber).toMatch(/^NEW-/);
    });
  });

  describe("the patient's list", () => {
    it("has the latest version of each, newest first, and only their own", async () => {
      const patient = await data.createPatient();
      const a = await issued(undefined, patient);
      const b = await issued(undefined, patient);
      await issued();
      const second = (await amend(a.id, a.doctorUser)).json().data.prescription;

      const list = await call("GET", "/prescriptions/my", patient);
      expect(list.json().meta).toMatchObject({ total: 2, totalPages: 1 });
      expect(list.json().data).toMatchObject([
        {
          id: second.id,
          doctorName: expect.stringContaining("Meera"),
          prescription: { diagnosis: "Viral fever" },
        },
        { id: b.id, version: 1 },
      ]);
      const page = await call(
        "GET",
        "/prescriptions/my?page=2&limit=1",
        patient,
      );
      expect(page.json().data).toMatchObject([{ id: b.id }]);
      expect(
        (await call("GET", "/prescriptions/my", a.doctorUser)).statusCode,
      ).toBe(403);
      expect((await call("GET", "/prescriptions/my")).statusCode).toBe(401);
    });

    it("one damaged record does not hide the others", async () => {
      const patient = await data.createPatient();
      const good = await issued(undefined, patient);
      const bad = await issued(undefined, patient);
      await prisma.prescription.update({
        where: { id: bad.id },
        data: { diagnosis: "00:11:22" },
      });
      const list = await call("GET", "/prescriptions/my", patient);
      expect(list.statusCode).toBe(200);
      expect(list.json().data).toMatchObject([
        { id: bad.id, prescription: null },
        { id: good.id, prescription: { diagnosis: "Seasonal fever" } },
      ]);
      expect(
        await audits(bad.id, "PRESCRIPTION_INTEGRITY_FAILURE"),
      ).toHaveLength(1);
    });
  });

  describe("on paper", () => {
    it("the parties and an admin print it; the code on it checks out", async () => {
      const rx = await issued();
      const admin = await data.createAdmin();
      const url = `/prescriptions/${rx.id}/pdf`;
      for (const as of [rx.patient, rx.doctorUser, admin]) {
        const res = await call("GET", url, as);
        expect(res.statusCode).toBe(200);
        expect(res.headers).toMatchObject({
          "content-type": "application/pdf",
          "cache-control": "private, no-store",
        });
        expect(res.headers["content-disposition"]).toContain(
          `prescription-${rx.consultation.bookingReference}-v1.pdf`,
        );
      }
      const pdf = (await call("GET", url, rx.patient)).rawPayload;
      const { text } = await extractText(pdf);
      for (const s of [
        "Seasonal fever",
        "Ashwagandha: 1 tablet, Daily, for 7 days",
        "Rest",
        rx.doctor.licenseNumber,
      ]) {
        expect(text, s).toContain(s);
      }
      expect(
        (await audits(rx.id, "PRESCRIPTION_PDF_VIEWED")).length,
      ).toBeGreaterThanOrEqual(4);

      // Scanned: the check says who and when, never what or for whom.
      const code = new URL((await readQr(pdf))!);
      expect(code.pathname).toMatch(/^\/api\/v1\/prescriptions\/verify\//);
      const check = await app.inject({ method: "GET", url: code.pathname });
      expect(check.statusCode).toBe(200);
      expect(check.json().data.verification).toEqual({
        valid: true,
        doctorName: expect.stringContaining("Meera"),
        issuedAt: expect.any(String),
        version: 1,
        inForce: true,
      });
      const page = await app.inject({
        method: "GET",
        url: code.pathname,
        headers: { accept: "text/html,application/xhtml+xml" },
      });
      expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(page.headers.vary).toMatch(/accept/i);
      expect(page.body).toContain("<h1>Valid prescription</h1>");
      for (const secret of ["Seasonal", "Ashwagandha", rx.patient.id]) {
        expect(check.body + page.body).not.toContain(secret);
      }

      // After an amendment the old page says so.
      const next = (await amend(rx.id, rx.doctorUser)).json().data.prescription;
      const old = await app.inject({ method: "GET", url: code.pathname });
      expect(old.json().data.verification).toMatchObject({
        valid: true,
        inForce: false,
      });
      const reprint = await call("GET", url, rx.patient);
      expect((await extractText(reprint.rawPayload)).text).toContain(
        "REPLACED",
      );
      const newest = await call(
        "GET",
        `/prescriptions/${next.id}/pdf`,
        rx.patient,
      );
      expect((await extractText(newest.rawPayload)).text).not.toContain(
        "REPLACED",
      );
    });

    it("nobody else gets the page, and the refusal is on record", async () => {
      const rx = await issued();
      const stranger = await data.createPatient();
      const doctor = await data.createDoctor();
      for (const as of [stranger, doctor.user]) {
        const res = await call("GET", `/prescriptions/${rx.id}/pdf`, as);
        expect(res.statusCode).toBe(403);
      }
      expect(
        (await call("GET", `/prescriptions/${rx.id}/pdf`)).statusCode,
      ).toBe(401);
      expect(await audits(rx.id, "PRESCRIPTION_VIEWED")).toHaveLength(2);
      expect(
        (
          await call(
            "GET",
            `/prescriptions/00000000-0000-4000-8000-${uniqueTag()}/pdf`,
            stranger,
          )
        ).statusCode,
      ).toBe(404);
    });

    it("an altered prescription is neither printed nor confirmed", async () => {
      const rx = await issued();
      const pdf = (await call("GET", `/prescriptions/${rx.id}/pdf`, rx.patient))
        .rawPayload;
      const { pathname } = new URL((await readQr(pdf))!);
      const verdict = async (path = pathname) =>
        (await app.inject({ method: "GET", url: path })).json().data
          .verification;
      const digest = pathname.split("/").at(-1)!;
      const wrong = digest.replace(/^./, digest[0] === "0" ? "1" : "0");
      expect(await verdict(pathname.replace(digest, wrong))).toEqual({
        valid: false,
      });
      expect(
        await verdict(
          pathname.replace(rx.id, `00000000-0000-4000-8000-${uniqueTag()}`),
        ),
      ).toEqual({ valid: false });
      const nonsense = await app.inject({
        method: "GET",
        url: pathname.replace(digest, "abc"),
      });
      expect(nonsense.statusCode).toBe(400);

      // Re-encrypted with other content: the signature no longer holds.
      await prisma.prescription.update({
        where: { id: rx.id },
        data: { advice: encryptData("Take ten of these") },
      });
      const res = await call("GET", `/prescriptions/${rx.id}/pdf`, rx.patient);
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("PRESCRIPTION_INTEGRITY_FAILURE");
      expect(await verdict()).toEqual({ valid: false });
      // Not even decryptable: the same answer, no 500.
      await prisma.prescription.update({
        where: { id: rx.id },
        data: { advice: "00:11:22" },
      });
      expect(await verdict()).toEqual({ valid: false });
    });

    it("the public check allows 30 a minute from one address", async () => {
      const url = `/api/v1/prescriptions/verify/00000000-0000-4000-8000-${uniqueTag()}/${"a".repeat(64)}`;
      const part = () => Math.floor(Math.random() * 254) + 1;
      const remoteAddress = `10.${part()}.${part()}.${part()}`;
      const codes: number[] = [];
      for (let i = 0; i < 31; i++) {
        codes.push(
          (await app.inject({ method: "GET", url, remoteAddress })).statusCode,
        );
      }
      expect(codes.slice(0, 30)).toEqual(Array(30).fill(200));
      expect(codes[30]).toBe(429);
    });
  });

  describe("GET /medicines", () => {
    let doctor: User;
    beforeAll(async () => {
      doctor = (await data.createDoctor()).user;
    });
    const names = async (q: string) => {
      const res = await call("GET", `/medicines?${q}`, doctor);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data.medicines.map((m: { name: string }) => m.name);
    };

    it("finds by the start, the middle, the generic name and near misses", async () => {
      expect((await names("q=ashwa"))[0]).toMatch(/^Ashwagandha/);
      expect((await names("q=ASHWAGANDHA"))[0]).toMatch(/^Ashwagandha/);
      expect((await names("q=ashwaganda"))[0]).toMatch(/^Ashwagandha/);
      expect((await names("q=paracetmol")).join()).toMatch(/Paracetamol/i);
      // A misspelt name comes before medicines that only contain it.
      expect((await names("q=triphla"))[0]).toMatch(/^Triphala/);
      expect(await names("q=zzzzqqqq")).toEqual([]);
    });

    it("filters by system, limits, and takes wildcards literally", async () => {
      const res = await call(
        "GET",
        "/medicines?q=ta&system=AYURVEDIC&limit=3",
        doctor,
      );
      const found = res.json().data.medicines;
      expect(found.length).toBeGreaterThan(0);
      expect(found.length).toBeLessThanOrEqual(3);
      for (const m of found) expect(m.system).toBe("AYURVEDIC");
      expect(await names(`q=${encodeURIComponent("%%")}`)).toEqual([]);
      expect(await names(`q=${encodeURIComponent("__")}`)).toEqual([]);
      expect(await names(`q=${encodeURIComponent("\\\\")}`)).toEqual([]);
      expect(await names(`q=${encodeURIComponent("' OR 1=1 --")}`)).toEqual([]);
    });

    it("leaves out withdrawn medicines", async () => {
      const name = `Withdrawn ${uniqueTag()}`;
      const { id } = await prisma.medicine.create({
        data: {
          name,
          system: "ALLOPATHIC",
          form: "Tablet",
          searchText: name.toLowerCase(),
        },
      });
      try {
        expect(await names(`q=${encodeURIComponent(name)}`)).toContain(name);
        await prisma.medicine.update({
          where: { id },
          data: { isActive: false },
        });
        expect(await names(`q=${encodeURIComponent(name)}`)).not.toContain(
          name,
        );
      } finally {
        await prisma.medicine.delete({ where: { id } });
      }
    });

    it("is for doctors and administrators; the text must be 2 to 100 long", async () => {
      const patient = await data.createPatient();
      expect((await call("GET", "/medicines?q=as", patient)).statusCode).toBe(
        403,
      );
      expect((await call("GET", "/medicines?q=as")).statusCode).toBe(401);
      for (const q of ["", "q=a", `q=${"a".repeat(101)}`, "q=as&limit=26"]) {
        expect((await call("GET", `/medicines?${q}`, doctor)).statusCode).toBe(
          400,
        );
      }
    });
  });
});
