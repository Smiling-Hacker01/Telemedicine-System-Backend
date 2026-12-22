/** Phase 9 patient profile over HTTP. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { User } from "@prisma/client";
import { prisma } from "../../src/config/database.js";
import { TestData, authHeader, buildTestApp } from "../helpers/index.js";

describe("Patient profile (Phase 9)", () => {
  let app: FastifyInstance;
  let patient: User;
  const data = new TestData();
  const url = "/api/v1/patients/me/profile";

  const get = (user: User) =>
    app.inject({ method: "GET", url, headers: authHeader(user) });
  const patch = (user: User, payload: object) =>
    app.inject({ method: "PATCH", url, headers: authHeader(user), payload });

  beforeAll(async () => {
    app = await buildTestApp();
    patient = await data.createPatient();
  });
  afterAll(async () => {
    await data.cleanup();
    await app.close();
  });

  it("updates, reads back, clears with null, and audits field names only", async () => {
    const full = {
      phone: "+919876543210",
      dateOfBirth: "1992-02-29",
      gender: "FEMALE",
      bloodGroup: "AB_NEGATIVE",
      address: "12 Lake Road, Pune",
      emergencyContactName: "Ravi",
      emergencyContactPhone: "+919876543211",
    };
    expect((await patch(patient, full)).statusCode).toBe(200);
    expect((await get(patient)).json().data.profile).toMatchObject(full);

    const cleared = await patch(patient, { address: null, gender: "FEMALE" });
    expect(cleared.json().data.profile).toMatchObject({
      ...full,
      address: null,
    });

    const rows = await prisma.auditLog.findMany({
      where: { actorId: patient.id, action: "PATIENT_PROFILE_UPDATED" },
      orderBy: { timestamp: "asc" },
    });
    expect(rows.map((r) => r.metadata)).toEqual([
      { changedFields: Object.keys(full) },
      { changedFields: ["address"] },
    ]);
    expect(JSON.stringify(rows)).not.toContain("Lake Road");
  });

  it("refuses invalid, unknown and empty input", async () => {
    const tomorrow = new Date(Date.now() + 2 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    for (const payload of [
      {},
      { gender: "Male" },
      { bloodGroup: "O+" },
      { dateOfBirth: tomorrow },
      { dateOfBirth: "1800-01-01" },
      { dateOfBirth: "1990-02-30" },
      { phone: "12345" },
      { firstName: null },
      { address: "x".repeat(501) },
      { role: "ADMIN" },
    ]) {
      const res = await patch(patient, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it("is for signed-in patients only", async () => {
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const { user } = await data.createDoctor();
    expect((await get(user)).statusCode).toBe(403);
    expect((await patch(user, { address: "x" })).statusCode).toBe(403);
  });
});
