// Bun-Prüfschritt: dieselben Setup-Importe wie bei Vorschau und Nachweisabgleich.
import { mergeSetup, verifyVorgaben } from "../image/setup-config.mjs";

const repo = process.argv[2];
if (!repo) throw new Error("Aufruf: bun run scripts/setup-config-bun.ts <Repo-Pfad>");
const setup = mergeSetup(repo);
if (setup !== null) console.log(JSON.stringify({ setup: JSON.parse(setup), vorgaben: [...verifyVorgaben(repo)] }));
