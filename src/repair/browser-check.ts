// Run by deploy/setup.sh as tuber, without the agent's settings, once the browser
// service is listening: asks it for one page the way repair does, so a browser
// that cannot start under the service's limits shows as setup ends, not at the
// first repair.
//   browser-check.js <socket> <address>
import { errorText } from "../log.js";
import { browserFetch } from "./browser.js";

const [socket, address] = process.argv.slice(2);
if (!socket || !address) {
  console.error("usage: browser-check.js <socket> <address>");
  process.exitCode = 2;
} else {
  try {
    const page = await browserFetch(socket)(address);
    console.log(`repair browser: opened ${address} (HTTP ${page.status})`);
  } catch (err) {
    console.log(`repair browser: could not open ${address}: ${errorText(err)}`);
    process.exitCode = 1;
  }
}
