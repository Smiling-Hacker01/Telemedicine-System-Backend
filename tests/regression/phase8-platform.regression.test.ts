/**
 * Phase 8 regressions: a bug found while building the platform foundations.
 *
 * P8-01: unscoped lists (`/admin/doctors`, `/admin/bookings`, the admin
 * dashboard, public doctor search) load each row's account with a second
 * query. A user deleted between the two made the required relation null and
 * the request failed with 500 ("Inconsistent query result"); the count could
 * also disagree with the page. Each is now read in one snapshot.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { User } from "@prisma/client";
import { TestData, authHeader, buildTestApp } from "../helpers/index.js";

describe("Phase 8 — platform foundations", () => {
  let app: FastifyInstance;
  const data = new TestData();
  let admin: User;

  beforeAll(async () => {
    app = await buildTestApp();
    admin = await data.createAdmin();
  });

  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  it("P8-01: lists never fail while accounts are being deleted", async () => {
    let stop = false;
    // Doctors and bookings appear and disappear while the admin pages through.
    const churn = async () => {
      while (!stop) {
        const temp = new TestData();
        const { doctor } = await temp.createDoctor();
        const slot = await temp.createSlot({ doctorId: doctor.id });
        await temp.createBooking({
          patientId: (await temp.createPatient()).id,
          doctor,
          slot,
        });
        await temp.cleanup();
      }
    };
    const workers = [churn(), churn(), churn()];

    const failures: string[] = [];
    let requests = 0;
    const until = Date.now() + 4000;
    try {
      while (Date.now() < until) {
        for (const url of [
          "/api/v1/admin/doctors?limit=100",
          "/api/v1/admin/bookings?limit=100",
          "/api/v1/admin/analytics",
          "/api/v1/admin/audit-logs?limit=100",
          // Public search is cached; a new page size each time reaches the DB.
          `/api/v1/search/doctors?limit=${(requests % 41) + 10}`,
        ]) {
          const res = await app.inject({
            method: "GET",
            url,
            headers: url.includes("/admin/") ? authHeader(admin) : {},
          });
          requests++;
          if (res.statusCode !== 200) {
            failures.push(`${url}: ${res.statusCode}`);
          } else {
            const { data: rows, meta } = res.json();
            // The count comes from the same snapshot as the page.
            if (meta) expect(meta.total).toBeGreaterThanOrEqual(rows.length);
          }
        }
      }
    } finally {
      stop = true;
      await Promise.all(workers);
    }
    expect(failures).toEqual([]);
    expect(requests).toBeGreaterThan(10);
  }, 30_000);
});
