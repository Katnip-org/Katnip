import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import { compileCommands } from "./commands/compile.js";
import { packageCommands } from "./commands/packages.js";

const cli = yargs(hideBin(process.argv)).scriptName("katnip");

for (const command of [...compileCommands, ...packageCommands]) cli.command(command);

cli.command("help", "List all available commands", () => {}, () => {
    cli.showHelp("log");
})
    .help()
    .parse();
