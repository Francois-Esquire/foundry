import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { close, context, equip } from "@/harness";
import { AppView } from "@/views/app";

const renderer = await createCliRenderer({
  exitOnCtrlC: true,
  onDestroy: () => {
    close().catch(() => undefined);
  },
});
createRoot(renderer).render(<AppView context={context} equip={equip} />);
