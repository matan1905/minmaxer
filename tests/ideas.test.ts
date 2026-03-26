import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { parseIdeas, markIdeaExplored, appendIdea } from "../src/ideas";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { readFile } from "fs/promises";
import { resolve } from "path";

const TEST_DIR = resolve(import.meta.dir, "fixtures/tmp/ideas-test");
const IDEAS_FILE = resolve(TEST_DIR, "ideas.md");

beforeEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
});

describe("parseIdeas", () => {
  test("returns empty for non-existent file", async () => {
    const ideas = await parseIdeas(IDEAS_FILE);
    expect(ideas).toEqual([]);
  });

  test("parses unexplored ideas", async () => {
    writeFileSync(IDEAS_FILE, "# Ideas\n\n- Try a greedy approach\n- Use dynamic programming\n");
    const ideas = await parseIdeas(IDEAS_FILE);

    expect(ideas.length).toBe(2);
    expect(ideas[0].text).toBe("Try a greedy approach");
    expect(ideas[0].explored).toBe(false);
    expect(ideas[1].text).toBe("Use dynamic programming");
    expect(ideas[1].explored).toBe(false);
  });

  test("parses explored (strikethrough) ideas", async () => {
    writeFileSync(IDEAS_FILE, "# Ideas\n\n- ~~Already tried this~~\n- Still pending\n");
    const ideas = await parseIdeas(IDEAS_FILE);

    expect(ideas.length).toBe(2);
    expect(ideas[0].text).toBe("Already tried this");
    expect(ideas[0].explored).toBe(true);
    expect(ideas[1].text).toBe("Still pending");
    expect(ideas[1].explored).toBe(false);
  });

  test("parses ideas with parent directives", async () => {
    writeFileSync(IDEAS_FILE, "- Improve branch abc123 > parent: abc123\n");
    const ideas = await parseIdeas(IDEAS_FILE);

    expect(ideas.length).toBe(1);
    expect(ideas[0].text).toBe("Improve branch abc123");
    expect(ideas[0].parentId).toBe("abc123");
  });

  test("ignores comments and blank lines", async () => {
    writeFileSync(IDEAS_FILE, "# Title\n\n## Section\n\n- Real idea\n\n");
    const ideas = await parseIdeas(IDEAS_FILE);
    expect(ideas.length).toBe(1);
    expect(ideas[0].text).toBe("Real idea");
  });
});

describe("markIdeaExplored", () => {
  test("wraps idea in strikethrough", async () => {
    writeFileSync(IDEAS_FILE, "# Ideas\n\n- Try a greedy approach\n- Keep this one\n");
    await markIdeaExplored(IDEAS_FILE, "Try a greedy approach");

    const content = await readFile(IDEAS_FILE, "utf-8");
    expect(content).toContain("- ~~Try a greedy approach~~");
    expect(content).toContain("- Keep this one");
  });

  test("does nothing for non-existent file", async () => {
    await markIdeaExplored(IDEAS_FILE, "anything");
    expect(existsSync(IDEAS_FILE)).toBe(false);
  });
});

describe("appendIdea", () => {
  test("creates file with header if it doesn't exist", async () => {
    await appendIdea(IDEAS_FILE, "New idea");
    const content = await readFile(IDEAS_FILE, "utf-8");
    expect(content).toContain("# Ideas");
    expect(content).toContain("- New idea");
  });

  test("appends to existing file", async () => {
    writeFileSync(IDEAS_FILE, "# Ideas\n\n- Existing idea\n");
    await appendIdea(IDEAS_FILE, "Another idea");

    const content = await readFile(IDEAS_FILE, "utf-8");
    expect(content).toContain("- Existing idea");
    expect(content).toContain("- Another idea");
  });
});
