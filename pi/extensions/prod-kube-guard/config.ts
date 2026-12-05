// Trusted local paths for the D-1712 production read workflow.
//
// Everything here is derived from the local account (home directory and the OS temp
// directory), never from model input. The three program paths match what this dotfiles
// checkout installs:
//   - ~/.local/bin/prod-kube-preflight  (install.sh symlink to bin/prod-kube-preflight)
//   - ~/.local/bin/decide               (install.sh symlink to bin/decide, the deck CLI)
//   - ~/.docker/bin/kubectl             (Docker Desktop's kubectl, what the helper finds)
//
// The env allowlist is the smallest set the helper needs: HOME for its cache default,
// KUBECONFIG for the fixed prod01 context, PROD_KUBE_PREFLIGHT_CACHE for the cache-only
// dry check, TMPDIR for its bounded mktemp files, and a fixed PATH that contains those
// program directories plus the usual local/system locations (jq, perl and duploctl live
// in /opt/homebrew/bin on Apple Silicon). No ambient environment is inherited by a child.

import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import type { TrustedCommandConfig } from "./operations.ts";

export type ProdKubeConfig = {
  /** Config for createOperations(); every child gets exactly this cwd/env. */
  readonly commands: TrustedCommandConfig;
  /** Absolute trusted path to the decisions CLI wrapper. */
  readonly decidePath: string;
};

export type ConfigOptions = {
  /** Test seam; defaults to os.homedir(). */
  readonly home?: string;
  /** Test seam; defaults to os.tmpdir(). */
  readonly tmp?: string;
};

/** Fixed, fail-closed local config. Throws on an unusable home/temp path. */
export function resolveProdKubeConfig(options: ConfigOptions = {}): ProdKubeConfig {
  const home = trustedAbsolute("home", options.home ?? homedir());
  const tmp = trustedAbsolute("tmp", options.tmp ?? tmpdir());
  const localBin = join(home, ".local", "bin");
  const dockerBin = join(home, ".docker", "bin");

  return Object.freeze({
    commands: Object.freeze({
      preflightPath: join(localBin, "prod-kube-preflight"),
      kubectlPath: join(dockerBin, "kubectl"),
      cwd: home,
      env: Object.freeze({
        HOME: home,
        PATH: [
          localBin,
          dockerBin,
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
          "/usr/sbin",
          "/sbin",
        ].join(":"),
        TMPDIR: tmp,
        KUBECONFIG: join(home, ".kube", "config"),
        PROD_KUBE_PREFLIGHT_CACHE: join(home, ".duplo", "cache"),
      }),
    }),
    decidePath: join(localBin, "decide"),
  });
}

function trustedAbsolute(label: string, value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !isAbsolute(value) ||
    /[\0\n\r]/.test(value)
  ) {
    throw new Error(`prod-kube-guard: ${label} must be an absolute, control-free path`);
  }
  return value;
}