// Downloads Bridge's gRPC proto for the pinned Bridge version. It is GPL-3.0, so it is fetched, not committed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const version = readFileSync(new URL("../.bridge-version", import.meta.url), "utf8").trim();
const out = new URL("../proto/bridge.proto", import.meta.url);
const stamp = new URL("../proto/.version", import.meta.url);
if (existsSync(out) && existsSync(stamp) && readFileSync(stamp, "utf8") === version)
  process.exit(0);

const url = `https://raw.githubusercontent.com/ProtonMail/proton-bridge/${version}/internal/frontend/grpc/bridge.proto`;
const res = await fetch(url);
if (!res.ok) {
  console.error(`fetch ${url}: ${res.status}`);
  process.exit(1);
}
mkdirSync(new URL("../proto/", import.meta.url), { recursive: true });
writeFileSync(out, await res.text());
writeFileSync(stamp, version);
console.log(`proto/bridge.proto (${version})`);
