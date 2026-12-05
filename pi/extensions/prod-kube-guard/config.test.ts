import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import test from "node:test";

import { resolveProdKubeConfig } from "./config.ts";

test("the local config matches the installed helper, deck and kubectl paths", () => {
  const config = resolveProdKubeConfig({ home: "/Users/tester", tmp: "/tmp/tester" });

  assert.equal(config.commands.preflightPath, "/Users/tester/.local/bin/prod-kube-preflight");
  assert.equal(config.decidePath, "/Users/tester/.local/bin/decide");
  assert.equal(config.commands.kubectlPath, "/Users/tester/.docker/bin/kubectl");
  assert.equal(config.commands.cwd, "/Users/tester");
  assert.deepEqual(config.commands.env, {
    HOME: "/Users/tester",
    PATH: [
      "/Users/tester/.local/bin",
      "/Users/tester/.docker/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ].join(":"),
    TMPDIR: "/tmp/tester",
    KUBECONFIG: "/Users/tester/.kube/config",
    PROD_KUBE_PREFLIGHT_CACHE: "/Users/tester/.duplo/cache",
  });

  for (const path of [
    config.commands.preflightPath,
    config.commands.kubectlPath,
    config.commands.cwd,
    config.decidePath,
  ]) {
    assert.ok(isAbsolute(path), path);
  }
  for (const value of Object.values(config.commands.env)) {
    assert.equal(typeof value, "string");
    assert.ok(value.length > 0);
  }
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.commands));
  assert.ok(Object.isFrozen(config.commands.env));
});

test("unusable home or temp paths are refused before any child is described", () => {
  for (const home of ["", "relative/home", "/Users/tester\n", "/Users/\0tester"]) {
    assert.throws(
      () => resolveProdKubeConfig({ home, tmp: "/tmp/ok" }),
      /absolute, control-free path/,
      JSON.stringify(home),
    );
  }
  for (const tmp of ["", "tmp", "/tmp/ok\r"]) {
    assert.throws(
      () => resolveProdKubeConfig({ home: "/Users/tester", tmp }),
      /absolute, control-free path/,
      JSON.stringify(tmp),
    );
  }
});