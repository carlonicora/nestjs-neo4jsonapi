import { describe, it, expect } from "vitest";
import { makeTemplateData } from "./fixtures";
import { generateControllerFile } from "../templates/controller.template";
import { generateControllerSpecFile } from "../templates/controller.spec.template";
import { generatePostDTOFile } from "../templates/dto.post.template";
import { generatePutDTOFile } from "../templates/dto.put.template";
import { generateRepositorySpecFile } from "../templates/repository.spec.template";
import { generateServiceSpecFile } from "../templates/service.spec.template";

describe("controller template", () => {
  const code = generateControllerFile(makeTemplateData());

  it("declares its permission section, without which an app with enforce on does not start", () => {
    expect(code).toContain('import { ModuleId } from "@test/shared";');
    expect(code).toContain("@ModuleACL({ module: ModuleId.Widget })\n@Controller()");
  });

  it("imports the types of decorated parameters as types (isolatedModules + emitDecoratorMetadata)", () => {
    expect(code).toContain('import type { FastifyReply } from "fastify";');
    expect(code).toContain("  type AuthenticatedRequest,");
  });
});

describe("generated spec mocks follow the base classes", () => {
  it("the repository spec mocks the record path rule", () => {
    const code = generateRepositorySpecFile(makeTemplateData());
    expect(code).toContain("recordAccess: vi.fn()");
    expect(code).toContain("recordAccessApplies: vi.fn()");
    expect(code).toContain("validateRelatedNodes: vi.fn()");
  });

  it("the controller spec mocks restrictWrites", () => {
    expect(generateControllerSpecFile(makeTemplateData())).toContain("restrictWrites: vi.fn()");
  });

  it("the service spec returns entities from the repository, not a { data, meta } page", () => {
    const code = generateServiceSpecFile(makeTemplateData());
    expect(code).toContain("repository.find.mockResolvedValue([MOCK_WIDGET])");
    expect(code).not.toMatch(/repository\.\w+\.mockResolvedValue\(\{\s*data:/);
    expect(code).not.toContain("mockReturnValue(MOCK_JSONAPI");
  });

  it("the service spec compares companies only for a company-scoped entity", () => {
    expect(generateServiceSpecFile(makeTemplateData())).toContain("different-company-id");
    expect(generateServiceSpecFile(makeTemplateData({ isCompanyScoped: false }))).not.toContain("different-company-id");
  });

  it("the specs import the descriptor only when a test uses it", () => {
    for (const generate of [generateServiceSpecFile, generateRepositorySpecFile]) {
      const code = generate(makeTemplateData({ relationships: [] }));
      expect(code).not.toContain("WidgetDescriptor");
    }
  });
});

describe("DTO relationships", () => {
  const target = {
    key: "tag",
    model: "tagMeta",
    relatedEntity: { name: "Tag", directory: "features/studio", camelCase: "tag", pascalCase: "Tag", kebabCase: "tag" },
    direction: "out",
    relationship: "HAS_TAG",
    required: false,
    isNewStructure: true,
  };
  const data = makeTemplateData({
    relationships: [
      { ...target, cardinality: "one", dtoKey: "reviewed-by" },
      {
        ...target,
        cardinality: "many",
        dtoKey: "tags",
        fields: [{ name: "position", type: "number", tsType: "number", required: false }],
      },
    ] as any,
  });

  it.each([
    ["post", generatePostDTOFile],
    ["put", generatePutDTOFile],
  ])("%s: named by the wire key the service reads, to-many wrapped in `data`", (_name, generate) => {
    const code = generate(data);
    expect(code).toMatch(/^  "reviewed-by"\??: /m);
    expect(code).toMatch(/^  tags\?: \w+TagsListDTO;$/m);
    expect(code).toMatch(/class \w+TagsListDTO \{[^}]*\{ each: true \}[^}]*data: \w+TagsItemDTO\[\];/);
  });
});
