// Packs every workspace into tarballs for a release. What a tarball differs in from the checkout is decided here and
// nowhere else: the version given, in each package and in what it asks of the other workspaces; and no `private`, so
// that `npm publish` in a folder of the checkout stays refused. The work is done on a copy under the temporary
// folder, which is removed whether packing succeeds or not, so the checkout is never written.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

type Manifest = {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  [key: string]: unknown;
};

const SEMVER =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const wanted = process.argv[2];
const folder = process.argv[3];
if (wanted === undefined || folder === undefined || !SEMVER.test(wanted)) {
  console.error("usage: bun run pack:all <version> <folder>, where <version> is a version such as 0.1.0");
  process.exit(2);
}
const version: string = wanted;

const root = resolve(import.meta.dirname, "..");
const readManifest = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
const workspaces = (readManifest(root)["workspaces"] as readonly string[]).map((dir) => resolve(root, dir));
const names = new Set(workspaces.map((dir) => readManifest(dir).name));
const tars = resolve(folder);
mkdirSync(tars, { recursive: true });

const copy = mkdtempSync(join(tmpdir(), "weef-pack-"));
let code = 0;
try {
  for (const dir of workspaces) {
    const at = join(copy, dir.slice(root.length + 1));
    cpSync(dir, at, { recursive: true, filter: (source) => !source.split(sep).includes("node_modules") });
    const manifest = readManifest(at);
    manifest.version = version;
    delete manifest["private"];
    for (const field of ["dependencies", "peerDependencies"] as const) {
      const asked = manifest[field];
      if (asked === undefined) continue;
      // A peer of a 0.x version asks for the minor series it was built with: a patch of the host may arrive, a new minor may not.
      for (const name of Object.keys(asked)) if (names.has(name)) asked[name] = field === "peerDependencies" ? `^${version}` : version;
    }
    writeFileSync(join(at, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const packed = spawnSync(process.execPath, ["pm", "pack", "--destination", tars], { cwd: at, encoding: "utf8", timeout: 300_000 });
    if (packed.status !== 0) {
      console.error(`pack ${dir}:\n${packed.stdout}${packed.stderr}`);
      code = 1;
      break;
    }
    const file = `${manifest.name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`;
    console.log(`${manifest.name}\t${join(tars, file)}`);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
process.exit(code);
