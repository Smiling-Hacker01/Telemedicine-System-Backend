import { describe, expect, it } from "vitest";
import { doctorDisplayName } from "../../src/shared/utils/names.js";

describe("doctorDisplayName", () => {
  it.each([
    [{ firstName: "Ananya", lastName: "Iyer" }, "Dr Ananya Iyer"],
    [{ firstName: "Dr. Vaidya", lastName: "Sharma" }, "Dr Vaidya Sharma"],
    [{ firstName: "dr  Meera", lastName: "Kapoor" }, "Dr Meera Kapoor"],
    [{ firstName: " Rajesh ", lastName: " Mehta " }, "Dr Rajesh Mehta"],
    [{ firstName: "Drishti", lastName: "Rao" }, "Dr Drishti Rao"],
  ])("%j is %j", (profile, name) =>
    expect(doctorDisplayName(profile)).toBe(name),
  );

  it("is null when no name is on file", () => {
    expect(doctorDisplayName(null)).toBeNull();
    expect(doctorDisplayName({ firstName: " ", lastName: "" })).toBeNull();
    expect(doctorDisplayName({ firstName: "Dr.", lastName: "" })).toBeNull();
  });
});
