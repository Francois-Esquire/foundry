import { useTheme } from "@/hooks/use-theme";
import { spinnerFrame } from "@/model/spinner";

export function Spinner({ frame }: { readonly frame: number }) {
  const theme = useTheme();
  return (
    <text fg={theme.colors.primary}>
      <b>{spinnerFrame(frame)}</b>
    </text>
  );
}
