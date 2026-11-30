import { createConnection } from "vscode-languageserver/node";
import { serve } from "./language-server";

serve(createConnection(process.stdin, process.stdout));
