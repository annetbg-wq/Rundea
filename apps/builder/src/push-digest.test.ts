import { test } from "node:test";
import assert from "node:assert/strict";
import { pushedImageDigest } from "./push-digest";

const ref = "localhost:15000/rundea-build:build-123";
const digest = "sha256:" + "a".repeat(64);
const other = "sha256:" + "b".repeat(64);

test("uses the digest reported for the pushed tag, not another manifest", () => {
  assert.equal(
    pushedImageDigest(`The push refers to repository [localhost:15000/rundea-build]\n123: Pushed\nother: digest: ${other} size: 942\r\nbuild-123: digest: ${digest} size: 1573\n`, ref),
    digest,
  );
});

test("fails closed for absent, malformed or ambiguous push digests", () => {
  for (const output of [
    "Layer already exists",
    `other: digest: ${digest} size: 1573`,
    "build-123: digest: sha256:abc size: 1573",
    `build-123: digest: ${digest} size: 1573\nbuild-123: digest: ${other} size: 1573`,
  ]) assert.throws(() => pushedImageDigest(output, ref), /unique immutable digest/);
});
