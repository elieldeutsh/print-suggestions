// Creates site.config.json from the example the first time, so a fresh clone runs.
// site.config.json holds your own business details and is not committed.
import { existsSync, copyFileSync } from "node:fs";
if (!existsSync("site.config.json")) {
  copyFileSync("site.config.example.json", "site.config.json");
  console.log("Created site.config.json from site.config.example.json. Edit it with your business details.");
}
