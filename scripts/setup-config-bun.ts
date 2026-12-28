// Bun-Prüfschritt: derselbe Import und Aufruf wie im Vorschaupfad des Runners.
import { mergeSetup } from "../image/setup-config.mjs";

const repo = process.argv[2];
if (!repo) throw new Error("Aufruf: bun run scripts/setup-config-bun.ts <Repo-Pfad>");
const setup = mergeSetup(repo);
if (setup !== null) console.log(setup);
