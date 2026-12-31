// The local image store can retain manifest digests that were never published
// (for example an index digest when Docker pushes only the available platform).
// Only the digest reported by the successful push identifies the uploaded artifact.
export function pushedImageDigest(output: string, tag: string): string {
  const tagName = tag.slice(tag.lastIndexOf(":") + 1);
  const digests = new Set<string>();
  for (const line of output.split(/[\r\n]+/)) {
    const match = /^([^\s]+):\s+digest:\s+(sha256:[0-9a-f]{64})\s+size:\s+\d+\s*$/.exec(line.trim());
    if (match?.[1] === tagName) digests.add(match[2]!);
  }
  if (digests.size !== 1) throw new Error("registry push did not return a unique immutable digest for the build tag");
  return [...digests][0]!;
}
