/**
 * Phase 13: ratings and reviews — one per completed consultation, editable
 * for 7 days, moderated by administrators, and a doctor's rating that stays
 * equal to the average of the visible reviews, even under concurrency.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  ConsultationStatus,
  PaymentStatus,
  type Doctor,
  type User,
} from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { logger } from "../../src/config/logger.js";
import { FixedClock } from "../../src/shared/time/clock.js";
import { ReviewsService } from "../../src/modules/reviews/reviews.service.js";
import {
  authHeader,
  buildTestApp,
  TestData,
  uniqueTag,
} from "../helpers/index.js";

describe("Phase 13 — reviews and ratings", () => {
  let app: FastifyInstance;
  let admin: User;
  const data = new TestData();

  beforeAll(async () => {
    app = await buildTestApp();
    admin = await data.createAdmin();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  async function doctor(opts: { verified?: boolean } = {}) {
    return data.createDoctor({ verified: opts.verified });
  }

  /** A consultation of a fresh patient with `d`, in the given state. */
  async function consultation(
    d: Doctor,
    status: ConsultationStatus = ConsultationStatus.COMPLETED,
    patientOpts: { firstName?: string; lastName?: string } = {},
  ) {
    const patient = await data.createUser({
      role: "PATIENT",
      firstName: patientOpts.firstName ?? "Asha",
      lastName: patientOpts.lastName ?? "Kapoor",
    });
    const slot = await data.createSlot({
      doctorId: d.id,
      startsInMinutes: -120,
    });
    const { consultation: c } = await data.createBooking({
      patientId: patient.id,
      doctor: d,
      slot,
      status,
      paymentStatus: PaymentStatus.SUCCESS,
      transactionId: `txn_${uniqueTag()}`,
    });
    return { patient, consultation: c };
  }

  const post = (id: string, as: User, payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: `/api/v1/consultations/${id}/review`,
      headers: authHeader(as),
      payload,
    });

  const patch = (id: string, as: User, payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: `/api/v1/reviews/${id}`,
      headers: authHeader(as),
      payload,
    });

  const rating = async (doctorId: string) => {
    const d = await prisma.doctor.findUniqueOrThrow({
      where: { id: doctorId },
    });
    return { rating: d.rating?.toFixed(2) ?? null, total: d.totalReviews };
  };

  describe("writing a review", () => {
    it("a new doctor has no rating until the first review; then it is that review", async () => {
      const { doctor: d } = await doctor();
      expect(await rating(d.id)).toEqual({ rating: null, total: 0 });
      const profile = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${d.id}`,
      });
      expect(profile.json().data.doctor.rating).toBeNull();

      const { patient, consultation: c } = await consultation(d);
      const res = await post(c.id, patient, {
        rating: 4,
        comment: "  Listened carefully.  ",
      });
      expect(res.statusCode).toBe(201);
      const review = res.json().data.review;
      expect(review).toMatchObject({
        consultationId: c.id,
        doctorId: d.id,
        rating: 4,
        comment: "Listened carefully.",
        hidden: false,
        editedAt: null,
      });
      expect(
        Date.parse(review.editableUntil) - Date.parse(review.createdAt),
      ).toBe(7 * 24 * 3600_000);
      expect(await rating(d.id)).toEqual({ rating: "4.00", total: 1 });

      const audit = await prisma.auditLog.findFirst({
        where: { action: "REVIEW_CREATED", resourceId: review.id },
      });
      expect(audit?.actorId).toBe(patient.id);
    });

    it.each([
      ConsultationStatus.PENDING_PAYMENT,
      ConsultationStatus.SCHEDULED,
      ConsultationStatus.IN_PROGRESS,
      ConsultationStatus.CANCELLED,
      ConsultationStatus.NO_SHOW,
    ])("refuses a %s consultation (409 REVIEW_NOT_ALLOWED)", async (status) => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d, status);
      const res = await post(c.id, patient, { rating: 5 });
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("REVIEW_NOT_ALLOWED");
      expect(await rating(d.id)).toEqual({ rating: null, total: 0 });
    });

    it("refuses a second review of the same consultation (409 REVIEW_EXISTS)", async () => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      expect((await post(c.id, patient, { rating: 5 })).statusCode).toBe(201);
      // An expected refusal, found before the insert: no database error is
      // logged for it.
      const errors = vi.spyOn(logger, "error");
      try {
        const again = await post(c.id, patient, { rating: 1 });
        expect(again.statusCode).toBe(409);
        expect(again.json().errorCode).toBe("REVIEW_EXISTS");
        expect(errors).not.toHaveBeenCalled();
      } finally {
        errors.mockRestore();
      }
      expect(await rating(d.id)).toEqual({ rating: "5.00", total: 1 });
    });

    it("two reviews of one consultation sent at once: one wins, the other is a 409", async () => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      const results = await Promise.all([
        post(c.id, patient, { rating: 5 }),
        post(c.id, patient, { rating: 2 }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(
        await prisma.review.count({ where: { consultationId: c.id } }),
      ).toBe(1);
      expect((await rating(d.id)).total).toBe(1);
    });

    it("a review written without the lock still leaves one, and the request is a 409", async () => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      // Another writer inserts the review and holds its transaction open, so
      // the request finds nothing and then waits on the unique index.
      let commit!: () => void;
      const held = new Promise<void>((r) => (commit = r));
      let inserted!: () => void;
      const ready = new Promise<void>((r) => (inserted = r));
      const writer = prisma.$transaction(
        async (tx) => {
          await tx.review.create({
            data: {
              consultationId: c.id,
              doctorId: d.id,
              patientId: patient.id,
              rating: 4,
            },
          });
          inserted();
          await held;
        },
        { timeout: 30_000 },
      );
      await ready;
      const request = post(c.id, patient, { rating: 1 });
      // Wait until the request's insert is blocked behind the writer.
      for (let i = 0; i < 200; i++) {
        const [row] = await prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE '%INSERT INTO%reviews%'`;
        if (row!.n > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      commit();
      await writer;
      const res = await request;
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("REVIEW_EXISTS");
      const rows = await prisma.review.findMany({
        where: { consultationId: c.id },
      });
      expect(rows.map((r) => r.rating)).toEqual([4]);
    });

    it("only the consultation's own patient may review it; doctors and admins may not", async () => {
      const { doctor: d, user: doctorUser } = await doctor();
      const { consultation: c } = await consultation(d);
      const stranger = await data.createPatient();
      expect((await post(c.id, stranger, { rating: 5 })).statusCode).toBe(403);
      expect((await post(c.id, doctorUser, { rating: 5 })).statusCode).toBe(
        403,
      );
      expect((await post(c.id, admin, { rating: 5 })).statusCode).toBe(403);
      const missing = await post(crypto.randomUUID(), stranger, { rating: 5 });
      expect(missing.statusCode).toBe(404);
      const anonymous = await app.inject({
        method: "POST",
        url: `/api/v1/consultations/${c.id}/review`,
        payload: { rating: 5 },
      });
      expect(anonymous.statusCode).toBe(401);
    });

    it.each([
      [{ rating: 0 }],
      [{ rating: 6 }],
      [{ rating: 4.5 }],
      [{ rating: "5" }],
      [{}],
      [{ rating: 5, comment: "" }],
      [{ rating: 5, comment: "   " }],
      [{ rating: 5, comment: "x".repeat(2001) }],
      [{ rating: 5, comment: "bell\u0007" }],
      [{ rating: 5, extra: true }],
    ])("validates the body: %j is a 400", async (payload) => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      const res = await post(c.id, patient, payload);
      expect(res.statusCode).toBe(400);
    });

    it("keeps line breaks and accepts a 2000-character comment", async () => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      const comment = `Line one\nLine two\t${"y".repeat(1980)}`;
      const res = await post(c.id, patient, { rating: 3, comment });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.review.comment).toBe(comment);
    });
  });

  describe("the rating", () => {
    it("is the average of the visible reviews, rounded to 2 places", async () => {
      const { doctor: d } = await doctor();
      for (const r of [5, 4, 4]) {
        const { patient, consultation: c } = await consultation(d);
        expect((await post(c.id, patient, { rating: r })).statusCode).toBe(201);
      }
      expect(await rating(d.id)).toEqual({ rating: "4.33", total: 3 });
    });

    it("stays exact when many patients review the same doctor at once", async () => {
      const { doctor: d } = await doctor();
      const ratings = [5, 4, 3, 5, 2, 1, 4, 5];
      const parties = [];
      for (let i = 0; i < ratings.length; i++)
        parties.push(await consultation(d));
      const results = await Promise.all(
        parties.map((p, i) =>
          post(p.consultation.id, p.patient, { rating: ratings[i] }),
        ),
      );
      expect(results.every((r) => r.statusCode === 201)).toBe(true);
      const avg = ratings.reduce((a, b) => a + b, 0) / ratings.length;
      expect(await rating(d.id)).toEqual({
        rating: avg.toFixed(2),
        total: ratings.length,
      });
    });

    it("rated doctors come before doctors nobody has reviewed in search", async () => {
      const specialty = `Rated${uniqueTag()}`;
      const unrated = await data.createDoctor({ specialties: [specialty] });
      const rated = await data.createDoctor({ specialties: [specialty] });
      const { patient, consultation: c } = await consultation(rated.doctor);
      await post(c.id, patient, { rating: 2 });
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/search/doctors?specialty=${specialty}&sortBy=rating_desc`,
      });
      expect(res.statusCode).toBe(200);
      const ids = res.json().data.map((x: { id: string }) => x.id);
      expect(ids).toEqual([rated.doctor.id, unrated.doctor.id]);
    });
  });

  describe("changing a review", () => {
    it("the author can change rating and comment, and remove the comment; the rating follows", async () => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      const id = (
        await post(c.id, patient, { rating: 2, comment: "Late" })
      ).json().data.review.id;
      const res = await patch(id, patient, { rating: 5 });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.review).toMatchObject({
        rating: 5,
        comment: "Late",
      });
      expect(res.json().data.review.editedAt).not.toBeNull();
      expect(await rating(d.id)).toEqual({ rating: "5.00", total: 1 });

      const cleared = await patch(id, patient, { comment: null });
      expect(cleared.json().data.review.comment).toBeNull();
      expect((await patch(id, patient, {})).statusCode).toBe(400);
      expect(
        await prisma.auditLog.count({
          where: { action: "REVIEW_UPDATED", resourceId: id },
        }),
      ).toBe(2);
    });

    it("someone else's review is a 404, as if it did not exist", async () => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      const id = (await post(c.id, patient, { rating: 4 })).json().data.review
        .id;
      const other = await data.createPatient();
      expect((await patch(id, other, { rating: 1 })).statusCode).toBe(404);
      expect(
        (await patch(crypto.randomUUID(), patient, { rating: 1 })).statusCode,
      ).toBe(404);
    });

    it("can't be changed after 7 days (409 REVIEW_EDIT_WINDOW_CLOSED)", async () => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      const id = (await post(c.id, patient, { rating: 4 })).json().data.review
        .id;
      const created = (await prisma.review.findUniqueOrThrow({ where: { id } }))
        .createdAt;
      const clock = new FixedClock(created.getTime() + 7 * 24 * 3600_000 - 1);
      const service = new ReviewsService(clock);
      // One millisecond before the window closes: still allowed.
      await expect(
        service.update(patient.id, id, { rating: 3 }),
      ).resolves.toMatchObject({
        rating: 3,
      });
      clock.advance(1);
      await expect(
        service.update(patient.id, id, { rating: 1 }),
      ).rejects.toMatchObject({
        errorCode: "REVIEW_EDIT_WINDOW_CLOSED",
      });
      // And over HTTP, with the row made old.
      await prisma.review.update({
        where: { id },
        data: { createdAt: new Date(Date.now() - 8 * 24 * 3600_000) },
      });
      const res = await patch(id, patient, { rating: 1 });
      expect(res.statusCode).toBe(409);
      expect(res.json().errorCode).toBe("REVIEW_EDIT_WINDOW_CLOSED");
      expect(await rating(d.id)).toEqual({ rating: "3.00", total: 1 });
    });
  });

  describe("moderation", () => {
    async function reviewed(r = 1) {
      const { doctor: d } = await doctor();
      const keep = await consultation(d);
      await post(keep.consultation.id, keep.patient, { rating: 5 });
      const { patient, consultation: c } = await consultation(d);
      const id = (
        await post(c.id, patient, { rating: r, comment: "Rude!" })
      ).json().data.review.id as string;
      return { d, patient, id };
    }

    const hide = (
      id: string,
      payload: Record<string, unknown> = { reason: "Abusive language" },
      as: User = admin,
    ) =>
      app.inject({
        method: "POST",
        url: `/api/v1/admin/reviews/${id}/hide`,
        headers: authHeader(as),
        payload,
      });

    it("hiding takes the review out of the rating and the listing; showing it puts it back", async () => {
      const { d, patient, id } = await reviewed(1);
      expect(await rating(d.id)).toEqual({ rating: "3.00", total: 2 });

      const res = await hide(id);
      expect(res.statusCode).toBe(200);
      expect(res.json().data.review).toMatchObject({
        hidden: true,
        hiddenReason: "Abusive language",
        hiddenById: admin.id,
      });
      expect(await rating(d.id)).toEqual({ rating: "5.00", total: 1 });
      const listed = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${d.id}/reviews`,
      });
      expect(listed.json().data.map((r: { id: string }) => r.id)).not.toContain(
        id,
      );
      expect(listed.json().meta.total).toBe(1);

      // The author sees it is hidden, and why, and can't change it.
      const mine = await app.inject({
        method: "GET",
        url: "/api/v1/reviews/mine",
        headers: authHeader(patient),
      });
      expect(mine.json().data[0]).toMatchObject({
        id,
        hidden: true,
        hiddenReason: "Abusive language",
      });
      const edit = await patch(id, patient, { rating: 5 });
      expect(edit.statusCode).toBe(409);
      expect(edit.json().errorCode).toBe("REVIEW_HIDDEN");

      // Hiding again changes nothing and is not audited twice.
      expect(
        (await hide(id, { reason: "Again" })).json().data.review.hiddenReason,
      ).toBe("Abusive language");
      expect(
        await prisma.auditLog.count({
          where: { action: "REVIEW_HIDDEN", resourceId: id },
        }),
      ).toBe(1);

      const shown = await app.inject({
        method: "POST",
        url: `/api/v1/admin/reviews/${id}/unhide`,
        headers: authHeader(admin),
      });
      expect(shown.statusCode).toBe(200);
      expect(shown.json().data.review).toMatchObject({
        hidden: false,
        hiddenReason: null,
        hiddenAt: null,
      });
      expect(await rating(d.id)).toEqual({ rating: "3.00", total: 2 });
      expect(
        await prisma.auditLog.count({
          where: { action: "REVIEW_UNHIDDEN", resourceId: id },
        }),
      ).toBe(1);
    });

    it("hiding the only review leaves no rating", async () => {
      const { doctor: d } = await doctor();
      const { patient, consultation: c } = await consultation(d);
      const id = (await post(c.id, patient, { rating: 1 })).json().data.review
        .id;
      await hide(id);
      expect(await rating(d.id)).toEqual({ rating: null, total: 0 });
    });

    it("a review hidden while its author edits it is not changed (409 REVIEW_HIDDEN)", async () => {
      const { d, patient, id } = await reviewed(1);
      // The author's request read the review before the moderator hid it.
      const before = await prisma.review.findUniqueOrThrow({ where: { id } });
      await hide(id);
      const spy = vi
        .spyOn(prisma.review, "findUnique")
        .mockResolvedValueOnce(before as never);
      try {
        const edit = await patch(id, patient, { rating: 5 });
        expect(edit.statusCode).toBe(409);
        expect(edit.json().errorCode).toBe("REVIEW_HIDDEN");
      } finally {
        spy.mockRestore();
      }
      const after = await prisma.review.findUniqueOrThrow({ where: { id } });
      expect(after.rating).toBe(1);
      expect(after.editedAt).toBeNull();
      expect(await rating(d.id)).toEqual({ rating: "5.00", total: 1 });
    });

    it("needs a reason, an existing review and an MFA-verified admin", async () => {
      const { id } = await reviewed();
      expect((await hide(id, {})).statusCode).toBe(400);
      expect((await hide(id, { reason: "x" })).statusCode).toBe(400);
      expect((await hide(crypto.randomUUID())).statusCode).toBe(404);
      const patient = await data.createPatient();
      expect((await hide(id, undefined, patient)).statusCode).toBe(403);
      const noMfa = await app.inject({
        method: "POST",
        url: `/api/v1/admin/reviews/${id}/hide`,
        headers: authHeader(admin, { mfaVerified: false }),
        payload: { reason: "Abusive language" },
      });
      expect(noMfa.statusCode).toBe(403);
    });

    it("admins list reviews by visibility, doctor and rating", async () => {
      const { d, id } = await reviewed(2);
      await hide(id);
      const list = async (q: string) =>
        (
          await app.inject({
            method: "GET",
            url: `/api/v1/admin/reviews?doctorId=${d.id}${q}`,
            headers: authHeader(admin),
          })
        ).json();
      expect((await list("")).meta.total).toBe(2);
      const hidden = await list("&hidden=true");
      expect(hidden.data.map((r: { id: string }) => r.id)).toEqual([id]);
      expect(hidden.data[0]).toMatchObject({
        authorName: "Asha K.",
        hidden: true,
      });
      expect((await list("&hidden=false")).meta.total).toBe(1);
      expect((await list("&rating=5")).meta.total).toBe(1);
    });
  });

  describe("the public listing", () => {
    it("shows first name and last initial only, newest first, paged", async () => {
      const { doctor: d } = await doctor();
      const a = await consultation(d, ConsultationStatus.COMPLETED, {
        firstName: "Meera",
        lastName: "  sharma",
      });
      await post(a.consultation.id, a.patient, { rating: 5, comment: "Great" });
      const b = await consultation(d, ConsultationStatus.COMPLETED, {
        firstName: "Ravi",
        lastName: "Iyer",
      });
      await post(b.consultation.id, b.patient, { rating: 4 });

      const res = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${d.id}/reviews?limit=1`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.meta).toMatchObject({ total: 2, totalPages: 2, limit: 1 });
      expect(body.data).toEqual([
        {
          id: expect.any(String),
          rating: 4,
          comment: null,
          authorName: "Ravi I.",
          createdAt: expect.any(String),
          edited: false,
        },
      ]);
      const page2 = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${d.id}/reviews?limit=1&page=2`,
      });
      expect(page2.json().data[0].authorName).toBe("Meera S.");
      // Nothing that identifies the patient.
      for (const r of [res, page2]) {
        expect(r.body).not.toContain(a.patient.id);
        expect(r.body).not.toContain(b.patient.id);
        expect(r.body).not.toContain("Iyer");
        expect(r.body).not.toContain(a.patient.email);
      }
    });

    it("an unverified doctor's reviews are a 404, like their profile", async () => {
      const { doctor: d } = await doctor({ verified: false });
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/doctors/${d.id}/reviews`,
      });
      expect(res.statusCode).toBe(404);
    });
  });
});
