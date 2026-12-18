// Prints an ADMIN_PASSWORD_HASH for the given password (argv or stdin).
import { stdin } from "node:process";
import { hashPassword } from "../crypto.ts";

let password = process.argv[2];
if (!password) {
  const chunks: Buffer[] = [];
  for await (const c of stdin) chunks.push(c as Buffer);
  password = Buffer.concat(chunks).toString("utf8").trim();
}
if (password.length < 12) {
  console.error("Use a password of at least 12 characters.");
  process.exit(1);
}
console.log(hashPassword(password));
