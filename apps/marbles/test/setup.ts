import { installNodeContextRuntime } from "~/host/async-context";
import { guardDeveloperHome, recordWorker } from "./helpers/guard";

installNodeContextRuntime();
guardDeveloperHome();
recordWorker();
