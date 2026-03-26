import { readFile, writeFile } from "fs/promises";
import { existsSync } from "fs";
import type { IIdea } from "./types";

export async function parseIdeas(filePath: string): Promise<IIdea[]> {
  if (!existsSync(filePath)) return [];

  const content = await readFile(filePath, "utf-8");
  const ideas: IIdea[] = [];

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const exploredMatch = trimmed.match(/^-\s*~~(.+?)~~$/);
    if (exploredMatch) {
      ideas.push({ text: exploredMatch[1].trim(), explored: true });
      continue;
    }

    const ideaMatch = trimmed.match(/^-\s*(.+)$/);
    if (ideaMatch) {
      let text = ideaMatch[1].trim();
      let parentId: string | undefined;
      const parentMatch = text.match(/>\s*parent:\s*(\S+)/);
      if (parentMatch) {
        parentId = parentMatch[1];
        text = text.replace(parentMatch[0], "").trim();
      }
      ideas.push({ text, parentId, explored: false });
    }
  }

  return ideas;
}

export async function markIdeaExplored(filePath: string, ideaText: string) {
  if (!existsSync(filePath)) return;

  const content = await readFile(filePath, "utf-8");
  const updated = content.replace(
    new RegExp(`^(- )${escapeRegex(ideaText)}$`, "m"),
    `$1~~${ideaText}~~`
  );
  await writeFile(filePath, updated);
}

export async function appendIdea(filePath: string, text: string) {
  let content = "";
  if (existsSync(filePath)) {
    content = await readFile(filePath, "utf-8");
  } else {
    content = "# Ideas\n\n";
  }

  if (!content.endsWith("\n")) content += "\n";
  content += `- ${text}\n`;
  await writeFile(filePath, content);
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
