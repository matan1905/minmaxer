interface IResources {
  path: string;
  readFile(relativePath: string): Promise<string>;
  listFiles(relativePath?: string): Promise<string[]>;
}

// This function is what the AI agent modifies to maximize your eval score.
// The resources object provides read-only access to your resources/ directory.
export async function strategy(resources: IResources): Promise<unknown> {
  // TODO: implement your baseline strategy here
  return {};
}
