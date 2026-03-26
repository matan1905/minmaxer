import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { ResearchTree } from "../src/tree";
import { existsSync, mkdirSync, rmSync } from "fs";
import { resolve } from "path";

const TEST_DIR = resolve(import.meta.dir, "fixtures/tmp/tree-test");

function freshTree() {
  return new ResearchTree(TEST_DIR);
}

beforeEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
});

describe("ResearchTree", () => {
  describe("createRoot", () => {
    test("creates a root node with correct defaults", () => {
      const tree = freshTree();
      const root = tree.createRoot("my baseline");

      expect(root.parentId).toBeNull();
      expect(root.parentIds).toEqual([]);
      expect(root.branchName).toBe("main");
      expect(root.score).toBeNull();
      expect(root.status).toBe("pending");
      expect(root.depth).toBe(0);
      expect(root.description).toBe("my baseline");
      expect(root.source).toBe("human");
      expect(root.children).toEqual([]);
      expect(tree.root).toBe(root);
    });

    test("uses 'baseline' as default description", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      expect(root.description).toBe("baseline");
    });
  });

  describe("createChild", () => {
    test("creates a child node linked to parent", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      const child = tree.createChild(root.id, "test experiment", "ai");

      expect(child.parentId).toBe(root.id);
      expect(child.parentIds).toEqual([root.id]);
      expect(child.depth).toBe(1);
      expect(child.source).toBe("ai");
      expect(child.branchName).toMatch(/^research\//);
      expect(root.children).toContain(child.id);
    });

    test("inherits score history from parent", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);
      const child = tree.createChild(root.id, "child", "ai");

      expect(child.scoreHistory).toEqual([0.5]);
    });

    test("throws for missing parent", () => {
      const tree = freshTree();
      expect(() => tree.createChild("nonexistent", "test", "ai")).toThrow("not found");
    });
  });

  describe("createCrossoverChild", () => {
    test("creates a child with two parents", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      const childA = tree.createChild(root.id, "A", "ai");
      tree.markCompleted(childA.id, 0.8);

      const childB = tree.createChild(root.id, "B", "ai");
      tree.markCompleted(childB.id, 0.6);

      const crossover = tree.createCrossoverChild(childA.id, childB.id, "A x B");

      expect(crossover.parentIds).toEqual([childA.id, childB.id]);
      expect(crossover.parentId).toBe(childA.id);
      expect(crossover.source).toBe("crossover");
      expect(crossover.depth).toBe(2);
      expect(crossover.metadata.crossoverParents).toEqual([childA.id, childB.id]);
    });

    test("uses the better-scoring parent as primary parent", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      const childA = tree.createChild(root.id, "A", "ai");
      tree.markCompleted(childA.id, 0.3);

      const childB = tree.createChild(root.id, "B", "ai");
      tree.markCompleted(childB.id, 0.9);

      const crossover = tree.createCrossoverChild(childA.id, childB.id, "AxB");
      expect(crossover.parentId).toBe(childB.id);
    });
  });

  describe("markCompleted", () => {
    test("updates node status, score, and best tracking", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.75, { key: "val" });

      expect(root.status).toBe("completed");
      expect(root.score).toBe(0.75);
      expect(root.completedAt).not.toBeNull();
      expect(root.metadata.key).toBe("val");
      expect(tree.bestNode).toBe(root);
      expect(tree.totalExperiments).toBe(1);
    });

    test("tracks best node across multiple completions", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      const child = tree.createChild(root.id, "better", "ai");
      tree.markCompleted(child.id, 0.9);
      expect(tree.bestNode).toBe(child);

      const child2 = tree.createChild(root.id, "worse", "ai");
      tree.markCompleted(child2.id, 0.3);
      expect(tree.bestNode).toBe(child);
    });
  });

  describe("markFailed", () => {
    test("marks node as failed with error message", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markFailed(root.id, "some error");

      expect(root.status).toBe("failed");
      expect(root.metadata.error).toBe("some error");
      expect(root.completedAt).not.toBeNull();
      expect(tree.totalExperiments).toBe(1);
    });
  });

  describe("markPruned", () => {
    test("marks node as pruned", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markPruned(root.id);
      expect(root.status).toBe("pruned");
    });
  });

  describe("getAncestry", () => {
    test("returns full path from root to node", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);
      const c1 = tree.createChild(root.id, "c1", "ai");
      tree.markCompleted(c1.id, 0.6);
      const c2 = tree.createChild(c1.id, "c2", "ai");

      const ancestry = tree.getAncestry(c2.id);
      expect(ancestry.map((n) => n.id)).toEqual([root.id, c1.id, c2.id]);
    });
  });

  describe("selectExpansionCandidates", () => {
    test("returns root when only root is completed", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      const candidates = tree.selectExpansionCandidates(3, 15, 1.41);
      expect(candidates.length).toBe(1);
      expect(candidates[0].id).toBe(root.id);
    });

    test("returns empty when no completed nodes", () => {
      const tree = freshTree();
      tree.createRoot();
      const candidates = tree.selectExpansionCandidates(3, 15, 1.41);
      expect(candidates.length).toBe(0);
    });

    test("respects maxDepth", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      const candidates = tree.selectExpansionCandidates(3, 0, 1.41);
      expect(candidates.length).toBe(0);
    });

    test("uses UCB1 to balance exploration and exploitation", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      const highChild = tree.createChild(root.id, "high", "ai");
      tree.markCompleted(highChild.id, 0.9);

      const lowChild = tree.createChild(root.id, "low", "ai");
      tree.markCompleted(lowChild.id, 0.1);

      const candidates = tree.selectExpansionCandidates(2, 15, 1.41);
      expect(candidates.length).toBe(2);
      expect(candidates[0].id).toBe(highChild.id);
    });
  });

  describe("detectDiminishingReturns", () => {
    test("detects plateau in score history", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      const c1 = tree.createChild(root.id, "c1", "ai");
      tree.markCompleted(c1.id, 0.5001);

      const c2 = tree.createChild(c1.id, "c2", "ai");
      tree.markCompleted(c2.id, 0.5002);

      const c3 = tree.createChild(c2.id, "c3", "ai");
      tree.markCompleted(c3.id, 0.5003);

      expect(tree.detectDiminishingReturns(c3.id, 0.001, 3)).toBe(true);
    });

    test("returns false for short ancestry", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      expect(tree.detectDiminishingReturns(root.id, 0.001, 3)).toBe(false);
    });

    test("returns false when scores are improving", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.1);

      const c1 = tree.createChild(root.id, "c1", "ai");
      tree.markCompleted(c1.id, 0.3);

      const c2 = tree.createChild(c1.id, "c2", "ai");
      tree.markCompleted(c2.id, 0.6);

      const c3 = tree.createChild(c2.id, "c3", "ai");
      tree.markCompleted(c3.id, 0.9);

      expect(tree.detectDiminishingReturns(c3.id, 0.001, 3)).toBe(false);
    });
  });

  describe("findCrossoverCandidates", () => {
    test("returns null with fewer than 2 completed nodes", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);
      expect(tree.findCrossoverCandidates()).toBeNull();
    });

    test("finds candidates from different branches", () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      const c1 = tree.createChild(root.id, "branch1", "ai");
      tree.markCompleted(c1.id, 0.8);
      const c1a = tree.createChild(c1.id, "deep1", "ai");
      tree.markCompleted(c1a.id, 0.85);

      const c2 = tree.createChild(root.id, "branch2", "ai");
      tree.markCompleted(c2.id, 0.7);
      const c2a = tree.createChild(c2.id, "deep2", "ai");
      tree.markCompleted(c2a.id, 0.75);

      const result = tree.findCrossoverCandidates();
      expect(result).not.toBeNull();
    });
  });

  describe("save and load", () => {
    test("persists and restores tree state", async () => {
      const tree = freshTree();
      const root = tree.createRoot("persist test");
      tree.markCompleted(root.id, 0.42);
      const child = tree.createChild(root.id, "child", "ai");
      tree.markCompleted(child.id, 0.88);
      await tree.save();

      const loaded = await ResearchTree.load(TEST_DIR);
      expect(loaded.root?.description).toBe("persist test");
      expect(loaded.bestNode?.id).toBe(child.id);
      expect(loaded.bestNode?.score).toBe(0.88);
      expect(loaded.totalExperiments).toBe(2);
      expect(loaded.getAllNodes().length).toBe(2);
    });

    test("returns empty tree when no file exists", async () => {
      const loaded = await ResearchTree.load(TEST_DIR);
      expect(loaded.root).toBeNull();
      expect(loaded.getAllNodes()).toEqual([]);
    });

    test("concurrent saves don't corrupt data", async () => {
      const tree = freshTree();
      const root = tree.createRoot();
      tree.markCompleted(root.id, 0.5);

      await Promise.all([tree.save(), tree.save(), tree.save()]);

      const loaded = await ResearchTree.load(TEST_DIR);
      expect(loaded.root?.score).toBe(0.5);
    });
  });

  describe("formatAsciiTree", () => {
    test("renders empty tree", () => {
      const tree = freshTree();
      expect(tree.formatAsciiTree()).toBe("(empty tree)");
    });

    test("renders tree with nodes", () => {
      const tree = freshTree();
      const root = tree.createRoot("baseline");
      tree.markCompleted(root.id, 0.5);
      const child = tree.createChild(root.id, "exp1", "ai");
      tree.markCompleted(child.id, 0.8);

      const output = tree.formatAsciiTree();
      expect(output).toContain("baseline");
      expect(output).toContain("exp1");
      expect(output).toContain("★ best");
    });
  });

  describe("formatTrajectory", () => {
    test("shows ancestry path with scores", () => {
      const tree = freshTree();
      const root = tree.createRoot("baseline");
      tree.markCompleted(root.id, 0.5);
      const child = tree.createChild(root.id, "step1", "ai");
      tree.markCompleted(child.id, 0.8);

      const trajectory = tree.formatTrajectory(child.id);
      expect(trajectory).toContain("baseline");
      expect(trajectory).toContain("step1");
      expect(trajectory).toContain("0.5000");
    });
  });
});
