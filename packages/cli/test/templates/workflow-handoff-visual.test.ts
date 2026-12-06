import { describe, expect, it } from "vitest";
import {
  collectPlatformTemplates,
  PLATFORM_IDS,
} from "../../src/configurators/index.js";
import {
  academicWorkflowMdTemplate,
  quantLeanWorkflowMdTemplate,
} from "../../src/templates/trellis/index.js";

function getMarkdownSection(
  content: string,
  headingPrefix: string,
  stopPattern: string,
): string {
  const escapedHeading = headingPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `${escapedHeading}[^\\n]*\\n([\\s\\S]*?)(?=\\n${stopPattern}|$)`,
  );
  const match = pattern.exec(content.replace(/\r\n/g, "\n"));
  if (!match) {
    throw new Error(`Section "${headingPrefix}" not found`);
  }
  return match[1];
}

describe("workflow stage handoff (T-09) and visual self-check (T-10)", () => {
  it("academicWorkflowMdTemplate includes stage handoff under Records and evidence", () => {
    const section = getMarkdownSection(
      academicWorkflowMdTemplate,
      "### Records and evidence",
      "### ",
    );
    expect(section).toContain("## 当前研究状态");
    expect(section).toContain("docs/research/<topic>.md");
    expect(section).toContain("## Handoff");
    expect(section).toContain("prd.md");
    expect(section).toContain("fresh clean session");
    expect(section).toContain("lossy compaction");
  });

  it("academicWorkflowMdTemplate includes visual self-check under Scientific verification", () => {
    const section = getMarkdownSection(
      academicWorkflowMdTemplate,
      "### Scientific verification",
      "### ",
    );
    expect(section).toContain("`plotting`");
    expect(section).toContain("`writing`");
    expect(section).toContain(".png");
    expect(section).toContain(".pdf");
    expect(section).toContain(".docx");
    expect(section).toContain("HTML");
    expect(section).toContain("clipped labels");
    expect(section).toContain("overlapping legends");
    expect(section).toContain("broken math rendering");
    expect(section).toContain("layout drift");
  });

  it("quantLeanWorkflowMdTemplate includes stage handoff under Default boundaries", () => {
    const section = getMarkdownSection(
      quantLeanWorkflowMdTemplate,
      "### Default boundaries",
      "### ",
    );
    expect(section).toContain("## Handoff");
    expect(section).toContain("prd.md");
    expect(section).toContain("current goal");
    expect(section).toContain("verified decisions");
    expect(section).toContain("key file");
    expect(section).toContain("next step");
    expect(section).toContain("fresh clean session");
    expect(section).toContain("lossy auto-compaction");
  });

  it("quantLeanWorkflowMdTemplate includes visual self-check under 2.2 Check", () => {
    const section = getMarkdownSection(
      quantLeanWorkflowMdTemplate,
      "#### 2.2 Check",
      "#### ",
    );
    expect(section).toContain("frontend or UI changes");
    expect(section).toContain("rendered screenshots");
    expect(section).toContain("browser preview");
    expect(section).toContain("reporting done");
  });

  it("rendered continue.md includes Handoff check in Step 2 across all platforms", () => {
    const checkedPlatforms: string[] = [];

    for (const platform of PLATFORM_IDS) {
      const files = collectPlatformTemplates(platform);
      if (!files) continue;

      const continueEntries = [...files.entries()].filter(([relPath]) =>
        /(?:^|\/)(?:trellis-)?continue(?:\.md|\.toml|\/SKILL\.md)$/.test(
          relPath,
        ),
      );
      if (continueEntries.length === 0) continue;

      checkedPlatforms.push(platform);
      for (const [relPath, content] of continueEntries) {
        const step2 = getMarkdownSection(
          content,
          "## Step 2: Restore work context",
          "## ",
        );
        expect(step2, `${platform} (${relPath}) missing ## Handoff`).toContain(
          "## Handoff",
        );
        expect(step2, `${platform} (${relPath}) missing prd.md`).toContain(
          "prd.md",
        );
        expect(
          step2,
          `${platform} (${relPath}) missing ## 当前研究状态`,
        ).toContain("## 当前研究状态");
        expect(
          step2,
          `${platform} (${relPath}) missing clean resumption wording`,
        ).toContain("fresh session resumes cleanly without replaying full history");
      }
    }

    expect(checkedPlatforms).toContain("claude-code");
    expect(checkedPlatforms).toContain("antigravity");
    expect(checkedPlatforms).toContain("codex");
    expect(checkedPlatforms).toContain("cursor");
    expect(checkedPlatforms).toContain("gemini");
    expect(checkedPlatforms).toContain("pi");
    expect(checkedPlatforms.length).toBeGreaterThanOrEqual(15);
  });
});
