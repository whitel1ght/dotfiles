import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { UsageView } from "./src/view.ts";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("usage", {
    description: "Show provider usage progress bars",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("usage requires interactive mode", "error");
        return;
      }
      await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) => {
          const view = new UsageView(tui, theme, done, () => tui.terminal.rows);
          return {
            render: (width: number) => view.render(width),
            invalidate: () => view.invalidate(),
            dispose: () => view.dispose(),
            handleInput: (data: string) => {
              view.handleInput(data);
              tui.requestRender();
            },
          };
        },
        { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } },
      );
    },
  });
}
