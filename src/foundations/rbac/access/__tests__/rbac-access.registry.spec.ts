import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineRbac } from "../../dsl/define-rbac";
import { mergePermissionValues } from "../../dsl/merge-permission-values";
import { perm } from "../../dsl/perm";
import { RbacModule } from "../../rbac.module";
import { RbacAccessRegistry } from "../rbac-access.registry";

vi.mock("../../dsl/merge-permission-values", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../dsl/merge-permission-values")>();
  return { ...actual, mergePermissionValues: vi.fn(actual.mergePermissionValues) };
});

const moduleIds = { Exam: "m-exam", User: "m-user", Roll: "m-roll" };

beforeEach(() => {
  vi.mocked(mergePermissionValues).mockClear();
});

afterEach(() => {
  RbacAccessRegistry.reset();
});

describe("RbacAccessRegistry.rule", () => {
  it("rule merges default and every role", () => {
    RbacAccessRegistry.configure({
      rbac: defineRbac({ "m-exam": { default: [], student: [perm.read("student")], parent: perm.full } }),
      moduleIds,
    });

    expect(RbacAccessRegistry.rule({ label: "Exam", action: "read", roleIds: ["student"] })).toEqual(["student"]);
    expect(RbacAccessRegistry.rule({ label: "Exam", action: "read", roleIds: ["student", "parent"] })).toBe(true);
  });

  it("rule splits alternatives", () => {
    RbacAccessRegistry.configure({
      rbac: defineRbac({
        "m-roll": { default: [perm.read], a: [perm.update("roll.owner")], b: [perm.update("owner")] },
      }),
      moduleIds,
    });

    expect(RbacAccessRegistry.rule({ label: "Roll", action: "update", roleIds: ["a", "b"] })).toEqual([
      "owner",
      "roll.owner",
    ]);
  });

  it("rule ignores a role unknown to the matrix", () => {
    RbacAccessRegistry.configure({
      rbac: defineRbac({ "m-user": { default: [perm.read("id")] } }),
      moduleIds,
    });

    expect(RbacAccessRegistry.rule({ label: "User", action: "read", roleIds: ["runtime-role"] })).toEqual(["id"]);
  });

  it("rule is true for a label with no module or a module not in the matrix", () => {
    RbacAccessRegistry.configure({ rbac: defineRbac({ "m-exam": { default: [] } }), moduleIds });

    expect(RbacAccessRegistry.rule({ label: "Invoice", action: "read", roleIds: [] })).toBe(true);
    expect(RbacAccessRegistry.rule({ label: "Roll", action: "delete", roleIds: ["x"] })).toBe(true);
  });

  it("rule is false without any grant", () => {
    RbacAccessRegistry.configure({ rbac: defineRbac({ "m-exam": { default: [] } }), moduleIds });

    expect(RbacAccessRegistry.rule({ label: "Exam", action: "read", roleIds: [] })).toBe(false);
  });

  it("rule is true for every label when no matrix is configured", () => {
    RbacAccessRegistry.configure({ rbac: null, moduleIds });

    expect(RbacAccessRegistry.rule({ label: "Exam", action: "read", roleIds: [] })).toBe(true);
    expect(RbacAccessRegistry.hasAnyPath()).toBe(false);
  });

  it("rule is cached by label|action|sorted roles", () => {
    RbacAccessRegistry.configure({
      rbac: defineRbac({ "m-exam": { default: [], a: [perm.read("student")], b: [perm.read] } }),
      moduleIds,
    });

    expect(RbacAccessRegistry.rule({ label: "Exam", action: "read", roleIds: ["b", "a"] })).toBe(true);
    expect(RbacAccessRegistry.rule({ label: "Exam", action: "read", roleIds: ["a", "b"] })).toBe(true);

    expect(mergePermissionValues).toHaveBeenCalledTimes(1);
  });
});

describe("RbacAccessRegistry paths", () => {
  it("pathActions ignores create", () => {
    RbacAccessRegistry.configure({
      rbac: defineRbac({ "m-roll": { default: [perm.read, perm.create("owner"), perm.update("owner")] } }),
      moduleIds,
    });

    expect(RbacAccessRegistry.pathActions("Roll")).toEqual(new Set(["update"]));
    expect(RbacAccessRegistry.pathLabels()).toEqual(["Roll"]);
    const warnings = RbacAccessRegistry.createPathWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Roll");
    expect(warnings[0]).toContain("owner");
  });

  it("hasAnyPath is false for a matrix of true/false only", () => {
    RbacAccessRegistry.configure({
      rbac: defineRbac({ "m-exam": { default: [perm.read], admin: perm.full }, "m-roll": { default: [] } }),
      moduleIds,
    });

    expect(RbacAccessRegistry.hasAnyPath()).toBe(false);
    expect(RbacAccessRegistry.pathLabels()).toEqual([]);
  });

  it("hasAnyPath is true when one block holds a read, update or delete path", () => {
    RbacAccessRegistry.configure({
      rbac: defineRbac({ "m-user": { default: [perm.read, perm.update("id")] } }),
      moduleIds,
    });

    expect(RbacAccessRegistry.hasAnyPath()).toBe(true);
  });

  it("configure clears the caches", () => {
    RbacAccessRegistry.configure({ rbac: defineRbac({ "m-exam": { default: [perm.read("student")] } }), moduleIds });
    expect(RbacAccessRegistry.rule({ label: "Exam", action: "read", roleIds: [] })).toEqual(["student"]);

    RbacAccessRegistry.configure({ rbac: defineRbac({ "m-exam": { default: [perm.read] } }), moduleIds });
    expect(RbacAccessRegistry.rule({ label: "Exam", action: "read", roleIds: [] })).toBe(true);
    expect(RbacAccessRegistry.pathActions("Exam")).toEqual(new Set());
  });
});

describe("RbacModule.register", () => {
  it("configure without moduleIds when rbac is given throws", () => {
    expect(() =>
      RbacModule.register({ moduleUserPaths: {}, rbac: defineRbac({ "m-exam": { default: [perm.read("student")] } }) }),
    ).toThrow("RbacModule.register: moduleIds is required when rbac is passed");
  });

  it("configures the registry with the matrix and the label map", () => {
    RbacModule.register({
      moduleUserPaths: {},
      rbac: defineRbac({ "m-exam": { default: [perm.read("student")] } }),
      moduleIds,
    });

    expect(RbacAccessRegistry.pathActions("Exam")).toEqual(new Set(["read"]));
  });
});
