#!/usr/bin/env node
import { installEgressFirewall } from "./security/egress-firewall.ts";
import { APP_NAME } from "./config.ts";
import { configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { main } from "./main.ts";

installEgressFirewall();
process.title = `${APP_NAME}-rpc`;
process.env.PIGNULL_CODING_AGENT = "true";
process.env.AI_AGENT = APP_NAME;
process.emitWarning = (() => {}) as typeof process.emitWarning;

configureHttpDispatcher();

main(["--mode", "rpc", ...process.argv.slice(2)]);
