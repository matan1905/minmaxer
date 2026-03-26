export default {
  // How many parallel experiments to run
  concurrency: 3,

  // Maximum tree depth before stopping branch expansion
  maxDepth: 15,

  // UCB1 exploration constant. Higher = more exploration, lower = more exploitation
  explorationConstant: 1.41,

  // Prune branches where score improvement < epsilon for N consecutive children
  diminishingEpsilon: 0.001,
  diminishingCount: 3,

  // Plugins — each entry is { name, config? }. Order matters for middleware composition.
  plugins: [
    { name: "reflection", config: { interval: 10 } },
    { name: "dashboard" },
  ],

  // Pi model configuration (optional)
  // piModel: "claude-sonnet-4-20250514",
  // piProvider: "anthropic",

  // Pi agent extensions — paths to .ts extension files that add tools/capabilities
  // piExtensions: ["./extensions/web-fetch.ts"],

  // Enable Pi skill discovery (from .pi/skills/, ~/.pi/agent/skills/, etc.)
  // piSkills: true,
};
