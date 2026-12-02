import { hashPasswordScrypt } from "../lib/viewAuth.js";

function readPasswordFromStdin() {
  return new Promise((resolve, reject) => {
    const isTty = Boolean(process.stdin.isTTY);
    if (!isTty) {
      let data = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        data += chunk;
      });
      process.stdin.on("end", () => {
        resolve(data.replace(/\r?\n$/, ""));
      });
      process.stdin.on("error", reject);
      return;
    }

    process.stderr.write("Password: ");
    const chars = [];
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
    };

    const onData = (buf) => {
      for (const byte of buf) {
        if (byte === 3) {
          cleanup();
          process.stderr.write("\n");
          process.exit(130);
        }
        if (byte === 10 || byte === 13) {
          cleanup();
          process.stderr.write("\n");
          resolve(Buffer.from(chars).toString("utf8"));
          return;
        }
        if (byte === 127 || byte === 8) {
          if (chars.length > 0) chars.pop();
          continue;
        }
        chars.push(byte);
      }
    };

    process.stdin.on("data", onData);
  });
}

const password = await readPasswordFromStdin();
if (!password) {
  process.stderr.write("Error: empty password\n");
  process.exit(1);
}
process.stdout.write(`${hashPasswordScrypt(password)}\n`);
