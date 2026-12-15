import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineEntity } from "../../../../common/helpers/define-entity";
import { entityDescriptorRegistry } from "../../../../common/registries/entity-descriptor.registry";
import { entityTenancyRegistry } from "../../../../common/registries/entity-tenancy.registry";
import { perm } from "../../dsl/perm";
import { compilePath } from "../compile-path";
import { RbacAccessRegistry } from "../rbac-access.registry";

function meta(labelName: string) {
  const name = labelName.toLowerCase();
  return { type: `cp-${name}s`, endpoint: `cp-${name}s`, nodeName: name, labelName };
}

function rel(labelName: string, relationship: string, direction: "in" | "out", extra: Record<string, unknown> = {}) {
  return { model: meta(labelName), relationship, direction, cardinality: "one" as const, ...extra };
}

const registeredTypes: string[] = [];
const registeredLabels = new Set<string>();

function entity(params: {
  type: string;
  labelName: string;
  relationships: Record<string, any>;
  isProjection?: boolean;
}): void {
  registeredTypes.push(params.type);
  registeredLabels.add(params.labelName);
  defineEntity<{ name: string }>()({
    type: params.type,
    endpoint: params.type,
    nodeName: params.labelName.toLowerCase(),
    labelName: params.labelName,
    fields: { name: { type: "string" as const } },
    relationships: params.relationships,
    ...(params.isProjection ? { isProjection: true } : {}),
  });
}

afterEach(() => {
  while (registeredTypes.length) entityDescriptorRegistry.unregister(registeredTypes.pop());
  for (const label of registeredLabels) entityTenancyRegistry.unregister(label);
  registeredLabels.clear();
  RbacAccessRegistry.reset();
  vi.restoreAllMocks();
});

describe("compilePath", () => {
  it("compiles id on any label to the alias id", () => {
    expect(compilePath({ label: "Exam", alias: "exam", path: "id" })).toEqual({
      cypher: "exam.id = $currentUserId",
      hops: [],
    });
    expect(compilePath({ label: "NoDescriptorAtAll", alias: "x", path: "id" })?.cypher).toBe("x.id = $currentUserId");
  });

  it("compiles one hop", () => {
    entity({ type: "cp-exams", labelName: "Exam", relationships: { student: rel("User", "TAKEN_BY", "out") } });

    expect(compilePath({ label: "Exam", alias: "exam", path: "student" })).toEqual({
      cypher: "EXISTS { MATCH (exam)-[:TAKEN_BY]->(:User {id: $currentUserId}) }",
      hops: [{ from: "Exam", relationship: "TAKEN_BY", to: "User" }],
    });
  });

  it("compiles two hops with the directions of the descriptors", () => {
    entity({ type: "cp-topics", labelName: "Topic", relationships: { subject: rel("Subject", "HAS_TOPIC", "in") } });
    entity({ type: "cp-subjects", labelName: "Subject", relationships: { student: rel("User", "ENROLLED_IN", "in") } });

    expect(compilePath({ label: "Topic", alias: "topic", path: "subject.student" })).toEqual({
      cypher: "EXISTS { MATCH (topic)<-[:HAS_TOPIC]-(:Subject)<-[:ENROLLED_IN]-(:User {id: $currentUserId}) }",
      hops: [
        { from: "Topic", relationship: "HAS_TOPIC", to: "Subject" },
        { from: "Subject", relationship: "ENROLLED_IN", to: "User" },
      ],
    });
  });

  it("looks a segment up by dtoKey, not by the relationship key", () => {
    entity({
      type: "cp-rolls",
      labelName: "Roll",
      relationships: { owner_rel: rel("User", "OWNED_BY", "out", { dtoKey: "owner" }) },
    });

    expect(compilePath({ label: "Roll", alias: "roll", path: "owner" })?.cypher).toBe(
      "EXISTS { MATCH (roll)-[:OWNED_BY]->(:User {id: $currentUserId}) }",
    );
    expect(compilePath({ label: "Roll", alias: "roll", path: "owner_rel" })).toBeNull();
  });

  it("compiles when several owning descriptors of a label agree", () => {
    entity({ type: "cp-rolls", labelName: "Roll", relationships: { owner: rel("User", "OWNED_BY", "out") } });
    entity({
      type: "cp-roll-summaries",
      labelName: "Roll",
      relationships: { owner: rel("User", "OWNED_BY", "out"), camera: rel("Camera", "SHOT_WITH", "out") },
    });

    expect(compilePath({ label: "Roll", alias: "roll", path: "owner" })?.cypher).toBe(
      "EXISTS { MATCH (roll)-[:OWNED_BY]->(:User {id: $currentUserId}) }",
    );
  });

  it("does not compile a name two owners disagree on, and logs it once per label and path", () => {
    entity({ type: "cp-rolls", labelName: "Roll", relationships: { owner: rel("User", "OWNED_BY", "out") } });
    entity({ type: "cp-roll-copies", labelName: "Roll", relationships: { owner: rel("User", "CREATED", "out") } });
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);

    expect(compilePath({ label: "Roll", alias: "roll", path: "owner" })).toBeNull();
    expect(RbacAccessRegistry.compiledAlternatives({ label: "Roll", path: "owner", alias: "roll" })).toBeNull();
    expect(RbacAccessRegistry.compiledAlternatives({ label: "Roll", path: "owner", alias: "roll" })).toBeNull();
    expect(RbacAccessRegistry.compiledAlternatives({ label: "Roll", path: "owner", alias: "r" })).toBeNull();

    expect(error).toHaveBeenCalledTimes(1);
  });

  it("ignores a projection when an owner of the label exists", () => {
    entity({
      type: "cp-annotations",
      labelName: "Annotation",
      relationships: { owner: rel("User", "OWNED_BY", "out") },
    });
    entity({
      type: "cp-portal-annotations",
      labelName: "Annotation",
      isProjection: true,
      relationships: { portalowner: rel("PortalUser", "OWNED_BY", "out", { dtoKey: "owner" }) },
    });

    expect(compilePath({ label: "Annotation", alias: "annotation", path: "owner" })?.cypher).toBe(
      "EXISTS { MATCH (annotation)-[:OWNED_BY]->(:User {id: $currentUserId}) }",
    );
  });

  it("compiles a projection-only label from its projection", () => {
    entity({
      type: "cp-portal-notes",
      labelName: "PortalNote",
      isProjection: true,
      relationships: { author: rel("User", "WROTE", "in") },
    });

    expect(compilePath({ label: "PortalNote", alias: "note", path: "author" })?.cypher).toBe(
      "EXISTS { MATCH (note)<-[:WROTE]-(:User {id: $currentUserId}) }",
    );
  });

  it("does not compile a polymorphic relationship with two candidate labels", () => {
    entity({
      type: "cp-comments",
      labelName: "Comment",
      relationships: {
        target: rel("User", "ABOUT", "out", {
          polymorphic: { candidates: [meta("User"), meta("Person")], discriminator: () => meta("User") },
        }),
      },
    });

    expect(compilePath({ label: "Comment", alias: "comment", path: "target" })).toBeNull();
  });

  it("does not compile a path that does not end at User", () => {
    entity({ type: "cp-topics", labelName: "Topic", relationships: { subject: rel("Subject", "HAS_TOPIC", "in") } });

    expect(compilePath({ label: "Topic", alias: "topic", path: "subject" })).toBeNull();
  });

  it("does not compile an unknown segment", () => {
    entity({ type: "cp-exams", labelName: "Exam", relationships: { student: rel("User", "TAKEN_BY", "out") } });

    expect(compilePath({ label: "Exam", alias: "exam", path: "teacher" })).toBeNull();
    expect(compilePath({ label: "Exam", alias: "exam", path: "student.id" })).toBeNull();
  });
});

describe("RbacAccessRegistry over compiled paths", () => {
  function adhstudy(): void {
    entity({ type: "cp-exams", labelName: "Exam", relationships: { student: rel("User", "TAKEN_BY", "out") } });
    entity({ type: "cp-topics", labelName: "Topic", relationships: { subject: rel("Subject", "HAS_TOPIC", "in") } });
    entity({ type: "cp-subjects", labelName: "Subject", relationships: { student: rel("User", "ENROLLED_IN", "in") } });
    RbacAccessRegistry.configure({
      rbac: {
        "m-exam": { default: [], student: [perm.read("student"), perm.update("student")] },
        "m-topic": { default: [], student: [perm.read("subject.student"), perm.create("subject.student")] },
        "m-subject": { default: [perm.read, perm.update("student")] },
        "m-broken": { default: [perm.delete("nowhere")] },
      },
      moduleIds: { Exam: "m-exam", Topic: "m-topic", Subject: "m-subject", Broken: "m-broken" },
    });
  }

  it("maps a written label and relationship type to the path labels whose path crosses it", () => {
    adhstudy();

    expect(RbacAccessRegistry.dependentPathLabels({ label: "Subject", relationshipTypes: ["ENROLLED_IN"] })).toEqual([
      "Subject",
      "Topic",
    ]);
    expect(RbacAccessRegistry.dependentPathLabels({ label: "Exam", relationshipTypes: ["TAKEN_BY"] })).toEqual([
      "Exam",
    ]);
    expect(RbacAccessRegistry.dependentPathLabels({ label: "User", relationshipTypes: ["TAKEN_BY"] })).toEqual([
      "Exam",
    ]);
    expect(RbacAccessRegistry.dependentPathLabels({ label: "Subject", relationshipTypes: [] })).toEqual([]);
    expect(RbacAccessRegistry.dependentPathLabels({ label: "Exam", relationshipTypes: ["HAS_TOPIC"] })).toEqual([]);
  });

  it("warmUp logs each path that does not compile and each create path", () => {
    adhstudy();
    const log = { error: vi.fn(), warn: vi.fn() };

    RbacAccessRegistry.warmUp(log);

    expect(log.error.mock.calls).toEqual([['rbac: path "nowhere" on Broken does not compile']]);
    expect(log.warn.mock.calls).toEqual([['rbac: create path "subject.student" on Topic is not enforced by the API']]);
  });

  it("compiledAlternatives returns the compiled Cypher for the alias", () => {
    adhstudy();

    expect(RbacAccessRegistry.compiledAlternatives({ label: "Topic", path: "subject.student", alias: "t" })).toBe(
      "EXISTS { MATCH (t)<-[:HAS_TOPIC]-(:Subject)<-[:ENROLLED_IN]-(:User {id: $currentUserId}) }",
    );
  });
});
